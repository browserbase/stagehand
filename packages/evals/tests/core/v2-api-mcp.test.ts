import fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCoreTool, isAgentMountOnlyToolSurface } from "../../core/tools/registry.js";
import { V2ApiClient } from "../../core/tools/v2ApiClient.js";
import {
  createV2ApiMcpServer,
  readV2ApiMcpServerConfig,
  V2ApiMcpTools,
} from "../../core/tools/v2ApiMcpServer.js";
import {
  buildV2ApiMcpServerSpec,
  readV2ApiSettings,
  V2ApiMcpTool,
} from "../../core/tools/v2_api_mcp.js";
import { claudeCodeHarness } from "../../framework/benchHarness.js";
import {
  resolveStartupProfile,
  resolveToolSurface,
} from "../../framework/harnesses/toolSurfaceResolution.js";
import type { EvalLogger } from "../../logger.js";

type Recorded = {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
};

/** A v2-api stand-in for one attached session: tabs are CDP target ids, the first is the default. */
class FakeV2Api {
  readonly requests: Recorded[] = [];
  pages: Array<{ id: string; url: string; title: string }> = [
    { id: "T1", url: "https://start.test/", title: "Start" },
  ];
  attached = true;
  supportsPageId = true;
  onClick?: (pageId: string) => void;

  handle(method: string, rawUrl: string, headers: Record<string, string>, rawBody?: string) {
    const url = new URL(rawUrl, "http://v2.test");
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
    this.requests.push({
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      ...(body && { body }),
      headers,
    });
    if (method === "POST" && url.pathname === "/v2/sessions") {
      this.attached = true;
      return {
        status: 200,
        body: { ok: true, session_id: `ses_bb_${body?.browserbase_session_id as string}` },
      };
    }
    const match = url.pathname.match(/^\/v2\/sessions\/([^/]+)(?:\/(\w+))?$/);
    if (!match) return { status: 404, body: { error: { code: "not_found" } } };
    if (method === "DELETE") return { status: 200, body: { ok: true } };
    if (!this.attached) {
      return { status: 404, body: { error: { code: "session_not_found", message: "unknown" } } };
    }
    const requested = this.supportsPageId
      ? (url.searchParams.get("page_id") ?? (body?.page_id as string | undefined))
      : undefined;
    const page = requested ? this.pages.find((p) => p.id === requested) : this.pages[0];
    if (!page) {
      return {
        status: 404,
        body: {
          error: {
            code: "page_not_found",
            message: `no page ${requested}`,
            page_ids: this.pages.map((p) => p.id),
          },
        },
      };
    }
    const cost = { calls: 1, total_usd: 0.001 };
    switch (match[2]) {
      case "page":
        return {
          status: 200,
          body: {
            ok: true,
            ...(this.supportsPageId && { page_id: page.id }),
            page: { url: page.url, title: page.title },
            elements: { clickable: [{ name: "Open" }] },
          },
        };
      case "click":
        this.onClick?.(page.id);
        return {
          status: 200,
          body: {
            ok: true,
            target_screenshot: { data: "x".repeat(1000) },
            model_calls: [{}],
            cost,
          },
        };
      case "cdp":
        if (body?.method === "Page.getLayoutMetrics") {
          return {
            status: 200,
            body: {
              ok: true,
              response: {
                cssVisualViewport: { pageX: 0, pageY: 40, clientWidth: 2560, clientHeight: 1440 },
              },
            },
          };
        }
        if (body?.method === "Page.captureScreenshot") {
          return { status: 200, body: { ok: true, response: { data: `JPEG-${page.id}` } } };
        }
        return { status: 400, body: { error: { code: "bad_request" } } };
      default:
        return { status: 200, body: { ok: true, page_id: page.id, cost } };
    }
  }

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const result = this.handle(
      init.method ?? "GET",
      input,
      Object.fromEntries(Object.entries((init.headers as Record<string, string>) ?? {})),
      typeof init.body === "string" ? init.body : undefined,
    );
    return Response.json(result.body, { status: result.status });
  };
}

function client(api: FakeV2Api, extra: Partial<ConstructorParameters<typeof V2ApiClient>[0]> = {}) {
  return new V2ApiClient({
    baseUrl: "http://v2.test/",
    browserbaseSessionId: "bb-1",
    fetch: api.fetch,
    ...extra,
  });
}

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content[0]!.text!) as Record<string, unknown>;
}

const logger = { log() {}, warn() {}, error() {} } as unknown as EvalLogger;

describe("V2ApiClient", () => {
  it("attaches with the API key and Browserbase key headers", async () => {
    const api = new FakeV2Api();
    await client(api, { apiKey: "v2-secret", browserbaseApiKey: "bb-secret" }).attach();
    expect(api.requests[0]).toMatchObject({
      method: "POST",
      path: "/v2/sessions",
      body: { browserbase_session_id: "bb-1" },
      headers: { authorization: "Bearer v2-secret", "x-bb-api-key": "bb-secret" },
    });
  });

  it("sends page_id in the query for get_page and in the body for actions", async () => {
    const api = new FakeV2Api();
    const v2 = client(api);
    await v2.page("get_page", { page_id: "T 1" });
    await v2.page("goto", { page_id: "T1", instruction: "https://a.test" });
    expect(api.requests[0]).toMatchObject({
      method: "GET",
      path: "/v2/sessions/ses_bb_bb-1/page",
      query: { page_id: "T 1" },
    });
    expect(api.requests[1]).toMatchObject({
      method: "POST",
      path: "/v2/sessions/ses_bb_bb-1/goto",
      body: { page_id: "T1", instruction: "https://a.test" },
    });
  });

  it("reattaches once when v2-api lost the session", async () => {
    const api = new FakeV2Api();
    api.attached = false;
    const response = await client(api).page("get_page", {});
    expect(response.ok).toBe(true);
    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /v2/sessions/ses_bb_bb-1/page",
      "POST /v2/sessions",
      "GET /v2/sessions/ses_bb_bb-1/page",
    ]);
  });
});

describe("V2ApiMcpTools", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "v2-api-mcp-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("passes the tracked page_id on every action and strips large fields", async () => {
    const api = new FakeV2Api();
    const tools = new V2ApiMcpTools({ client: client(api), initialPageId: "T1" });
    const result = await tools.call("fill", { instruction: "search with mugs" });
    expect(result.isError).toBeUndefined();
    expect(api.requests.at(-1)?.body).toEqual({ instruction: "search with mugs", page_id: "T1" });

    const clicked = parse(await tools.call("click", { instruction: "Open" }));
    expect(clicked).not.toHaveProperty("target_screenshot");
    expect(clicked).not.toHaveProperty("model_calls");
    expect(clicked.cost).toEqual({ calls: 1, total_usd: 0.001 });
    expect(api.requests.find((r) => r.path.endsWith("/click"))?.body).toEqual({
      instruction: "Open",
      page_id: "T1",
    });
  });

  it("pins the page get_page read and records it for the observer", async () => {
    const api = new FakeV2Api();
    const activePageFile = path.join(dir, "active.json");
    const tools = new V2ApiMcpTools({ client: client(api), activePageFile });
    expect(parse(await tools.call("get_page", {})).page_id).toBe("T1");
    expect(tools.activePage).toBe("T1");
    expect(JSON.parse(await readFile(activePageFile, "utf8"))).toEqual({ page_id: "T1" });
  });

  it("reports tabs a click opens and switches only on switch_page", async () => {
    const api = new FakeV2Api();
    api.onClick = () => api.pages.push({ id: "T2", url: "https://popup.test/", title: "Popup" });
    const activePageFile = path.join(dir, "active.json");
    const tools = new V2ApiMcpTools({ client: client(api), initialPageId: "T1", activePageFile });

    const clicked = parse(await tools.call("click", { instruction: "Open" }));
    expect(clicked.new_page_ids).toEqual(["T2"]);
    expect(tools.activePage).toBe("T1");

    const listed = parse(await tools.call("list_pages", {}));
    expect(listed).toEqual({
      active_page_id: "T1",
      pages: [
        { page_id: "T1", url: "https://start.test/", title: "Start", active: true },
        { page_id: "T2", url: "https://popup.test/", title: "Popup", active: false },
      ],
    });

    const switched = parse(await tools.call("switch_page", { page_id: "T2" }));
    expect(switched).toMatchObject({ active_page_id: "T2", page: { title: "Popup" } });
    expect(JSON.parse(await readFile(activePageFile, "utf8"))).toEqual({ page_id: "T2" });

    await tools.call("goto", { instruction: "https://b.test" });
    expect(api.requests.at(-1)?.body).toEqual({ instruction: "https://b.test", page_id: "T2" });
  });

  it("rejects switching to an unknown tab and keeps the active one", async () => {
    const api = new FakeV2Api();
    const tools = new V2ApiMcpTools({ client: client(api), initialPageId: "T1" });
    const result = await tools.call("switch_page", { page_id: "NOPE" });
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ status: 404, error: { page_ids: ["T1"] } });
    expect(tools.activePage).toBe("T1");
  });

  it("falls back to the first tab when the active tab closed", async () => {
    const api = new FakeV2Api();
    api.pages.push({ id: "T2", url: "https://popup.test/", title: "Popup" });
    const activePageFile = path.join(dir, "active.json");
    const tools = new V2ApiMcpTools({ client: client(api), initialPageId: "T2", activePageFile });
    api.pages = api.pages.filter((p) => p.id !== "T2");

    const result = await tools.call("wait", { instruction: "until loaded", timeout_ms: 5_000 });
    expect(result.isError).toBe(true);
    expect(parse(result).note).toContain("T2 was closed");
    expect(tools.activePage).toBeUndefined();
    expect(JSON.parse(await readFile(activePageFile, "utf8"))).toEqual({ page_id: null });

    await tools.call("wait", { instruction: "until loaded" });
    expect(api.requests.at(-1)?.body).toEqual({ instruction: "until loaded" });
  });

  it("screenshots the active tab as a scaled JPEG image block", async () => {
    const api = new FakeV2Api();
    api.pages.push({ id: "T2", url: "https://popup.test/", title: "Popup" });
    const tools = new V2ApiMcpTools({ client: client(api), initialPageId: "T1" });

    const first = await tools.call("screenshot", {});
    expect(first.isError).toBeUndefined();
    expect(first.content[0]).toEqual({ type: "image", data: "JPEG-T1", mimeType: "image/jpeg" });
    const cdpCalls = api.requests.filter((r) => r.path.endsWith("/cdp"));
    expect(cdpCalls.map((r) => r.body)).toEqual([
      { method: "Page.getLayoutMetrics", page_id: "T1" },
      {
        method: "Page.captureScreenshot",
        params: {
          format: "jpeg",
          quality: 70,
          clip: { x: 0, y: 40, width: 2560, height: 1440, scale: 0.5 },
        },
        page_id: "T1",
      },
    ]);

    await tools.call("switch_page", { page_id: "T2" });
    const second = await tools.call("screenshot", {});
    expect(second.content[0]).toMatchObject({ type: "image", data: "JPEG-T2" });
    expect(api.requests.at(-1)?.body).toMatchObject({ page_id: "T2" });
  });

  it("reports a screenshot of a closed tab as an error", async () => {
    const api = new FakeV2Api();
    const tools = new V2ApiMcpTools({ client: client(api), initialPageId: "GONE" });
    const result = await tools.call("screenshot", {});
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ status: 404, error: { code: "page_not_found" } });
    expect(tools.activePage).toBeUndefined();
  });

  it("lists only the first tab against a v2-api without page_id", async () => {
    const api = new FakeV2Api();
    api.supportsPageId = false;
    const tools = new V2ApiMcpTools({ client: client(api) });
    const listed = parse(await tools.call("list_pages", {}));
    expect(listed.pages).toEqual([
      { page_id: null, url: "https://start.test/", title: "Start", active: true },
    ]);
  });
});

describe("v2_api MCP server", () => {
  it("exposes the v2 tools and no escape hatches", async () => {
    const api = new FakeV2Api();
    const server = createV2ApiMcpServer(new V2ApiMcpTools({ client: client(api) }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await mcp.connect(clientTransport);
    try {
      const { tools } = await mcp.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "click",
        "fill",
        "get_page",
        "goto",
        "list_pages",
        "screenshot",
        "select",
        "switch_page",
        "wait",
      ]);
      const result = await mcp.callTool({ name: "goto", arguments: { instruction: "x" } });
      expect(result.isError).toBeFalsy();
    } finally {
      await mcp.close();
    }
  });

  it("round-trips its launch env through the server config reader", () => {
    const spec = buildV2ApiMcpServerSpec({
      settings: readV2ApiSettings({
        V2_API_KEY: "v2-secret",
        BROWSERBASE_API_KEY: "bb-secret",
      }),
      browserbaseSessionId: "bb-1",
      initialPageId: "T1",
      activePageFile: "/tmp/active.json",
      env: {},
    });
    expect(spec.command).toBe(process.execPath);
    expect(spec.args[0]).toBe("--import");
    expect(fs.existsSync(spec.args[2]!)).toBe(true);
    expect(readV2ApiMcpServerConfig(spec.env)).toEqual({
      baseUrl: "http://localhost:8788",
      browserbaseSessionId: "bb-1",
      apiKey: "v2-secret",
      browserbaseApiKey: "bb-secret",
      initialPageId: "T1",
      activePageFile: "/tmp/active.json",
    });
  });

  it("serves the tools over stdio against an HTTP v2-api", async () => {
    const api = new FakeV2Api();
    const httpServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        const result = api.handle(
          req.method ?? "GET",
          req.url ?? "/",
          req.headers as Record<string, string>,
          raw || undefined,
        );
        res.writeHead(result.status, { "content-type": "application/json" });
        res.end(JSON.stringify(result.body));
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    const spec = buildV2ApiMcpServerSpec({
      settings: { baseUrl: `http://127.0.0.1:${port}`, browserbaseApiKey: "bb-secret" },
      browserbaseSessionId: "bb-1",
      initialPageId: "T1",
    });
    const mcp = new Client({ name: "test", version: "1.0.0" });
    try {
      await mcp.connect(new StdioClientTransport(spec));
      const result = (await mcp.callTool({ name: "get_page", arguments: {} })) as {
        content: Array<{ type: string; text?: string }>;
      };
      expect(parse(result)).toMatchObject({ status: 200, page_id: "T1" });
      expect(api.requests.at(-1)).toMatchObject({
        path: "/v2/sessions/ses_bb_bb-1/page",
        query: { page_id: "T1" },
        headers: { "x-bb-api-key": "bb-secret" },
      });
    } finally {
      await mcp.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }, 30_000);
});

describe("v2_api_mcp tool surface", () => {
  it("is registered as an agent-mount-only MCP surface", () => {
    const tool = getCoreTool("v2_api_mcp");
    expect(tool).toBeInstanceOf(V2ApiMcpTool);
    expect(tool.surface).toBe("mcp");
    expect(isAgentMountOnlyToolSurface("v2_api_mcp")).toBe(true);
  });

  it("is selectable on Claude Code with Browserbase only", () => {
    expect(resolveToolSurface(claudeCodeHarness, "v2_api_mcp")).toBe("v2_api_mcp");
    expect(resolveStartupProfile("v2_api_mcp", "BROWSERBASE")).toBe(
      "runner_provided_browserbase_cdp",
    );
    expect(() => resolveStartupProfile("v2_api_mcp", "LOCAL")).toThrow(/v2_api_mcp/);
  });

  it("refuses to start without the runner's Browserbase session", async () => {
    await expect(
      new V2ApiMcpTool().start({
        logger,
        startupProfile: "runner_provided_browserbase_cdp",
        environment: "BROWSERBASE",
        providedEndpoint: { kind: "ws", url: "ws://127.0.0.1:1" },
      }),
    ).rejects.toThrow(/-e browserbase/);
  });
});
