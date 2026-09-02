import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  stagehandBrowserConfigFromEnv,
  stagehandMcpConfigFromEnv,
  StagehandMcpConfigError,
} from "../src/config.js";
import {
  createStagehandFetchHandler,
  HEALTH_ENDPOINT,
  startStagehandMcpHttpServer,
  type StagehandFetchHandlerOptions,
  type StagehandMcpHttpServer,
  type StagehandSessionHandle,
} from "../src/server.js";
import { stagehandMcpTools, type StagehandBrowserTools } from "../src/tools.js";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

describe("stagehandMcpConfigFromEnv", () => {
  it("defaults to stdio on a loopback port with no auth", () => {
    expect(stagehandMcpConfigFromEnv({}, [])).toMatchObject({
      transport: "stdio",
      host: "127.0.0.1",
      port: 8931,
      authTokens: [],
      allowedOrigins: undefined,
      allowedHosts: undefined,
      maxScreenshotBase64Bytes: undefined,
    });
  });

  it("reads PORT so platforms that assign one work unconfigured", () => {
    expect(stagehandMcpConfigFromEnv({ PORT: "3000" }, []).port).toBe(3000);
  });

  it("lets flags override the environment", () => {
    const config = stagehandMcpConfigFromEnv({ STAGEHAND_MCP_TRANSPORT: "stdio", PORT: "3000" }, [
      "--transport",
      "http",
      "--port=9000",
      "--host",
      "0.0.0.0",
    ]);
    expect(config).toMatchObject({ transport: "http", port: 9000, host: "0.0.0.0" });
  });

  it("accumulates repeated and comma-separated origin allowlists", () => {
    const config = stagehandMcpConfigFromEnv(
      { STAGEHAND_MCP_ALLOWED_ORIGINS: "https://c.example" },
      ["--allowed-origin", "https://a.example,https://b.example"],
    );
    expect(config.allowedOrigins).toStrictEqual([
      "https://a.example",
      "https://b.example",
      "https://c.example",
    ]);
  });

  it("splits multiple bearer tokens so credentials can be rotated", () => {
    const config = stagehandMcpConfigFromEnv({ STAGEHAND_MCP_AUTH_TOKEN: "old , new" }, []);
    expect(config.authTokens).toStrictEqual(["old", "new"]);
  });

  it("rejects an unknown transport", () => {
    expect(() => stagehandMcpConfigFromEnv({}, ["--transport", "grpc"])).toThrow(
      StagehandMcpConfigError,
    );
  });

  it("rejects a screenshot budget below the viewport-JPEG floor", () => {
    expect(() => stagehandMcpConfigFromEnv({}, ["--max-screenshot-base64-bytes", "512"])).toThrow(
      /at least 1024/u,
    );
    expect(
      stagehandMcpConfigFromEnv({}, ["--max-screenshot-base64-bytes", "2048"])
        .maxScreenshotBase64Bytes,
    ).toBe(2048);
  });

  it("rejects a non-numeric port", () => {
    expect(() => stagehandMcpConfigFromEnv({}, ["--port", "http"])).toThrow(
      /non-negative integer/u,
    );
  });
});

describe("stagehandBrowserConfigFromEnv", () => {
  it("launches a headed local browser by default", () => {
    expect(stagehandBrowserConfigFromEnv({}).browser).toStrictEqual({
      type: "local",
      launchOptions: { headless: false },
    });
  });

  it("applies the container-friendly local overrides", () => {
    expect(
      stagehandBrowserConfigFromEnv({
        STAGEHAND_HEADLESS: "true",
        STAGEHAND_CHROME_SANDBOX: "false",
        STAGEHAND_CHROME_PATH: "/usr/bin/chromium",
        STAGEHAND_CHROME_ARGS: "--disable-dev-shm-usage,--disable-gpu",
      }).browser,
    ).toStrictEqual({
      type: "local",
      launchOptions: {
        headless: true,
        chromiumSandbox: false,
        executablePath: "/usr/bin/chromium",
        args: ["--disable-dev-shm-usage", "--disable-gpu"],
      },
    });
  });

  it("prefers Browserbase when an API key is present", () => {
    expect(
      stagehandBrowserConfigFromEnv({
        BROWSERBASE_API_KEY: "bb_live_key",
        BROWSERBASE_PROJECT_ID: "project",
      }).browser,
    ).toStrictEqual({
      type: "browserbase",
      launchOptions: { apiKey: "bb_live_key", projectId: "project" },
    });
  });

  it("surfaces the Browserbase key that enables search and fetch", () => {
    expect(stagehandBrowserConfigFromEnv({}).browserbaseApiKey).toBeUndefined();
    // A local browser paired with Browserbase credentials still gets search
    // and fetch, since neither opens a page.
    expect(
      stagehandBrowserConfigFromEnv({
        STAGEHAND_BROWSER: "local",
        BROWSERBASE_API_KEY: "bb_live_key",
      }),
    ).toMatchObject({ browser: { type: "local" }, browserbaseApiKey: "bb_live_key" });
  });

  it("requires an API key when Browserbase is requested explicitly", () => {
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_BROWSER: "browserbase" })).toThrow(
      /BROWSERBASE_API_KEY is required/u,
    );
  });

  it("rejects an unknown browser and a bad boolean", () => {
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_BROWSER: "firefox" })).toThrow(
      StagehandMcpConfigError,
    );
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_HEADLESS: "maybe" })).toThrow(
      /must be a boolean/u,
    );
  });

  it("requires a model name whenever a model key is supplied", () => {
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_MODEL_API_KEY: "key" })).toThrow(
      /STAGEHAND_MODEL_NAME is required/u,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Web-standard fetch handler                                                 */
/* -------------------------------------------------------------------------- */

const MCP_URL = "http://mcp.test/mcp";
const ACCEPT = "application/json, text/event-stream";

type JsonRpcMessage = {
  id?: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
};

const fakeServices = () => ({
  search: async ({ query }: { query: string }) => ({ query, requestId: "req-1", results: [] }),
  fetch: async () => ({
    id: "f1",
    content: "",
    contentType: "text/plain",
    encoding: "utf-8",
    headers: {},
    statusCode: 200,
  }),
});

/** A session handle whose browser is a stub, so no Chrome is launched. */
function fakeSession(): StagehandSessionHandle & { closes: number } {
  const browser: StagehandBrowserTools = {
    snapshot: async () => "[1-1] button 'Search'",
    run: async (code: string) => ({ echoed: code }),
    runActions: async () => ({ completed: 1, url: "https://example.com/" }),
    screenshot: async () => ({ data: "AAAA", mimeType: "image/png" as const }),
  };

  return {
    closes: 0,
    provider: () => browser,
    lastUsedAt: Date.now(),
    async close() {
      this.closes += 1;
    },
  };
}

function handlerWith(options: Partial<StagehandFetchHandlerOptions> = {}) {
  const opened: Array<StagehandSessionHandle & { closes: number }> = [];
  const handler = createStagehandFetchHandler({
    openSession: () => {
      const session = fakeSession();
      opened.push(session);
      return session;
    },
    ...options,
  });
  return { handler, opened };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: ACCEPT, ...headers },
    body: JSON.stringify(body),
  });
}

function initializeBody(id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "stagehand-mcp-test", version: "1.0.0" },
    },
  };
}

/** Reads JSON-RPC messages from either a JSON body or an SSE stream. */
async function readMessages(response: Response): Promise<JsonRpcMessage[]> {
  const text = await response.text();
  if (!text) return [];
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    return text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((payload) => payload.length > 0)
      .map((payload) => JSON.parse(payload) as JsonRpcMessage);
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** Completes the MCP handshake and returns the negotiated session id. */
async function initialize(
  handler: ReturnType<typeof handlerWith>["handler"],
  headers: Record<string, string> = {},
): Promise<{ sessionId: string | null; messages: JsonRpcMessage[] }> {
  const response = await handler.fetch(post(initializeBody(), headers));
  expect(response.status).toBe(200);
  const messages = await readMessages(response);
  const sessionId = response.headers.get("mcp-session-id");
  const sessionHeaders: Record<string, string> =
    sessionId === null ? {} : { "mcp-session-id": sessionId };
  await handler.fetch(
    post(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { ...headers, ...sessionHeaders },
    ),
  );
  return { sessionId, messages };
}

describe("createStagehandFetchHandler", () => {
  it("negotiates a session and lists the browser tools", async () => {
    const { handler, opened } = handlerWith();
    const { sessionId, messages } = await initialize(handler);
    expect(sessionId).toMatch(/[0-9a-f-]{36}/u);
    expect(messages[0]?.result?.serverInfo).toMatchObject({ name: "stagehand" });
    expect(messages[0]?.result?.instructions).toContain("You control one persistent browser");

    const response = await handler.fetch(
      post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sessionId! }),
    );
    const [listed] = await readMessages(response);
    expect(listed?.result?.tools.map((tool: { name: string }) => tool.name)).toStrictEqual([
      "run",
      "snapshot",
      "screenshot",
    ]);
    // Listing tools must not have cost a browser launch.
    expect(handler.sessionCount).toBe(1);
    expect(opened).toHaveLength(1);
    await handler.close();
  });

  it("adds search and fetch when the host wires up services", async () => {
    const { handler } = handlerWith({ services: fakeServices });
    const { sessionId } = await initialize(handler);
    const response = await handler.fetch(
      post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sessionId! }),
    );
    const [listed] = await readMessages(response);
    expect(listed?.result?.tools.map((tool: { name: string }) => tool.name)).toStrictEqual(
      stagehandMcpTools({ services: true }).map((tool) => tool.name),
    );
    await handler.close();
  });

  it("lets a session carry its own credentials for its own tenant", async () => {
    // A tenant with credentials and one without share the handler, so the
    // per-session hook has to decide the surface rather than the handler.
    const withKey = { ...fakeSession(), services: fakeServices };
    const withoutKey = fakeSession();
    const queue = [withKey, withoutKey];
    const handler = createStagehandFetchHandler({ openSession: () => queue.shift()! });

    const names = async (): Promise<string[]> => {
      const { sessionId } = await initialize(handler);
      const response = await handler.fetch(
        post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sessionId! }),
      );
      const [listed] = await readMessages(response);
      return listed?.result?.tools.map((tool: { name: string }) => tool.name) ?? [];
    };

    expect(await names()).toContain("search");
    expect(await names()).not.toContain("search");
    await handler.close();
  });

  it("routes a tool call to the session's browser", async () => {
    const { handler } = handlerWith();
    const { sessionId } = await initialize(handler);
    const response = await handler.fetch(
      post(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "snapshot", arguments: {} },
        },
        { "mcp-session-id": sessionId! },
      ),
    );
    const [called] = await readMessages(response);
    expect(called?.result?.content?.[0]?.text).toBe("[1-1] button 'Search'");
    await handler.close();
  });

  it("reuses one browser across a session and releases it on DELETE", async () => {
    const { handler, opened } = handlerWith();
    const { sessionId } = await initialize(handler);
    await handler.fetch(
      post({ jsonrpc: "2.0", id: 4, method: "tools/list" }, { "mcp-session-id": sessionId! }),
    );
    expect(opened).toHaveLength(1);

    const deleted = await handler.fetch(
      new Request(MCP_URL, { method: "DELETE", headers: { "mcp-session-id": sessionId! } }),
    );
    expect(deleted.status).toBeLessThan(300);
    expect(opened[0]!.closes).toBeGreaterThan(0);
    expect(handler.sessionCount).toBe(0);
  });

  it("releases the browser once even when several teardowns race", async () => {
    const { handler, opened } = handlerWith();
    const { sessionId } = await initialize(handler);
    await handler.fetch(
      new Request(MCP_URL, { method: "DELETE", headers: { "mcp-session-id": sessionId! } }),
    );
    await handler.close();
    expect(opened[0]!.closes).toBe(1);
  });

  it("rejects a session id it does not recognize", async () => {
    const { handler } = handlerWith();
    const response = await handler.fetch(
      post({ jsonrpc: "2.0", id: 5, method: "tools/list" }, { "mcp-session-id": "does-not-exist" }),
    );
    expect(response.status).toBe(404);
    expect((await readMessages(response))[0]?.error?.message).toContain("re-initialize");
  });

  it("refuses new sessions past the configured ceiling", async () => {
    const { handler } = handlerWith({ maxSessions: 1 });
    await initialize(handler);
    const response = await handler.fetch(post(initializeBody(6)));
    expect(response.status).toBe(503);
    expect((await readMessages(response))[0]?.error?.message).toContain("1-session limit");
    await handler.close();
  });

  it("reaps a session whose browser has gone idle", async () => {
    const { handler, opened } = handlerWith({ sessionIdleTimeoutMs: 50 });
    await initialize(handler);
    expect(handler.sessionCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 60));
    // Reaping happens on the next request rather than on a timer, so an idle
    // process holds no wakeups.
    await handler.fetch(post({ jsonrpc: "2.0", id: 7, method: "tools/list" }, {}));
    expect(handler.sessionCount).toBeLessThanOrEqual(1);
    expect(opened[0]!.closes).toBeGreaterThan(0);
    await handler.close();
  });

  it("closes every live browser on shutdown", async () => {
    const { handler, opened } = handlerWith();
    await initialize(handler);
    await handler.close();
    expect(handler.sessionCount).toBe(0);
    expect(opened[0]!.closes).toBeGreaterThan(0);
  });

  describe("authentication", () => {
    it("rejects a missing or wrong bearer token", async () => {
      const { handler, opened } = handlerWith({ authTokens: ["secret"] });
      const anonymous = await handler.fetch(post(initializeBody()));
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toBe("Bearer");

      const wrong = await handler.fetch(
        post(initializeBody(), { authorization: "Bearer wrong-value" }),
      );
      expect(wrong.status).toBe(401);
      // A rejected caller must never reach the browser.
      expect(opened).toHaveLength(0);
    });

    it("accepts any configured token", async () => {
      const { handler } = handlerWith({ authTokens: ["old", "new"] });
      for (const token of ["old", "new"]) {
        const response = await handler.fetch(
          post(initializeBody(), { authorization: `Bearer ${token}` }),
        );
        expect(response.status).toBe(200);
      }
      await handler.close();
    });
  });

  describe("origin and host guards", () => {
    it("blocks a disallowed origin but permits a non-browser client", async () => {
      const { handler } = handlerWith({ allowedOrigins: ["https://app.example"] });
      const blocked = await handler.fetch(
        post(initializeBody(), { origin: "https://evil.example" }),
      );
      expect(blocked.status).toBe(403);

      const headless = await handler.fetch(post(initializeBody()));
      expect(headless.status).toBe(200);
      await handler.close();
    });

    it("answers CORS preflight for an allowed origin", async () => {
      const { handler } = handlerWith({ allowedOrigins: ["https://app.example"] });
      const response = await handler.fetch(
        new Request(MCP_URL, { method: "OPTIONS", headers: { origin: "https://app.example" } }),
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example");
      expect(response.headers.get("access-control-expose-headers")).toContain("mcp-session-id");
    });

    it("blocks a host outside the allowlist", async () => {
      const { handler } = handlerWith({ allowedHosts: ["mcp.example"] });
      const response = await handler.fetch(post(initializeBody()));
      expect(response.status).toBe(403);
      expect((await readMessages(response))[0]?.error?.message).toContain("Host not allowed");
    });
  });

  describe("stateless mode", () => {
    it("issues no session id and releases the browser per request", async () => {
      const { handler, opened } = handlerWith({ stateless: true });
      const response = await handler.fetch(post(initializeBody()));
      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBeNull();
      expect(handler.sessionCount).toBe(0);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.closes).toBe(1);

      await handler.fetch(post(initializeBody(2)));
      expect(opened).toHaveLength(2);
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Node listener                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Drives the real Node listener with the real MCP client so the
 * IncomingMessage-to-Request adaptation is covered. Tools are listed but never
 * called with valid arguments, so no Chrome is launched.
 */
describe("startStagehandMcpHttpServer", () => {
  const started: StagehandMcpHttpServer[] = [];
  const clients: Client[] = [];

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await Promise.allSettled(started.splice(0).map((server) => server.close()));
  });

  async function serve(env: NodeJS.ProcessEnv = {}): Promise<StagehandMcpHttpServer> {
    const config = stagehandMcpConfigFromEnv(env, ["--transport", "http", "--port", "0"]);
    const server = await startStagehandMcpHttpServer(config);
    started.push(server);
    return server;
  }

  async function connect(url: string, token?: string): Promise<Client> {
    const client = new Client({ name: "stagehand-mcp-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(url),
        token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : undefined,
      ),
    );
    return client;
  }

  it("serves the exact tool contract over Streamable HTTP", async () => {
    const server = await serve();
    const client = await connect(server.url);
    expect(client.getServerVersion()).toMatchObject({ name: "stagehand" });
    const { tools } = await client.listTools();
    expect(tools).toStrictEqual(stagehandMcpTools());
  });

  it("adds search and fetch when a Browserbase key is configured", async () => {
    const server = await serve({ STAGEHAND_BROWSER: "local", BROWSERBASE_API_KEY: "bb_live_key" });
    const client = await connect(server.url);
    const { tools } = await client.listTools();
    expect(tools).toStrictEqual(stagehandMcpTools({ services: true }));
  });

  it("returns tool errors for invalid arguments without launching a browser", async () => {
    const server = await serve();
    const client = await connect(server.url);
    const result = await client.callTool({ name: "run", arguments: {} });
    expect(result.isError).toBe(true);
    await expect(client.ping()).resolves.toBeDefined();
  });

  it("reports health without an MCP handshake", async () => {
    const server = await serve();
    const response = await fetch(server.url.replace("/mcp", HEALTH_ENDPOINT));
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({ status: "ok", sessions: 0 });
  });

  it("404s any path other than the MCP endpoint", async () => {
    const server = await serve();
    const response = await fetch(server.url.replace("/mcp", "/"));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("/mcp") });
  });

  it("enforces the bearer token when one is configured", async () => {
    const server = await serve({ STAGEHAND_MCP_AUTH_TOKEN: "s3cret" });
    await expect(connect(server.url)).rejects.toThrow();
    const client = await connect(server.url, "s3cret");
    await expect(client.listTools()).resolves.toBeDefined();
  });
});
