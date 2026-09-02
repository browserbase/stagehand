import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createStagehandMcpServer, type StagehandMcpServerOptions } from "./server.js";
import type { StagehandToolProvider } from "./tools.js";

/**
 * A browser bound to one MCP session. {@link StagehandBrowserSession} satisfies
 * this, and a hosted deployment can supply its own implementation — for
 * example one that leases a Browserbase session per end user.
 */
export interface StagehandSessionHandle {
  readonly provider: StagehandToolProvider;
  /** Timestamp of the last tool call, used to reap idle sessions. */
  readonly lastUsedAt: number;
  close(): Promise<void>;
}

export type StagehandFetchHandlerOptions = Omit<StagehandMcpServerOptions, "provider"> & {
  /**
   * Opens the browser for a new MCP session. Called once per session in
   * stateful mode and once per request in stateless mode.
   */
  openSession: (request: Request) => StagehandSessionHandle | Promise<StagehandSessionHandle>;
  /**
   * Serve every request with a throwaway server and no `Mcp-Session-Id`. Use
   * this on serverless platforms, where no two requests are guaranteed to
   * reach the same instance, and pair it with an `openSession` that attaches
   * to a browser owned outside this process.
   */
  stateless?: boolean;
  /** Rejects a new session once this many are live. Ignored when stateless. */
  maxSessions?: number;
  /** Closes a session whose last tool call is older than this. */
  sessionIdleTimeoutMs?: number;
  /** Accepted `Authorization: Bearer` values. Empty disables authentication. */
  authTokens?: readonly string[];
  /** Permitted `Origin` values. Unset disables origin checks and CORS replies. */
  allowedOrigins?: readonly string[];
  /** Permitted `Host` values, guarding against DNS rebinding. */
  allowedHosts?: readonly string[];
};

export type StagehandFetchHandler = {
  /** Handles one Streamable HTTP request. Safe to call concurrently. */
  fetch(request: Request): Promise<Response>;
  /** Live MCP session count. Always 0 in stateless mode. */
  readonly sessionCount: number;
  /** Closes every live session and its browser. */
  close(): Promise<void>;
};

type ActiveSession = {
  transport: WebStandardStreamableHTTPServerTransport;
  handle: StagehandSessionHandle;
};

const SESSION_HEADER = "mcp-session-id";

/**
 * Builds a Streamable HTTP handler over Web-standard `Request`/`Response`, so
 * it drops into Fastify, Hono, or any serverless `fetch` export without a
 * Node-specific adapter.
 */
export function createStagehandFetchHandler(
  options: StagehandFetchHandlerOptions,
): StagehandFetchHandler {
  const { openSession, stateless = false, sessionIdleTimeoutMs, maxSessions } = options;
  const sessions = new Map<string, ActiveSession>();

  const reapIdleSessions = (): void => {
    if (sessionIdleTimeoutMs === undefined) return;
    const cutoff = Date.now() - sessionIdleTimeoutMs;
    for (const [id, session] of sessions) {
      if (session.handle.lastUsedAt > cutoff) continue;
      sessions.delete(id);
      void session.handle.close().catch(() => undefined);
      void session.transport.close().catch(() => undefined);
    }
  };

  const serveStateless = async (request: Request): Promise<Response> => {
    const handle = await openOnce(request);
    const server = createStagehandMcpServer({ ...options, provider: handle.provider });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      // Nothing can resume a stateless request, so the browser is released as
      // soon as the response is produced.
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
    }
  };

  /**
   * A session can be torn down by a DELETE, a transport close, and the idle
   * reaper, so the browser is released at most once no matter how many of
   * those fire. Hosts get to write a plain `close`.
   */
  const openOnce = async (request: Request): Promise<StagehandSessionHandle> => {
    const handle = await openSession(request);
    let released: Promise<void> | undefined;
    return {
      provider: handle.provider,
      get lastUsedAt() {
        return handle.lastUsedAt;
      },
      close: () => (released ??= Promise.resolve(handle.close())),
    };
  };

  const serveStateful = async (request: Request): Promise<Response> => {
    reapIdleSessions();
    const sessionId = request.headers.get(SESSION_HEADER);
    const existing = sessionId === null ? undefined : sessions.get(sessionId);
    if (existing) return await existing.transport.handleRequest(request);
    if (sessionId !== null) {
      return jsonRpcError(404, -32001, "Unknown or expired MCP session; re-initialize.");
    }
    if (maxSessions !== undefined && sessions.size >= maxSessions) {
      return jsonRpcError(
        503,
        -32000,
        `Server is at its ${maxSessions}-session limit; retry once a session is released.`,
      );
    }

    const handle = await openOnce(request);
    const server = createStagehandMcpServer({ ...options, provider: handle.provider });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, handle });
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
        void handle.close().catch(() => undefined);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      void handle.close().catch(() => undefined);
    };
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (error) {
      await transport.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
      throw error;
    }
  };

  return {
    get sessionCount() {
      return sessions.size;
    },
    fetch: async (request) => {
      const rejection = validateRequest(request, options);
      if (rejection) return withCors(rejection, request, options.allowedOrigins);
      if (request.method === "OPTIONS") {
        return withCors(new Response(null, { status: 204 }), request, options.allowedOrigins);
      }
      const response = stateless ? await serveStateless(request) : await serveStateful(request);
      return withCors(response, request, options.allowedOrigins);
    },
    close: async () => {
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(
        active.flatMap((session) => [session.transport.close(), session.handle.close()]),
      );
    },
  };
}

function validateRequest(
  request: Request,
  options: StagehandFetchHandlerOptions,
): Response | undefined {
  const { allowedHosts, allowedOrigins, authTokens } = options;
  if (allowedHosts !== undefined) {
    const host = request.headers.get("host");
    if (host === null || !allowedHosts.includes(host)) {
      return jsonRpcError(403, -32000, "Host not allowed.");
    }
  }
  if (allowedOrigins !== undefined) {
    const origin = request.headers.get("origin");
    // A missing Origin is a non-browser client, which the browser-driven
    // DNS-rebinding attack this guards against cannot produce.
    if (origin !== null && !allowedOrigins.includes(origin)) {
      return jsonRpcError(403, -32000, "Origin not allowed.");
    }
  }
  if (authTokens !== undefined && authTokens.length > 0) {
    const presented = bearerToken(request.headers.get("authorization"));
    if (presented === undefined || !authTokens.some((token) => secretsMatch(token, presented))) {
      return jsonRpcError(401, -32000, "Missing or invalid bearer token.", {
        "www-authenticate": "Bearer",
      });
    }
  }
  return undefined;
}

function bearerToken(header: string | null): string | undefined {
  const match = header?.match(/^Bearer\s+(.+)$/iu);
  return match?.[1]?.trim() || undefined;
}

function secretsMatch(expected: string, presented: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(presented, "utf8");
  // timingSafeEqual throws on length mismatch, which would itself leak length.
  return left.length === right.length && timingSafeEqual(left, right);
}

function withCors(
  response: Response,
  request: Request,
  allowedOrigins: readonly string[] | undefined,
): Response {
  const origin = request.headers.get("origin");
  if (allowedOrigins === undefined || origin === null || !allowedOrigins.includes(origin)) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-credentials", "true");
  headers.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  headers.set("access-control-allow-headers", "authorization, content-type, mcp-session-id");
  headers.set("access-control-expose-headers", "mcp-session-id");
  headers.append("vary", "origin");
  return new Response(response.body, { status: response.status, statusText: "", headers });
}

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
