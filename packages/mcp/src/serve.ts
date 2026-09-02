import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { StagehandMcpConfig } from "./config.js";
import { createStagehandFetchHandler, type StagehandFetchHandler } from "./fetch-handler.js";
import { closeAll } from "./lifecycle.js";
import { sanitizeErrorMessage } from "./redact.js";
import { StagehandBrowserSession } from "./session.js";

export const MCP_ENDPOINT = "/mcp";
export const HEALTH_ENDPOINT = "/health";

export type StagehandMcpHttpServer = {
  readonly url: string;
  close(): Promise<void>;
};

/**
 * Starts the self-hosted Streamable HTTP listener: one browser per MCP
 * session, reaped when idle. A hosted deployment should skip this and mount
 * {@link createStagehandFetchHandler} on its own HTTP stack instead.
 */
export async function startStagehandMcpHttpServer(
  config: StagehandMcpConfig,
): Promise<StagehandMcpHttpServer> {
  const handler = createStagehandFetchHandler({
    openSession: () => new StagehandBrowserSession(config.browserConfig),
    maxSessions: config.maxSessions,
    sessionIdleTimeoutMs: config.sessionIdleTimeoutMs,
    authTokens: config.authTokens,
    ...(config.allowedOrigins ? { allowedOrigins: config.allowedOrigins } : {}),
    ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
    ...(config.maxScreenshotBase64Bytes === undefined
      ? {}
      : { maxScreenshotBase64Bytes: config.maxScreenshotBase64Bytes }),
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
    ...(hasBody
      ? { body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: "half" }
      : {}),
    // `duplex` is required for streamed request bodies but is missing from
    // the DOM RequestInit type Node reuses.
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

/** Installs signal handlers that close the listener within the grace window. */
export function installShutdownHandlers(server: StagehandMcpHttpServer): void {
  let closing = false;
  const shutdown = (code: number): void => {
    if (closing) return;
    closing = true;
    void closeAll([server]).then((clean) => {
      if (!clean) process.stderr.write("Failed to close the Stagehand MCP server cleanly.\n");
      process.exit(clean ? code : 1);
    });
  };
  process.once("SIGINT", () => shutdown(130));
  process.once("SIGTERM", () => shutdown(143));
}
