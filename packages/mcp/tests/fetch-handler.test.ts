import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import type { StagehandFacadeTools } from "../src/facade/tools.js";
import {
  createStagehandFetchHandler,
  type StagehandFetchHandlerOptions,
  type StagehandSessionHandle,
} from "../src/fetch-handler.js";

const MCP_URL = "http://mcp.test/mcp";
const ACCEPT = "application/json, text/event-stream";

type JsonRpcMessage = { id?: number; result?: any; error?: { code: number; message: string } };

/** A session handle whose browser is a stub, so no Chrome is launched. */
function fakeSession(): StagehandSessionHandle & { closes: number } {
  const facade = {
    snapshot: async () => "[1-1] button 'Search'",
    run: async (code: string) => ({ echoed: code }),
    runActions: async () => ({ completed: 1, url: "https://example.com/" }),
    screenshot: async () => ({ data: "AAAA", mimeType: "image/png" as const }),
  } as unknown as StagehandFacadeTools;

  return {
    closes: 0,
    provider: () => facade,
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
  it("negotiates a session and lists the three tools", async () => {
    const { handler, opened } = handlerWith();
    const { sessionId, messages } = await initialize(handler);
    expect(sessionId).toMatch(/[0-9a-f-]{36}/u);
    expect(messages[0]?.result?.serverInfo).toMatchObject({ name: "stagehand" });
    expect(messages[0]?.result?.instructions).toContain("exactly three tools");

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
