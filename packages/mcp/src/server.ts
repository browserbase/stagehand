import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  browserbaseServices,
  closeAll,
  StagehandBrowserSession,
  type AsyncCloser,
} from "./browser.js";
import type { StagehandMcpConfig } from "./config.js";
import {
  createStagehandMcpServer,
  sanitizeErrorMessage,
  type StagehandMcpServerOptions,
  type StagehandServicesProvider,
  type StagehandToolProvider,
} from "./tools.js";

/* -------------------------------------------------------------------------- */
/* Web-standard fetch handler                                                 */
/* -------------------------------------------------------------------------- */

/**
 * A browser bound to one MCP session. {@link StagehandBrowserSession} satisfies
 * this, and a hosted deployment can supply its own implementation — for
 * example one that leases a Browserbase session per end user.
 */
export interface StagehandSessionHandle {
  readonly provider: StagehandToolProvider;
  /**
   * This caller's Browserbase credentials, so a multi-tenant host can bill
   * search and fetch to the tenant it resolved from the request. Falls back to
   * the handler-level `services` when omitted.
   */
  readonly services?: StagehandServicesProvider;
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
      ...(handle.services === undefined ? {} : { services: handle.services }),
      get lastUsedAt() {
        return handle.lastUsedAt;
      },
      close: () => (released ??= Promise.resolve(handle.close())),
    };
  };

  /** Per-caller credentials win over the handler-level default. */
  const serverFor = (handle: StagehandSessionHandle): StagehandMcpServerOptions => ({
    ...options,
    provider: handle.provider,
    ...(handle.services === undefined ? {} : { services: handle.services }),
  });

  const serveStateless = async (request: Request): Promise<Response> => {
    const handle = await openOnce(request);
    const server = createStagehandMcpServer(serverFor(handle));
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
    const server = createStagehandMcpServer(serverFor(handle));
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

/* -------------------------------------------------------------------------- */
/* Self-hosted transports                                                     */
/* -------------------------------------------------------------------------- */

export const MCP_ENDPOINT = "/mcp";
export const HEALTH_ENDPOINT = "/health";
export const STDIO_READY_MESSAGE = "Stagehand MCP server listening on stdio";

export type StagehandMcpHttpServer = {
  readonly url: string;
  close(): Promise<void>;
};

/**
 * Turns the process configuration into the options both transports share: one
 * lazily launched browser per session, and Browserbase search and fetch
 * whenever an API key is present.
 */
function serverOptions(
  config: StagehandMcpConfig,
): Pick<StagehandMcpServerOptions, "services" | "maxScreenshotBase64Bytes"> {
  const apiKey = config.browserConfig.browserbaseApiKey;
  return {
    ...(apiKey === undefined ? {} : { services: () => browserbaseServices(apiKey) }),
    ...(config.maxScreenshotBase64Bytes === undefined
      ? {}
      : { maxScreenshotBase64Bytes: config.maxScreenshotBase64Bytes }),
  };
}

/**
 * Starts the self-hosted Streamable HTTP listener: one browser per MCP
 * session, reaped when idle. A hosted deployment should skip this and mount
 * {@link createStagehandFetchHandler} on its own HTTP stack instead.
 */
export async function startStagehandMcpHttpServer(
  config: StagehandMcpConfig,
): Promise<StagehandMcpHttpServer> {
  const handler = createStagehandFetchHandler({
    ...serverOptions(config),
    openSession: () => new StagehandBrowserSession(config.browserConfig),
    maxSessions: config.maxSessions,
    sessionIdleTimeoutMs: config.sessionIdleTimeoutMs,
    authTokens: config.authTokens,
    ...(config.allowedOrigins ? { allowedOrigins: config.allowedOrigins } : {}),
    ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
  });

  const server = createServer((request, response) => {
    void route(request, response, handler).catch((error: unknown) => {
      const message = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
      }
      response.end(JSON.stringify({ error: message }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : config.port;
  return {
    url: `http://${config.host}:${port}${MCP_ENDPOINT}`,
    close: async () => {
      await handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  handler: StagehandFetchHandler,
): Promise<void> {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === HEALTH_ENDPOINT) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", sessions: handler.sessionCount }));
    return;
  }
  if (path !== MCP_ENDPOINT) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: `Not found. MCP is served at ${MCP_ENDPOINT}.` }));
    return;
  }
  await writeWebResponse(await handler.fetch(toWebRequest(request)), response);
}

/** Adapts `node:http` to the Web-standard `Request` the handler expects. */
function toWebRequest(request: IncomingMessage): Request {
  const host = request.headers.host ?? "localhost";
  const url = new URL(request.url ?? "/", `http://${host}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) headers.append(name, entry);
  }
  const method = request.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url, {
    method,
    headers,
    // `duplex` is required for streamed request bodies but is missing from
    // the DOM RequestInit type Node reuses.
    ...(hasBody
      ? { body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: "half" }
      : {}),
  } as RequestInit);
}

async function writeWebResponse(source: Response, response: ServerResponse): Promise<void> {
  for (const [name, value] of source.headers) response.setHeader(name, value);
  response.writeHead(source.status);
  if (!source.body) {
    response.end();
    return;
  }
  // SSE clients need the headers before the first event, which Node would
  // otherwise hold until the socket buffer fills.
  response.flushHeaders();
  await pipeline(Readable.fromWeb(source.body as never), response);
}

/**
 * Serves one browser over stdio for a local MCP client. The browser is launched
 * on the first tool call, so a client that only lists tools never starts Chrome.
 */
export async function runStagehandMcpStdio(config: StagehandMcpConfig): Promise<void> {
  const session = new StagehandBrowserSession(config.browserConfig);
  const server = createStagehandMcpServer({
    ...serverOptions(config),
    provider: session.provider,
  });

  const shutdown = shutdownOnce([session, server]);
  process.once("SIGINT", () => shutdown(130));
  process.once("SIGTERM", () => shutdown(143));
  process.stdin.once("end", () => shutdown(0));
  process.stdin.once("close", () => shutdown(0));

  try {
    await server.connect(new StdioServerTransport());
    process.stderr.write(`${STDIO_READY_MESSAGE}\n`);
  } catch (error) {
    process.stderr.write(
      `${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}\n`,
    );
    shutdown(1);
  }
}

/** Installs signal handlers that close the listener within the grace window. */
export function installShutdownHandlers(server: StagehandMcpHttpServer): void {
  const shutdown = shutdownOnce([server]);
  process.once("SIGINT", () => shutdown(130));
  process.once("SIGTERM", () => shutdown(143));
}

function shutdownOnce(resources: readonly AsyncCloser[]): (code: number) => void {
  let closing = false;
  return (code) => {
    if (closing) return;
    closing = true;
    void closeAll(resources).then((clean) => {
      if (!clean) process.stderr.write("Failed to close the Stagehand MCP server cleanly.\n");
      process.exit(clean ? code : 1);
    });
  };
}
