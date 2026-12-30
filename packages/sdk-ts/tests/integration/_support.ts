import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { LLMGenerateResult } from "@browserbasehq/stagehand-protocol/types";
import {
  localBrowser,
  Stagehand,
  type ClientLLM,
  type LocalBrowserLaunchOptions,
} from "../../src/index.js";

export type FixtureResponse = {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
};

export type FixtureHandler = (
  request: IncomingMessage,
) => FixtureResponse | string | Promise<FixtureResponse | string>;

export type FixtureRoutes = Record<string, FixtureResponse | FixtureHandler | string>;

export type FixtureServer = {
  url: string;
  close(): Promise<void>;
};

const CLOSE_TIMEOUT_MS = 5_000;
const closePromises = new WeakMap<Stagehand, Promise<void>>();

export async function createStagehand(options?: {
  browser?: LocalBrowserLaunchOptions;
  model?: ClientLLM;
}): Promise<Stagehand> {
  const browser = await localBrowser.launch({ ...options?.browser, headless: true });
  try {
    return await Stagehand.create({
      browser,
      model: options?.model ?? {
        generate: async (): Promise<LLMGenerateResult> => ({
          role: "assistant",
          content: { type: "text", text: "The integration test stub model was not configured" },
          outputFormat: "text",
        }),
      },
      logging: {
        level: "off",
      },
    });
  } catch (error) {
    await Promise.resolve(browser.close()).catch(() => {});
    throw error;
  }
}

export function closeStagehand(stagehand?: Stagehand | null): Promise<void> {
  if (!stagehand) return Promise.resolve();

  const pending = closePromises.get(stagehand);
  if (pending) return pending;

  const close = settleWithTimeout(
    stagehand.close().finally(() => stagehand.browser.close()),
    CLOSE_TIMEOUT_MS,
  );
  closePromises.set(stagehand, close);
  return close;
}

export async function firstPage(stagehand: Stagehand) {
  const pages = await stagehand.browser.context.pages();
  return pages[0] ?? (await stagehand.browser.context.newPage());
}

export async function startFixtureServer(
  routesOrHtml: FixtureRoutes | FixtureHandler | string,
  options?: {
    onUpgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  },
): Promise<FixtureServer> {
  const routes =
    typeof routesOrHtml === "string"
      ? ({ "/": routesOrHtml } satisfies FixtureRoutes)
      : typeof routesOrHtml === "function"
        ? ({ "*": routesOrHtml } satisfies FixtureRoutes)
        : routesOrHtml;
  const server = createServer((request, response) => {
    void handleRequest(routes, request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end(error instanceof Error ? error.message : String(error));
    });
  });
  const upgradedSockets = new Set<Duplex>();
  if (options?.onUpgrade) {
    server.on("upgrade", (request, socket, head) => {
      upgradedSockets.add(socket);
      socket.once("close", () => upgradedSockets.delete(socket));
      socket.on("error", () => {});
      options.onUpgrade!(request, socket, head);
    });
  }

  await listen(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Fixture server did not bind to a TCP port");
  }

  let closePromise: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => {
      closePromise ??= (() => {
        for (const socket of upgradedSockets) socket.destroy();
        upgradedSockets.clear();
        return closeServer(server);
      })();
      return closePromise;
    },
  };
}

async function handleRequest(
  routes: FixtureRoutes,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const pathname = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
  const route = routes[pathname] ?? routes["*"];
  if (route === undefined) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
    return;
  }

  const result = typeof route === "function" ? await route(request) : route;
  const fixtureResponse = typeof result === "string" ? { body: result } : result;
  response.writeHead(fixtureResponse.status ?? 200, {
    "content-type": "text/html; charset=utf-8",
    ...fixtureResponse.headers,
  });
  response.end(fixtureResponse.body ?? "");
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeAllConnections();
  });
}

async function settleWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, timeoutMs);
  });

  try {
    await Promise.race([promise.catch(() => {}), timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}
