import { mkdtemp, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod/v4";
import type { RPCMethod } from "@browserbasehq/stagehand-protocol/json-rpc/schemas";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import { MAX_CALLBACK_BATCH_TIMEOUT_MS } from "@browserbasehq/stagehand-protocol/schemas";
import type { StagehandRpcNotification } from "@browserbasehq/stagehand-protocol/types";
import {
  type ConsoleListener,
  BrowserClipboard,
  BrowserContext,
  type ExperimentalBatchContext,
  Locator,
  Page,
  Request,
  type RequestListener,
  Response,
  Stagehand,
  type StagehandMetrics,
  WebMCPInvocation,
  WebMCPTool,
  type WebMCPToolIdentity,
  type ToolsAddedListener,
  type ToolsRemovedListener,
} from "../src/index.js";
import {
  browserPlatform,
  type BrowserApiPlatform,
} from "@browserbasehq/stagehand-browser-api/platform";
import { nodeBrowserApiPlatform } from "../src/nodeBrowserApiPlatform.js";
import { RPCClient } from "../src/rpcClient.js";
import {
  attachStagehandBrowserContext,
  claimStagehandBrowserHandle,
  createStagehandBrowserHandle,
} from "../src/browser/index.js";

type ProtocolCall = { method: string; params: unknown };
type CallbackBatchCall = {
  callbackSource: string;
  input: unknown;
  pageId?: string;
  timeout: number;
};

class FakeProtocolClient extends RPCClient {
  readonly calls: ProtocolCall[] = [];
  readonly batchCalls: CallbackBatchCall[] = [];
  batchHandler: (input: CallbackBatchCall) => Promise<unknown> = async () => ({
    title: "Example",
  });
  responses = new Map<string, unknown[]>();
  readonly listeners = new Set<(notification: StagehandRpcNotification) => void>();

  constructor(readonly platform: BrowserApiPlatform = nodeBrowserApiPlatform) {
    super({
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test",
      serviceWorker: {
        targetId: "worker-target",
        url: "chrome-extension://stagehand/service-worker.js",
        title: "Stagehand",
        extensionId: "stagehand",
      },
      send: async () => {},
      close: () => {},
    });
  }

  queueResponse<Method extends RPCMethod>(
    method: Method,
    response: z.input<Method["result"]> | Error,
  ): void {
    const responses = this.responses.get(method.name) ?? [];
    responses.push(response);
    this.responses.set(method.name, responses);
  }

  async send<Method extends RPCMethod>(
    method: Method,
    params: z.input<Method["params"]>,
  ): Promise<z.output<Method["result"]>> {
    this.calls.push({ method: method.name, params });
    if (method.name === StagehandMethods.stagehandCallbackBatch.name) {
      const batchParams = params as {
        callbackSource: string;
        input?: unknown;
        options: { pageId?: string; timeout: number };
      };
      const call: CallbackBatchCall = {
        callbackSource: batchParams.callbackSource,
        input: batchParams.input,
        ...(batchParams.options.pageId ? { pageId: batchParams.options.pageId } : {}),
        timeout: batchParams.options.timeout,
      };
      this.batchCalls.push(call);
      const value = await this.batchHandler(call);
      return method.result.parse(value === undefined ? {} : { value }) as z.output<
        Method["result"]
      >;
    }
    const responses = this.responses.get(method.name);
    if (!responses?.length) {
      throw new Error(`No fake response queued for ${method.name}`);
    }
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return method.result.parse(response) as z.output<Method["result"]>;
  }

  onNotification(listener: (notification: StagehandRpcNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitNotification(notification: StagehandRpcNotification): void {
    for (const listener of this.listeners) listener(notification);
  }

  close(): void {}
}

function createStagehandWithClientForTest(client: RPCClient): Stagehand {
  const browser = createStagehandBrowserHandle({
    provider: "local",
    origin: "connected",
    attachment: {},
    close: () => {},
  });
  claimStagehandBrowserHandle(browser);
  attachStagehandBrowserContext(browser, new BrowserContext(client, () => browser.close()));
  const stagehand = Object.create(Stagehand.prototype) as Stagehand;
  Object.assign(stagehand, { browserHandle: browser });
  stagehand.rpcClient = client;
  stagehand.isInitialized = true;
  return stagehand;
}

function requestCall<Method extends RPCMethod>(
  method: Method,
  params: z.input<Method["params"]>,
): ProtocolCall {
  return { method: method.name, params };
}

const zeroUsage = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedInputTokens: 0,
  inferenceTimeMs: 0,
};
describe("Stagehand TS object wrapper", () => {
  it("preserves the metrics type in experimental batch callbacks", () => {
    expectTypeOf<ExperimentalBatchContext["metrics"]>().returns.toEqualTypeOf<
      Promise<StagehandMetrics>
    >();
  });

  it("exposes an async callback-first experimental batch API", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);
    const callback = async ({ page }: { page: Page }, input: { id: number }) => ({
      title: await page.title(),
      id: input.id,
    });

    const pending = stagehand.experimentalBatch(callback, { id: 7 }, { timeout: 2_000 });
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).resolves.toEqual({ title: "Example" });
    expect(client.batchCalls).toHaveLength(1);
    expect(client.batchCalls[0]?.callbackSource).toContain("async");
    expect(client.batchCalls[0]?.input).toEqual({ id: 7 });
    expect(client.batchCalls[0]?.timeout).toBe(2_000);
  });

  it("forwards the selected page to the callback batch transport", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-2" });
    client.batchHandler = async () => undefined;

    await expect(
      stagehand.experimentalBatch(async () => undefined, undefined, { page }),
    ).resolves.toBeUndefined();

    expect(client.batchCalls).toHaveLength(1);
    expect(client.batchCalls[0]?.pageId).toBe("page-2");
  });

  it("rejects null experimental batch options with a controlled error", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);

    await expect(
      stagehand.experimentalBatch(async () => undefined, undefined, null as never),
    ).rejects.toThrow(new TypeError("stagehand.experimentalBatch() options must be an object"));
    expect(client.batchCalls).toHaveLength(0);
  });

  it("bounds experimental batch timeouts below Chromium's timer limit", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);
    client.batchHandler = async () => undefined;

    await expect(
      stagehand.experimentalBatch(async () => undefined, undefined, {
        timeout: MAX_CALLBACK_BATCH_TIMEOUT_MS,
      }),
    ).resolves.toBeUndefined();
    await expect(
      stagehand.experimentalBatch(async () => undefined, undefined, {
        timeout: MAX_CALLBACK_BATCH_TIMEOUT_MS + 1,
      }),
    ).rejects.toThrow(`must not exceed ${MAX_CALLBACK_BATCH_TIMEOUT_MS} milliseconds`);
    expect(client.batchCalls).toHaveLength(1);
  });

  it("allows native-code text inside a serializable experimental batch callback", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);

    await stagehand.experimentalBatch(async () => {
      return "[native code]";
    });

    expect(client.batchCalls).toHaveLength(1);
    expect(client.batchCalls[0]?.callbackSource).toContain('return "[native code]"');
  });

  it("rejects actual native functions as experimental batch callbacks", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);

    await expect(stagehand.experimentalBatch(Math.max as never)).rejects.toThrow(
      "stagehand.experimentalBatch() callback must be serializable JavaScript",
    );
    expect(client.batchCalls).toHaveLength(0);
  });

  it("provides an initialized Stagehand test wrapper", () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);

    expect(stagehand.initialized).toBe(true);
    expect(stagehand.browser.context).toBeInstanceOf(BrowserContext);
    expect(client.calls).toStrictEqual([]);
  });

  it("closes the remote runtime", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.stagehandClose, { closed: true });
    const stagehand = createStagehandWithClientForTest(client);

    await stagehand.close();

    expect(stagehand.initialized).toBe(false);
    expect(client.calls).toStrictEqual([requestCall(StagehandMethods.stagehandClose, {})]);
  });

  it("wraps context.pages results as Page objects", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextPages, [
      { pageId: "page-1", url: "https://example.com", title: "Example" },
      { pageId: "page-2" },
    ]);
    const stagehand = createStagehandWithClientForTest(client);

    const pages = await stagehand.browser.context.pages();

    expect(client.calls).toStrictEqual([requestCall(StagehandMethods.contextPages, {})]);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toBeInstanceOf(Page);
    expect(pages[0]?.pageId).toBe("page-1");
    expect(pages[0]?.ref).toStrictEqual({
      pageId: "page-1",
      url: "https://example.com",
      title: "Example",
    });
    expect(pages[1]?.pageId).toBe("page-2");
  });

  it("wraps context.newPage results and serializes its optional URL", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextNewPage, {
      pageId: "new-page",
      url: "https://browserbase.com",
    });
    client.queueResponse(StagehandMethods.contextNewPage, {
      pageId: "blank-page",
      url: "about:blank",
    });
    const stagehand = createStagehandWithClientForTest(client);

    const page = await stagehand.browser.context.newPage("https://browserbase.com");
    const blankPage = await stagehand.browser.context.newPage();

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextNewPage, { url: "https://browserbase.com" }),
      requestCall(StagehandMethods.contextNewPage, {}),
    ]);
    expect(page).toBeInstanceOf(Page);
    expect(page.pageId).toBe("new-page");
    expect(page.ref).toStrictEqual({
      pageId: "new-page",
      url: "https://browserbase.com",
    });
    expect(blankPage.pageId).toBe("blank-page");
  });

  it("wraps the active page and maps a missing active page to undefined", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextActivePage, {
      pageId: "active-page",
      url: "https://example.com/active",
    });
    client.queueResponse(StagehandMethods.contextActivePage, null);
    const stagehand = createStagehandWithClientForTest(client);

    const activePage = await stagehand.browser.context.activePage();
    const missingActivePage = await stagehand.browser.context.activePage();

    expect(activePage).toBeInstanceOf(Page);
    expect(activePage?.ref).toStrictEqual({
      pageId: "active-page",
      url: "https://example.com/active",
    });
    expect(missingActivePage).toBeUndefined();
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextActivePage, {}),
      requestCall(StagehandMethods.contextActivePage, {}),
    ]);
  });

  it("routes context.setActivePage and closes the browser without context.close", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextSetActivePage, { ok: true });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    await stagehand.browser.context.setActivePage(page);
    await stagehand.browser.context.close();

    expect(stagehand.browser.closed).toBe(true);
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextSetActivePage, { pageId: "page-1" }),
    ]);
  });

  it("normalizes context init script content and functions", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextAddInitScript, { ok: true });
    client.queueResponse(StagehandMethods.contextAddInitScript, { ok: true });
    const stagehand = createStagehandWithClientForTest(client);
    const script = (arg: { ready: boolean }) => {
      globalThis.document.title = String(arg.ready);
    };

    await stagehand.browser.context.addInitScript({ content: "globalThis.fromContent = true" });
    await stagehand.browser.context.addInitScript(script, { ready: true });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextAddInitScript, {
        source: "globalThis.fromContent = true",
      }),
      requestCall(StagehandMethods.contextAddInitScript, {
        source: `(${script.toString()})({"ready":true})`,
      }),
    ]);
  });

  it("routes context headers and adapts domain policy results", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextSetExtraHTTPHeaders, { ok: true });
    client.queueResponse(StagehandMethods.contextGetDomainPolicy, {
      allowedDomains: ["example.com"],
      blockedDomains: ["blocked.example.com"],
    });
    client.queueResponse(StagehandMethods.contextGetDomainPolicy, null);
    client.queueResponse(StagehandMethods.contextSetDomainPolicy, { ok: true });
    client.queueResponse(StagehandMethods.contextSetDomainPolicy, { ok: true });
    const stagehand = createStagehandWithClientForTest(client);

    await stagehand.browser.context.setExtraHTTPHeaders({
      "X-Request-ID": "request-1",
      doNotRenameMe: "value",
    });
    await expect(stagehand.browser.context.getDomainPolicy()).resolves.toStrictEqual({
      allowedDomains: ["example.com"],
      blockedDomains: ["blocked.example.com"],
    });
    await expect(stagehand.browser.context.getDomainPolicy()).resolves.toBeNull();
    await stagehand.browser.context.setDomainPolicy({ allowedDomains: ["example.test"] });
    await stagehand.browser.context.setDomainPolicy(null);

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextSetExtraHTTPHeaders, {
        headers: { "X-Request-ID": "request-1", doNotRenameMe: "value" },
      }),
      requestCall(StagehandMethods.contextGetDomainPolicy, {}),
      requestCall(StagehandMethods.contextGetDomainPolicy, {}),
      requestCall(StagehandMethods.contextSetDomainPolicy, {
        policy: { allowedDomains: ["example.test"] },
      }),
      requestCall(StagehandMethods.contextSetDomainPolicy, { policy: null }),
    ]);
  });

  it("routes context cookies and serializes regular-expression filters", async () => {
    const client = new FakeProtocolClient();
    const cookie = {
      name: "session-id",
      value: "abc123",
      domain: "example.test",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax" as const,
    };
    client.queueResponse(StagehandMethods.contextCookies, [cookie]);
    client.queueResponse(StagehandMethods.contextCookies, []);
    client.queueResponse(StagehandMethods.contextAddCookies, { ok: true });
    client.queueResponse(StagehandMethods.contextClearCookies, { ok: true });
    client.queueResponse(StagehandMethods.contextClearCookies, { ok: true });
    const stagehand = createStagehandWithClientForTest(client);
    const cookieParam = {
      name: "preference",
      value: "compact",
      url: "https://example.test/account",
      httpOnly: false,
      sameSite: "Lax" as const,
    };

    await expect(
      stagehand.browser.context.cookies("https://example.test/account"),
    ).resolves.toStrictEqual([cookie]);
    await expect(stagehand.browser.context.cookies()).resolves.toStrictEqual([]);
    await stagehand.browser.context.addCookies([cookieParam]);
    await stagehand.browser.context.clearCookies({
      name: /^session-/gi,
      domain: "example.test",
      path: /^\/account/,
    });
    await stagehand.browser.context.clearCookies();

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextCookies, {
        urls: "https://example.test/account",
      }),
      requestCall(StagehandMethods.contextCookies, {}),
      requestCall(StagehandMethods.contextAddCookies, { cookies: [cookieParam] }),
      requestCall(StagehandMethods.contextClearCookies, {
        options: {
          name: { source: "^session-", flags: "gi" },
          domain: "example.test",
          path: { source: "^\\/account", flags: "" },
        },
      }),
      requestCall(StagehandMethods.contextClearCookies, {}),
    ]);
  });

  it("lazily exposes a clipboard facade and routes all clipboard operations", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextClipboardReadText, "clipboard text");
    client.queueResponse(StagehandMethods.contextClipboardWriteText, { ok: true });
    client.queueResponse(StagehandMethods.contextClipboardClear, { ok: true });
    client.queueResponse(StagehandMethods.contextClipboardPaste, { ok: true });
    client.queueResponse(StagehandMethods.contextClipboardCopy, { ok: true });
    client.queueResponse(StagehandMethods.contextClipboardCut, { ok: true });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    const clipboard = stagehand.browser.context.clipboard;
    expect(clipboard).toBeInstanceOf(BrowserClipboard);
    expect(stagehand.browser.context.clipboard).toBe(clipboard);
    expect(client.calls).toStrictEqual([]);

    await expect(clipboard.readText({ page })).resolves.toBe("clipboard text");
    await clipboard.writeText("new clipboard text");
    await clipboard.clear({ page });
    await clipboard.paste({ page, shortcut: "Control+V" });
    await clipboard.copy();
    await clipboard.cut({ page });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextClipboardReadText, { pageId: "page-1" }),
      requestCall(StagehandMethods.contextClipboardWriteText, { text: "new clipboard text" }),
      requestCall(StagehandMethods.contextClipboardClear, { pageId: "page-1" }),
      requestCall(StagehandMethods.contextClipboardPaste, {
        pageId: "page-1",
        shortcut: "Control+V",
      }),
      requestCall(StagehandMethods.contextClipboardCopy, {}),
      requestCall(StagehandMethods.contextClipboardCut, { pageId: "page-1" }),
    ]);
  });

  it("routes page.goto and updates the page ref", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageGoto, {
      page: {
        pageId: "page-1",
        url: "https://example.com/next",
        title: "Next",
      },
      response: {
        responseId: "response-1",
        url: "https://example.com/next",
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/html" },
        fromServiceWorker: false,
      },
    });
    const page = new Page(client, { pageId: "page-1", url: "about:blank" });

    const response = await page.goto("https://example.com/next", {
      waitUntil: "load",
      timeout: 5000,
    });

    expect(response).toBeInstanceOf(Response);
    expect(response?.url()).toBe("https://example.com/next");
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageGoto, {
        pageId: "page-1",
        url: "https://example.com/next",
        options: {
          waitUntil: "load",
          timeout: 5000,
        },
      }),
    ]);
    expect(page.ref).toStrictEqual({
      pageId: "page-1",
      url: "https://example.com/next",
      title: "Next",
    });
  });

  it("preserves the console callback and subscription types", () => {
    expectTypeOf<Page["onConsole"]>().parameter(0).toEqualTypeOf<ConsoleListener>();
    expectTypeOf<ConsoleListener>().toEqualTypeOf<Parameters<Page["on"]>[1]>();
    expectTypeOf<Page["onConsole"]>().returns.toEqualTypeOf<ReturnType<Page["on"]>>();
  });

  it.each(["on", "onConsole"] as const)(
    "subscribes with page.on, canonicalizes console events, and unsubscribes (%s)",
    async (method) => {
      const subscribe = (page: Page, listener: Parameters<Page["onConsole"]>[0]) =>
        method === "on" ? page.on("console", listener) : page.onConsole(listener);
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.pageOn, { ok: true });
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      const page = new Page(client, { pageId: "page-1" });
      const events: unknown[] = [];

      const subscription = await subscribe(page, (event) => events.push(event));
      const subscriptionId = (client.calls[0]!.params as { subscriptionId: string }).subscriptionId;
      client.emitNotification({
        jsonrpc: "2.0",
        method: "page.cdp_event",
        params: {
          subscriptionId,
          event: {
            pageId: "page-1",
            method: "Runtime.consoleAPICalled",
            params: { type: "log", executionContextId: 1 },
            sessionId: "session-1",
            targetId: "target-1",
          },
        },
      });

      expect(events).toStrictEqual([
        {
          pageId: "page-1",
          method: "Runtime.consoleAPICalled",
          params: { type: "log", executionContextId: 1 },
          sessionId: "session-1",
          targetId: "target-1",
        },
      ]);
      expect(client.calls[0]).toStrictEqual(
        requestCall(StagehandMethods.pageOn, {
          pageId: "page-1",
          subscriptionId,
          event: "console",
        }),
      );

      await subscription.unsubscribe();
      expect(client.calls[1]).toStrictEqual(
        requestCall(StagehandMethods.pageOff, { subscriptionId }),
      );
      expect(client.listeners).toHaveLength(0);
    },
  );

  it.each(["toolsadded", "toolsremoved", "unknown", ""])(
    "rejects unsupported generic page.on event %j before subscribing",
    async (event) => {
      const client = new FakeProtocolClient();
      const page = new Page(client, { pageId: "page-1" });
      await expect(page.on(event as "console", () => {})).rejects.toThrow(
        'page.on only supports "console" events',
      );
      expect(client.calls).toHaveLength(0);
      expect(client.listeners).toHaveLength(0);
    },
  );

  it.each(["on", "onConsole"] as const)(
    "cleans up page.on state when remote registration fails (%s)",
    async (method) => {
      const subscribe = (page: Page, listener: Parameters<Page["onConsole"]>[0]) =>
        method === "on" ? page.on("console", listener) : page.onConsole(listener);
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.pageOn, new Error("registration failed"));
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      client.queueResponse(StagehandMethods.pageClose, { closed: true });
      const page = new Page(client, { pageId: "page-1" });

      await expect(subscribe(page, () => {})).rejects.toThrow("registration failed");
      expect(client.listeners).toHaveLength(0);

      await page.close();
      expect(client.calls.map((call) => call.method)).toStrictEqual([
        "page.on",
        "page.off",
        "page.close",
      ]);
    },
  );

  it("delivers response wrappers with lazy body methods and filters subscription IDs", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageOn, { ok: true });
    client.queueResponse(StagehandMethods.pageOff, { ok: true });
    client.queueResponse(StagehandMethods.responseBody, {
      body: "eyJvayI6dHJ1ZX0=",
      base64Encoded: true,
    });
    const page = new Page(client, { pageId: "page-1" });
    const received: Response[] = [];
    const subscription = await page.onResponse((response) => received.push(response));
    const { subscriptionId } = client.calls[0]!.params as { subscriptionId: string };
    const params = {
      subscriptionId,
      event: "response" as const,
      pageId: "page-1",
      sessionId: "child",
      targetId: "child",
      response: {
        responseId: "response-1",
        url: "https://example.test/api",
        status: 200,
        statusText: "OK",
        headers: {},
        fromServiceWorker: false,
      },
    };
    client.emitNotification({
      jsonrpc: "2.0",
      method: "page.event",
      params: { ...params, subscriptionId: "other" },
    });
    expect(received).toHaveLength(0);
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });
    expect(received[0]).toBeInstanceOf(Response);
    expect(client.calls).toHaveLength(1);
    await expect(received[0]!.json()).resolves.toEqual({ ok: true });
    expect(client.calls[1]!.params).toEqual({ responseId: "response-1" });
    await subscription.unsubscribe();
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });
    expect(received).toHaveLength(1);
  });

  it("delivers request wrappers and filters unrelated subscriptions", async () => {
    expectTypeOf<Page["onRequest"]>().parameter(0).toEqualTypeOf<RequestListener>();
    expectTypeOf<RequestListener>().parameter(0).toEqualTypeOf<Request>();
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageOn, { ok: true });
    client.queueResponse(StagehandMethods.pageOff, { ok: true });
    client.queueResponse(StagehandMethods.requestPostData, { postData: btoa('{"query":"x"}') });
    const page = new Page(client, { pageId: "page-1" });
    const received: Request[] = [];
    const subscription = await page.onRequest((request) => received.push(request));
    const { subscriptionId } = client.calls[0]!.params as { subscriptionId: string };
    expect(client.calls[0]).toStrictEqual(
      requestCall(StagehandMethods.pageOn, { pageId: "page-1", subscriptionId, event: "request" }),
    );
    const request = {
      requestId: "request-1",
      url: "https://example.test/api",
      method: "POST",
      headers: { "content-type": "application/json" },
      hasPostData: true,
      resourceType: "fetch",
      isNavigationRequest: false,
      frameId: "child-frame",
    };
    const params = {
      subscriptionId,
      event: "request" as const,
      pageId: "page-1",
      sessionId: "child",
      targetId: "child",
      request,
    };
    client.emitNotification({
      jsonrpc: "2.0",
      method: "page.event",
      params: { ...params, subscriptionId: "other" },
    });
    expect(received).toHaveLength(0);
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });

    const [delivered] = received;
    expect(delivered).toBeInstanceOf(Request);
    expect(delivered!.url()).toBe(request.url);
    expect(delivered!.method()).toBe("POST");
    expect(client.calls).toHaveLength(1);
    await expect(delivered!.postData()).resolves.toBe('{"query":"x"}');
    await expect(delivered!.postDataJSON()).resolves.toEqual({ query: "x" });
    expect(client.calls[1]).toStrictEqual(
      requestCall(StagehandMethods.requestPostData, { requestId: "request-1" }),
    );
    expect(delivered!.resourceType()).toBe("fetch");
    expect(delivered!.isNavigationRequest()).toBe(false);
    expect(delivered!.frameId()).toBe("child-frame");
    const headers = delivered!.headers();
    headers["content-type"] = "mutated";
    expect(delivered!.headers()).toStrictEqual(request.headers);
    expect(client.calls).toHaveLength(2);

    await subscription.unsubscribe();
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });
    expect(received).toHaveLength(1);
  });

  it("explains when the runtime is too old for onRequest and keeps other failures", async () => {
    const olderRuntime = new Error("x".repeat(80_000), {
      cause: {
        code: -32602,
        message: "x".repeat(80_000),
        data: {
          name: "ZodError",
          issues: [
            {
              code: "invalid_union",
              errors: [
                [{ code: "invalid_value", path: ["method"] }],
                [{ code: "invalid_value", path: ["params", "event"] }],
              ],
            },
          ],
        },
      },
    });
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageOn, olderRuntime);
    client.queueResponse(StagehandMethods.pageOff, { ok: true });
    const page = new Page(client, { pageId: "page-1" });
    const error = (await page.onRequest(() => {}).catch((caught: unknown) => caught)) as Error;
    expect(error.message).toBe(
      "page.onRequest() is unavailable because the connected Stagehand extension is older than this SDK",
    );
    expect(error.cause).toStrictEqual({ code: -32602 });
    expect(client.calls.map((call) => call.method)).toStrictEqual(["page.on", "page.off"]);
    expect(client.listeners).toHaveLength(0);

    for (const unrelated of [
      new Error("bad page", {
        cause: { code: -32602, data: { issues: [{ path: ["params", "pageId"] }] } },
      }),
      new Error("internal", { cause: { code: -32603 } }),
      new Error("transport closed"),
    ]) {
      const other = new FakeProtocolClient();
      other.queueResponse(StagehandMethods.pageOn, unrelated);
      other.queueResponse(StagehandMethods.pageOff, { ok: true });
      await expect(new Page(other, { pageId: "page-1" }).onRequest(() => {})).rejects.toBe(
        unrelated,
      );
    }
  });

  it("exposes request metadata with defensive header copies", () => {
    const descriptor = {
      requestId: "request-1",
      url: "https://example.test/api",
      method: "POST",
      headers: { "content-type": "application/json" },
      hasPostData: true,
      resourceType: "fetch",
      isNavigationRequest: false,
      frameId: "child-frame",
    };
    const request = new Request(new FakeProtocolClient(), descriptor);
    descriptor.headers["content-type"] = "mutated";

    expect(request.url()).toBe("https://example.test/api");
    expect(request.method()).toBe("POST");
    expect(request.resourceType()).toBe("fetch");
    expect(request.isNavigationRequest()).toBe(false);
    expect(request.frameId()).toBe("child-frame");
    const headers = request.headers();
    headers["content-type"] = "mutated";
    expect(request.headers()).toStrictEqual({ "content-type": "application/json" });
  });

  it("reads request bodies lazily and parses them like Playwright", async () => {
    const request = (postData: string | null, headers: Record<string, string> = {}) => {
      const client = new FakeProtocolClient();
      if (postData !== null) {
        client.queueResponse(StagehandMethods.requestPostData, {
          postData: btoa(postData),
        });
      }
      return {
        client,
        request: new Request(client, {
          requestId: "request-1",
          url: "https://example.test/",
          method: "POST",
          headers,
          hasPostData: postData !== null,
          resourceType: "fetch",
          isNavigationRequest: false,
          frameId: null,
        }),
      };
    };
    const empty = request(null);
    await expect(empty.request.postDataBuffer()).resolves.toBeNull();
    await expect(empty.request.postDataJSON()).resolves.toBeNull();
    expect(empty.client.calls).toHaveLength(0);

    const form = request("a=1&b=two+words", {
      "content-type": " Application/X-WWW-Form-Urlencoded ; charset=UTF-8",
    });
    await expect(form.request.postDataJSON()).resolves.toStrictEqual({ a: "1", b: "two words" });
    await expect(form.request.postData()).resolves.toBe("a=1&b=two+words");
    expect(form.client.calls).toHaveLength(1);

    const mixedCaseHeader = request("a=1", { "Content-Type": "application/x-www-form-urlencoded" });
    await expect(mixedCaseHeader.request.postDataJSON()).resolves.toStrictEqual({ a: "1" });
    await expect(request("[1,2]").request.postDataJSON()).resolves.toStrictEqual([1, 2]);
    await expect(request("not json").request.postDataJSON()).rejects.toThrow(SyntaxError);
    await expect(
      request("a=1", {
        "content-type": "application/x-www-form-urlencoded-lookalike",
      }).request.postDataJSON(),
    ).rejects.toThrow(SyntaxError);

    const binary = new FakeProtocolClient();
    binary.queueResponse(StagehandMethods.requestPostData, { postData: "AP8=" });
    const binaryRequest = new Request(binary, {
      requestId: "binary",
      url: "https://example.test/",
      method: "PUT",
      headers: {},
      hasPostData: true,
      resourceType: "fetch",
      isNavigationRequest: false,
      frameId: null,
    });
    await expect(binaryRequest.postDataBuffer()).resolves.toStrictEqual(
      new Uint8Array([0x00, 0xff]),
    );
  });

  it("delivers added tools as callable wrappers and filters unrelated events", async () => {
    expectTypeOf<Page["onToolsAdded"]>().parameter(0).toEqualTypeOf<ToolsAddedListener>();
    expectTypeOf<ToolsAddedListener>().parameter(0).toEqualTypeOf<WebMCPTool[]>();
    expectTypeOf<Page["onToolsRemoved"]>().parameter(0).toEqualTypeOf<ToolsRemovedListener>();
    expectTypeOf<ToolsRemovedListener>().parameter(0).toEqualTypeOf<WebMCPToolIdentity[]>();
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageOn, { ok: true });
    client.queueResponse(StagehandMethods.pageOff, { ok: true });
    client.queueResponse(StagehandMethods.pageWebMCPInvokeTool, {
      invocationId: "invocation-1",
      frameId: "child",
      toolName: "search",
      input: { searchQuery: "hello" },
    });
    const page = new Page(client, { pageId: "page-1" });
    const calls: unknown[] = [];
    let invocation: Promise<unknown> | undefined;
    const subscription = await page.onToolsAdded(async (tools) => {
      calls.push(tools);
      expect(tools[0]).toBeInstanceOf(WebMCPTool);
      invocation = tools[0]!.invoke({ input: { searchQuery: "hello" } });
      await invocation;
    });
    const { subscriptionId } = client.calls[0]!.params as { subscriptionId: string };
    const params = {
      subscriptionId,
      pageId: "page-1",
      sessionId: "session-child",
      targetId: "target-child",
      event: "toolsadded" as const,
      tools: [
        {
          toolId: "search-id",
          name: "search",
          description: "Search",
          frameId: "child",
          inputSchema: { properties: { searchQuery: { type: "string" } } },
        },
      ],
    };
    client.emitNotification({
      jsonrpc: "2.0",
      method: "page.event",
      params: { ...params, subscriptionId: "unrelated" },
    });
    client.emitNotification({
      jsonrpc: "2.0",
      method: "page.event",
      params: { ...params, event: "toolsremoved", tools: [{ name: "search", frameId: "child" }] },
    });
    expect(calls).toHaveLength(0);
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });
    await invocation;
    expect(calls).toHaveLength(1);
    expect(client.calls[1]).toEqual(
      requestCall(StagehandMethods.pageWebMCPInvokeTool, {
        pageId: "page-1",
        frameId: "child",
        toolName: "search",
        toolId: "search-id",
        input: { searchQuery: "hello" },
      }),
    );
    await subscription.unsubscribe();
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });
    expect(calls).toHaveLength(1);
  });

  it("delivers removed identities without callable wrappers", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageOn, { ok: true });
    client.queueResponse(StagehandMethods.pageOff, { ok: true });
    const page = new Page(client, { pageId: "page-1" });
    const listener = vi.fn();
    const subscription = await page.onToolsRemoved(listener);
    const { subscriptionId } = client.calls[0]!.params as { subscriptionId: string };
    const params = {
      subscriptionId,
      pageId: "page-1",
      sessionId: "child",
      targetId: "child",
      event: "toolsremoved" as const,
      tools: [{ name: "search", frameId: "child", toolId: "search-id" }],
    };
    client.emitNotification({
      jsonrpc: "2.0",
      method: "page.event",
      params: {
        ...params,
        event: "toolsadded",
        tools: [{ ...params.tools[0]!, description: "Search" }],
      },
    });
    expect(listener).not.toHaveBeenCalled();
    client.emitNotification({ jsonrpc: "2.0", method: "page.event", params });
    expect(listener).toHaveBeenCalledWith(params.tools);
    expect(listener.mock.calls[0]![0][0]).not.toBeInstanceOf(WebMCPTool);
    await subscription.unsubscribe();
  });

  it.each(["onToolsAdded", "onToolsRemoved"] as const)(
    "rolls back failed %s registration",
    async (method) => {
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.pageOn, new Error("registration failed"));
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      const page = new Page(client, { pageId: "page-1" });
      await expect(page[method](() => {})).rejects.toThrow("registration failed");
      expect(client.listeners).toHaveLength(0);
    },
  );

  it.each(["on", "onConsole", "onToolsAdded", "onToolsRemoved"] as const)(
    "cleans up timed-out %s registration and retains failed cleanup for page close",
    async (method) => {
      for (const cleanupFails of [false, true]) {
        const client = new FakeProtocolClient();
        const timeout = new Error("RPC response timed out: page.on");
        client.queueResponse(StagehandMethods.pageOn, timeout);
        client.queueResponse(
          StagehandMethods.pageOff,
          cleanupFails ? new Error("cleanup failed") : { ok: true },
        );
        const page = new Page(client, { pageId: "page-1" });
        const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        try {
          const registration =
            method === "on" ? page.on("console", () => {}) : page[method](() => {});
          await expect(registration).rejects.toBe(timeout);
          expect(client.listeners).toHaveLength(0);
          expect(client.calls.map((call) => call.method)).toEqual(["page.on", "page.off"]);
          expect(client.calls[1]!.params).toEqual({
            subscriptionId: (client.calls[0]!.params as { subscriptionId: string }).subscriptionId,
          });
          if (cleanupFails) {
            expect(warning).toHaveBeenCalledWith("cleanup failed", {
              code: "STAGEHAND_PAGE_SUBSCRIPTION_CLEANUP_ERROR",
            });
            client.queueResponse(StagehandMethods.pageOff, { ok: true });
          } else {
            expect(warning).not.toHaveBeenCalled();
          }
          client.queueResponse(StagehandMethods.pageClose, { closed: true });
          await page.close();
          expect(client.calls.filter((call) => call.method === "page.off")).toHaveLength(
            cleanupFails ? 2 : 1,
          );
        } finally {
          warning.mockRestore();
        }
      }
    },
  );

  it.each(["on", "onConsole"] as const)(
    "retries the remote unsubscribe after a transient failure (%s)",
    async (method) => {
      const subscribe = (page: Page, listener: Parameters<Page["onConsole"]>[0]) =>
        method === "on" ? page.on("console", listener) : page.onConsole(listener);
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.pageOn, { ok: true });
      client.queueResponse(StagehandMethods.pageOff, new Error("temporary failure"));
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      const page = new Page(client, { pageId: "page-1" });
      const subscription = await subscribe(page, () => {});

      await expect(subscription.unsubscribe()).rejects.toThrow("temporary failure");
      await expect(subscription.unsubscribe()).resolves.toBeUndefined();

      expect(client.calls.map((call) => call.method)).toStrictEqual([
        "page.on",
        "page.off",
        "page.off",
      ]);
    },
  );

  it.each(["on", "onConsole"] as const)(
    "delivers page events in notification order across page-owned CDP sessions (%s)",
    async (method) => {
      const subscribe = (page: Page, listener: Parameters<Page["onConsole"]>[0]) =>
        method === "on" ? page.on("console", listener) : page.onConsole(listener);
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.pageOn, { ok: true });
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      const page = new Page(client, { pageId: "page-1" });
      const sessions: string[] = [];
      const subscription = await subscribe(page, (event) => {
        sessions.push(event.sessionId);
      });
      const subscriptionId = (client.calls[0]!.params as { subscriptionId: string }).subscriptionId;

      for (const [sessionId, targetId] of [
        ["main-session", "main-target"],
        ["oopif-session", "oopif-target"],
      ] as const) {
        client.emitNotification({
          jsonrpc: "2.0",
          method: "page.cdp_event",
          params: {
            subscriptionId,
            event: {
              pageId: "page-1",
              method: "Runtime.consoleAPICalled",
              params: { type: "log", executionContextId: 1 },
              sessionId,
              targetId,
            },
          },
        });
      }

      expect(sessions).toStrictEqual(["main-session", "oopif-session"]);
      await subscription.unsubscribe();
    },
  );

  it.each(["on", "onConsole"] as const)(
    "unsubscribes page event listeners before closing the page (%s)",
    async (method) => {
      const subscribe = (page: Page, listener: Parameters<Page["onConsole"]>[0]) =>
        method === "on" ? page.on("console", listener) : page.onConsole(listener);
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.pageOn, { ok: true });
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      client.queueResponse(StagehandMethods.pageClose, { closed: true });
      const page = new Page(client, { pageId: "page-1" });
      await subscribe(page, () => {});

      await page.close();

      expect(client.calls.map((call) => call.method)).toStrictEqual([
        "page.on",
        "page.off",
        "page.close",
      ]);
      expect(client.listeners).toHaveLength(0);
    },
  );

  it.each(["page", "context"] as const)(
    "reads %s init-script paths through the SDK adapter",
    async (target) => {
      const directory = await mkdtemp(path.join(tmpdir(), "stagehand-platform-script-"));
      const filePath = path.join(directory, "init.js");
      try {
        await writeFile(filePath, "globalThis.ready = true");
        const client = new FakeProtocolClient();
        const context = new BrowserContext(client);
        client.queueResponse(StagehandMethods.contextNewPage, {
          pageId: "page-1",
          url: "about:blank",
        });
        const page = await context.newPage();
        client.queueResponse(
          target === "page"
            ? StagehandMethods.pageAddInitScript
            : StagehandMethods.contextAddInitScript,
          { ok: true },
        );
        await (target === "page" ? page : context).addInitScript({ path: filePath });
        expect(client.calls.at(-1)?.params).toMatchObject({
          source: `globalThis.ready = true\n//# sourceURL=${filePath}`,
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["on", false],
    ["on", true],
    ["onConsole", false],
    ["onConsole", true],
  ] as const)(
    "reports %s browser listener failures (async: %s) through console warnings",
    async (method, asyncListener) => {
      const client = new FakeProtocolClient(browserPlatform);
      client.queueResponse(StagehandMethods.pageOn, { ok: true });
      client.queueResponse(StagehandMethods.pageOff, { ok: true });
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const page = new Page(client, { pageId: "page-1" });
        const listener = () => {
          if (asyncListener) return Promise.reject(new Error("listener failed"));
          throw new Error("listener failed");
        };
        const subscription = await (method === "on"
          ? page.on("console", listener)
          : page.onConsole(listener));
        const subscriptionId = (client.calls[0]!.params as { subscriptionId: string })
          .subscriptionId;
        client.emitNotification({
          jsonrpc: "2.0",
          method: "page.cdp_event",
          params: {
            subscriptionId,
            event: {
              pageId: "page-1",
              method: "Runtime.consoleAPICalled",
              params: { type: "log", executionContextId: 1 },
              sessionId: "session-1",
              targetId: "target-1",
            },
          },
        });
        await Promise.resolve();
        expect(warning).toHaveBeenCalledWith(
          "[STAGEHAND_PAGE_EVENT_LISTENER_ERROR] listener failed",
        );
        await subscription.unsubscribe();
      } finally {
        warning.mockRestore();
      }
    },
  );

  it("reports page event listener failures with a stable warning code", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageOn, { ok: true });
    client.queueResponse(StagehandMethods.pageOff, { ok: true });
    const page = new Page(client, { pageId: "page-1" });
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const subscription = await page.on("console", () => {
      throw new Error("listener failed");
    });
    const subscriptionId = (client.calls[0]!.params as { subscriptionId: string }).subscriptionId;

    client.emitNotification({
      jsonrpc: "2.0",
      method: "page.cdp_event",
      params: {
        subscriptionId,
        event: {
          pageId: "page-1",
          method: "Runtime.consoleAPICalled",
          params: { type: "log", executionContextId: 1 },
          sessionId: "session-1",
          targetId: "target-1",
        },
      },
    });

    expect(warning).toHaveBeenCalledWith("listener failed", {
      code: "STAGEHAND_PAGE_EVENT_LISTENER_ERROR",
    });
    await subscription.unsubscribe();
    warning.mockRestore();
  });

  it("routes page navigation methods and updates the page ref", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageReload, {
      page: { pageId: "page-1", url: "https://example.com/reloaded" },
      response: null,
    });
    client.queueResponse(StagehandMethods.pageGoBack, {
      page: { pageId: "page-1", url: "https://example.com/back" },
      response: null,
    });
    client.queueResponse(StagehandMethods.pageGoForward, {
      page: { pageId: "page-1", url: "https://example.com/forward" },
      response: null,
    });
    const page = new Page(client, { pageId: "page-1", url: "https://example.com/current" });

    await expect(
      page.reload({ waitUntil: "load", timeout: 5_000, ignoreCache: true }),
    ).resolves.toBeNull();
    expect(page.ref.url).toBe("https://example.com/reloaded");

    await expect(page.goBack({ waitUntil: "domcontentloaded" })).resolves.toBeNull();
    expect(page.ref.url).toBe("https://example.com/back");

    await expect(page.goForward()).resolves.toBeNull();
    expect(page.ref.url).toBe("https://example.com/forward");

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageReload, {
        pageId: "page-1",
        options: { waitUntil: "load", timeout: 5_000, ignoreCache: true },
      }),
      requestCall(StagehandMethods.pageGoBack, {
        pageId: "page-1",
        options: { waitUntil: "domcontentloaded" },
      }),
      requestCall(StagehandMethods.pageGoForward, { pageId: "page-1" }),
    ]);
  });

  it("routes page coordinate interactions", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageClick, { ok: true });
    client.queueResponse(StagehandMethods.pageHover, { ok: true });
    client.queueResponse(StagehandMethods.pageScroll, { ok: true });
    client.queueResponse(StagehandMethods.pageDragAndDrop, { ok: true });
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.click(10, 20, { button: "right", clickCount: 2 })).resolves.toBeUndefined();
    await expect(page.hover(30, 40)).resolves.toBeUndefined();
    await expect(page.scroll(50, 60, -25, 400)).resolves.toBeUndefined();
    await expect(
      page.dragAndDrop(1, 2, 3, 4, {
        button: "left",
        steps: 5,
        delay: 10,
        route: [
          { x: 1, y: 2 },
          { x: 2, y: 5 },
          { x: 3, y: 4 },
        ],
      }),
    ).resolves.toBeUndefined();

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageClick, {
        pageId: "page-1",
        x: 10,
        y: 20,
        options: { button: "right", clickCount: 2 },
      }),
      requestCall(StagehandMethods.pageHover, {
        pageId: "page-1",
        x: 30,
        y: 40,
      }),
      requestCall(StagehandMethods.pageScroll, {
        pageId: "page-1",
        x: 50,
        y: 60,
        deltaX: -25,
        deltaY: 400,
      }),
      requestCall(StagehandMethods.pageDragAndDrop, {
        pageId: "page-1",
        fromX: 1,
        fromY: 2,
        toX: 3,
        toY: 4,
        options: {
          button: "left",
          steps: 5,
          delay: 10,
          route: [
            { x: 1, y: 2 },
            { x: 2, y: 5 },
            { x: 3, y: 4 },
          ],
        },
      }),
    ]);
  });

  it("routes page keyboard interactions", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageType, { ok: true });
    client.queueResponse(StagehandMethods.pageKeyPress, { ok: true });
    const page = new Page(client, { pageId: "page-1" });

    await page.type("hello", { delay: 25, withMistakes: true });
    await page.keyPress("Control+A", { delay: 10 });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageType, {
        pageId: "page-1",
        text: "hello",
        options: { delay: 25, withMistakes: true },
      }),
      requestCall(StagehandMethods.pageKeyPress, {
        pageId: "page-1",
        key: "Control+A",
        options: { delay: 10 },
      }),
    ]);
  });

  it("normalizes page evaluation functions and preserves result keys", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageEvaluate, {
      value: { camelCase: "kept", nestedValue: { staysCamelCase: true } },
    });
    const page = new Page(client, { pageId: "page-1" });
    const expression = (arg: { camelCase: string }) => ({ camelCase: arg.camelCase });

    await expect(page.evaluate(expression, { camelCase: "kept" })).resolves.toStrictEqual({
      camelCase: "kept",
      nestedValue: { staysCamelCase: true },
    });
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageEvaluate, {
        pageId: "page-1",
        expression: `(${expression.toString()})({"camelCase":"kept"})`,
      }),
    ]);
  });

  it("normalizes page init script content and functions", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageAddInitScript, { ok: true });
    client.queueResponse(StagehandMethods.pageAddInitScript, { ok: true });
    const page = new Page(client, { pageId: "page-1" });
    const script = (arg: { ready: boolean }) => {
      globalThis.document.title = String(arg.ready);
    };

    await page.addInitScript({ content: "globalThis.fromContent = true" });
    await page.addInitScript(script, { ready: true });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageAddInitScript, {
        pageId: "page-1",
        source: "globalThis.fromContent = true",
      }),
      requestCall(StagehandMethods.pageAddInitScript, {
        pageId: "page-1",
        source: `(${script.toString()})({"ready":true})`,
      }),
    ]);
  });

  it("routes page headers and viewport configuration", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageSetExtraHTTPHeaders, { ok: true });
    client.queueResponse(StagehandMethods.pageSetViewportSize, { ok: true });
    const page = new Page(client, { pageId: "page-1" });

    await page.setExtraHTTPHeaders({ "X-Request-ID": "request-1", doNotRenameMe: "value" });
    await page.setViewportSize(1280, 720, { deviceScaleFactor: 2 });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageSetExtraHTTPHeaders, {
        pageId: "page-1",
        headers: { "X-Request-ID": "request-1", doNotRenameMe: "value" },
      }),
      requestCall(StagehandMethods.pageSetViewportSize, {
        pageId: "page-1",
        width: 1280,
        height: 720,
        options: { deviceScaleFactor: 2 },
      }),
    ]);
  });

  it("routes page wait methods and unwraps selector results", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageWaitForLoadState, { ok: true });
    client.queueResponse(StagehandMethods.pageWaitForTimeout, { ok: true });
    client.queueResponse(StagehandMethods.pageWaitForSelector, { matched: false });
    const page = new Page(client, { pageId: "page-1" });

    await page.waitForLoadState("networkidle", 0);
    await page.waitForTimeout(250);
    await expect(
      page.waitForSelector("button.submit", {
        state: "visible",
        timeout: 1_000,
        pierceShadow: false,
      }),
    ).resolves.toBe(false);

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageWaitForLoadState, {
        pageId: "page-1",
        state: "networkidle",
        timeout: 0,
      }),
      requestCall(StagehandMethods.pageWaitForTimeout, { pageId: "page-1", ms: 250 }),
      requestCall(StagehandMethods.pageWaitForSelector, {
        pageId: "page-1",
        selector: "button.submit",
        options: { state: "visible", timeout: 1_000, pierceShadow: false },
      }),
    ]);
  });

  it("normalizes function waits and preserves JSON result keys", async () => {
    const client = new FakeProtocolClient();
    const value = { snake_key: { camelKey: true } };
    client.queueResponse(StagehandMethods.pageWaitForFunction, { value });
    client.queueResponse(StagehandMethods.pageWaitForFunction, { value: "ready" });
    client.queueResponse(StagehandMethods.pageWaitForFunction, { value: true });
    const page = new Page(client, { pageId: "page-1" });
    const predicate = (arg: { value: number }) => arg.value;
    await expect(
      page.waitForFunction(predicate, { value: 3 }, { polling: 25, timeout: 5_000 }),
    ).resolves.toEqual(value);
    await expect(page.waitForFunction("window.ready")).resolves.toBe("ready");
    await expect(
      page.waitForFunction("(selector) => !!document.querySelector(selector)", ".foo"),
    ).resolves.toBe(true);
    expect(client.calls).toEqual([
      requestCall(StagehandMethods.pageWaitForFunction, {
        pageId: "page-1",
        expression: `() => (${predicate.toString()})(JSON.parse("{\\"value\\":3}"))`,
        options: { polling: 25, timeout: 5_000 },
      }),
      requestCall(StagehandMethods.pageWaitForFunction, {
        pageId: "page-1",
        expression: "window.ready",
      }),
      requestCall(StagehandMethods.pageWaitForFunction, {
        pageId: "page-1",
        expression:
          '((value) => typeof value === "function" ? () => value(JSON.parse("\\".foo\\"")) : value)' +
          "(((selector) => !!document.querySelector(selector)))",
      }),
    ]);
    await expect(page.waitForFunction((arg) => arg, 1n)).rejects.toThrow(
      "page.waitForFunction: 'arg' must be JSON-serializable",
    );
    await expect(page.waitForFunction("(arg) => arg", 1n)).rejects.toThrow(
      "page.waitForFunction: 'arg' must be JSON-serializable",
    );
    expect(client.calls).toHaveLength(3);
  });

  it("returns screenshot bytes, writes paths locally, and serializes masks", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageScreenshot, {
      data: "iVBORw0KGgo=",
    });
    const page = new Page(client, { pageId: "page-1" });
    const mask = page.locator("[data-secret]");
    const directory = await mkdtemp(path.join(tmpdir(), "stagehand-screenshot-"));
    const screenshotPath = path.join(directory, "screenshot.png");

    try {
      const bytes = await page.screenshot({
        fullPage: true,
        mask: [mask],
        path: screenshotPath,
      });

      expect(bytes).toStrictEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(await readFile(screenshotPath)).toStrictEqual(Buffer.from(bytes));
      expect(client.calls).toStrictEqual([
        requestCall(StagehandMethods.pageScreenshot, {
          pageId: "page-1",
          options: {
            fullPage: true,
            mask: [{ pageId: "page-1", selector: "[data-secret]" }],
          },
        }),
      ]);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it("returns browser-native screenshot bytes when Buffer is unavailable", async () => {
    const NodeBuffer = Buffer;
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageScreenshot, {
      data: "iVBORw0KGgo=",
    });
    const page = new Page(client, { pageId: "page-1" });
    vi.stubGlobal("Buffer", undefined);
    try {
      const bytes: Uint8Array = await page.screenshot();

      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes).not.toBeInstanceOf(NodeBuffer);
      expect([...bytes]).toStrictEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects malformed screenshot base64 consistently across runtimes", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageScreenshot, {
      data: "Zh==",
    });
    client.queueResponse(StagehandMethods.pageScreenshot, {
      data: "Zh==",
    });
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.screenshot()).rejects.toThrow("page.screenshot returned invalid base64");

    vi.stubGlobal("Buffer", undefined);
    try {
      await expect(page.screenshot()).rejects.toThrow("page.screenshot returned invalid base64");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["screenshot", "pdf"] as const)(
    "reports when %s paths are unavailable outside Node.js",
    async (method) => {
      const client = new FakeProtocolClient(browserPlatform);
      client.queueResponse(
        method === "pdf" ? StagehandMethods.pagePDF : StagehandMethods.pageScreenshot,
        {
          data: "iVBORw0KGgo=",
        },
      );
      const page = new Page(client, { pageId: "page-1" });

      await expect(page[method]({ path: `capture.${method}` })).rejects.toThrow(
        `page.${method}(): path is only supported in Node.js; omit path to receive ${method === "pdf" ? "PDF" : "screenshot"} bytes`,
      );
    },
  );

  it.each(["screenshot", "pdf"] as const)(
    "preserves the filesystem error for an explicitly empty %s path",
    async (method) => {
      const client = new FakeProtocolClient();
      client.queueResponse(
        method === "pdf" ? StagehandMethods.pagePDF : StagehandMethods.pageScreenshot,
        { data: method === "pdf" ? "JVBERi0xLjcK" : "iVBORw0KGgo=" },
      );
      const page = new Page(client, { pageId: "page-1" });

      await expect(page[method]({ path: "" })).rejects.toMatchObject({
        code: "ENOENT",
        syscall: "open",
        path: "",
      });
    },
  );

  it("returns PDF bytes, writes paths locally, and serializes print options", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pagePDF, {
      data: "JVBERi0xLjcK",
    });
    const page = new Page(client, { pageId: "page-1" });
    const directory = await mkdtemp(path.join(tmpdir(), "stagehand-pdf-"));
    const pdfPath = path.join(directory, "page.pdf");

    try {
      const bytes = await page.pdf({
        landscape: true,
        printBackground: true,
        width: 8.5,
        height: 11,
        margin: { top: 0.25, bottom: 0, left: 0.5, right: 0.75 },
        tagged: true,
        outline: true,
        path: pdfPath,
      });

      expect(new TextDecoder().decode(bytes)).toBe("%PDF-1.7\n");
      expect(await readFile(pdfPath)).toStrictEqual(Buffer.from(bytes));
      expect(client.calls).toStrictEqual([
        requestCall(StagehandMethods.pagePDF, {
          pageId: "page-1",
          options: {
            landscape: true,
            printBackground: true,
            width: 8.5,
            height: 11,
            margin: { top: 0.25, bottom: 0, left: 0.5, right: 0.75 },
            tagged: true,
            outline: true,
          },
        }),
      ]);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it("rejects malformed PDF base64", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pagePDF, { data: "Zh==" });
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.pdf()).rejects.toThrow("page.pdf returned invalid base64");
  });

  it.each([undefined, 0, 5_000])(
    "routes snapshot timeout %s and preserves opaque map keys",
    async (timeout) => {
      const client = new FakeProtocolClient();
      const snapshot = {
        formattedTree: "root",
        xpathMap: { frameOne: "/html/body" },
        urlMap: { frameOne: "https://example.test" },
      };
      client.queueResponse(StagehandMethods.pageSnapshot, snapshot);
      const page = new Page(client, { pageId: "page-1" });

      const options = timeout === undefined ? undefined : { includeIframes: true, timeout };
      await expect(page.snapshot(options)).resolves.toStrictEqual(snapshot);
      expect(client.calls).toStrictEqual([
        requestCall(StagehandMethods.pageSnapshot, {
          pageId: "page-1",
          ...(options ? { options } : {}),
        }),
      ]);
    },
  );

  it("wraps callable WebMCP tools and invocations with their owned identity", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageWebMCPTools, {
      tools: [
        {
          name: "search",
          description: "Search this site",
          inputSchema: {
            type: "object",
            properties: { searchQuery: { type: "string" } },
          },
          outputSchema: {
            type: "object",
            properties: { resultCount: { type: "number" } },
          },
          annotations: { readOnly: true },
          frameId: "frame-1",
          backendNodeId: 42,
        },
      ],
    });
    client.queueResponse(StagehandMethods.pageWebMCPInvokeTool, {
      invocationId: "invocation-1",
      toolName: "search",
      frameId: "frame-1",
      input: { searchQuery: "Stagehand" },
    });
    client.queueResponse(StagehandMethods.pageWebMCPInvokeTool, {
      invocationId: "invocation-2",
      toolName: "search",
      frameId: "frame-1",
      input: {},
    });
    client.queueResponse(
      StagehandMethods.pageWebMCPInvocationResult,
      new Error("RPC request timed out: page.webmcp_invocation_result"),
    );
    client.queueResponse(StagehandMethods.pageWebMCPInvocationResult, {
      invocationId: "invocation-1",
      status: "Completed",
      output: { resultValue: "done" },
    });
    client.queueResponse(StagehandMethods.pageWebMCPCancelInvocation, { ok: true });
    const page = new Page(client, { pageId: "page-1" });

    const [tool] = await page.tools({ timeout: 250 });
    expect(tool).toBeInstanceOf(WebMCPTool);
    expect(tool).toMatchObject({
      name: "search",
      description: "Search this site",
      inputSchema: {
        type: "object",
        properties: { searchQuery: { type: "string" } },
      },
      outputSchema: {
        type: "object",
        properties: { resultCount: { type: "number" } },
      },
      annotations: { readOnly: true },
      frameId: "frame-1",
      backendNodeId: 42,
    });

    const invocation = await tool!.invoke({ input: { searchQuery: "Stagehand" } });
    expect(invocation).toBeInstanceOf(WebMCPInvocation);
    expect(invocation).toMatchObject({
      invocationId: "invocation-1",
      toolName: "search",
      frameId: "frame-1",
      input: { searchQuery: "Stagehand" },
    });
    await tool!.invoke();

    await expect(invocation.result({ timeout: 1 })).rejects.toThrow(
      "RPC request timed out: page.webmcp_invocation_result",
    );
    const result = await invocation.result({ timeout: 5_000 });
    await expect(invocation.result({ timeout: 1 })).resolves.toBe(result);
    expect(result).toStrictEqual({
      invocationId: "invocation-1",
      status: "Completed",
      output: { resultValue: "done" },
    });
    await invocation.cancel();

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageWebMCPTools, {
        pageId: "page-1",
        includeToolIds: true,
        options: { timeout: 250 },
      }),
      requestCall(StagehandMethods.pageWebMCPInvokeTool, {
        pageId: "page-1",
        frameId: "frame-1",
        toolName: "search",
        input: { searchQuery: "Stagehand" },
      }),
      requestCall(StagehandMethods.pageWebMCPInvokeTool, {
        pageId: "page-1",
        frameId: "frame-1",
        toolName: "search",
        input: {},
      }),
      requestCall(StagehandMethods.pageWebMCPInvocationResult, {
        pageId: "page-1",
        invocationId: "invocation-1",
        options: { timeout: 1 },
      }),
      requestCall(StagehandMethods.pageWebMCPInvocationResult, {
        pageId: "page-1",
        invocationId: "invocation-1",
        options: { timeout: 5_000 },
      }),
      requestCall(StagehandMethods.pageWebMCPCancelInvocation, {
        pageId: "page-1",
        invocationId: "invocation-1",
      }),
    ]);
  });

  it("routes page.url", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageUrl, "https://example.com");
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.url()).resolves.toBe("https://example.com");
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageUrl, { pageId: "page-1" }),
    ]);
  });

  it("routes page.title", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageTitle, "Example");
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.title()).resolves.toBe("Example");
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageTitle, { pageId: "page-1" }),
    ]);
  });

  it("routes page.close", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.pageClose, { closed: true });
    const page = new Page(client, { pageId: "page-1" });

    await page.close();

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.pageClose, { pageId: "page-1" }),
    ]);
  });

  it("routes stagehand.act with an explicit page and returns the action result", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.stagehandAct, {
      data: {
        success: true,
        message: "Clicked the submit button",
        actionDescription: "Click the submit button",
        actions: [
          {
            selector: "xpath=/html/body/button",
            description: "Submit button",
            method: "click",
            arguments: [],
          },
        ],
      },
      metadata: { cache: { status: "HIT" }, usage: zeroUsage },
    });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    await expect(
      stagehand.act("Click the submit button", {
        page,
        locator: page.locator("main"),
        ignoreLocators: [page.locator("nav").nth(1)],
        timeout: 5_000,
        variables: { accountEmail: "user@example.com" },
      }),
    ).resolves.toStrictEqual({
      data: {
        success: true,
        message: "Clicked the submit button",
        actionDescription: "Click the submit button",
        actions: [
          {
            selector: "xpath=/html/body/button",
            description: "Submit button",
            method: "click",
            arguments: [],
          },
        ],
      },
      metadata: { cache: { status: "HIT" }, usage: zeroUsage },
    });
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.stagehandAct, {
        pageId: "page-1",
        instruction: "Click the submit button",
        options: {
          locator: { selector: "main" },
          ignoreLocators: [{ selector: "nav", nth: 1 }],
          timeout: 5_000,
          variables: { accountEmail: "user@example.com" },
        },
      }),
    ]);
  });

  it("passes an Action returned by observe back to act unchanged", async () => {
    const client = new FakeProtocolClient();
    const observedAction = {
      selector: "xpath=/html/body/button",
      description: "Submit button",
      method: "click",
      arguments: [],
    };
    client.queueResponse(StagehandMethods.stagehandObserve, {
      data: [observedAction],
      metadata: { usage: zeroUsage, cache: { status: "DISABLED" } },
    });
    client.queueResponse(StagehandMethods.stagehandAct, {
      data: {
        success: true,
        message: "Clicked the submit button",
        actionDescription: "Submit button",
        actions: [observedAction],
      },
      metadata: { usage: zeroUsage, cache: { status: "DISABLED" } },
    });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    const actions = await stagehand.observe("Find the submit button", { page });
    await expect(stagehand.act(actions.data[0]!, { page })).resolves.toMatchObject({
      data: {
        success: true,
        actions: [observedAction],
      },
    });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.stagehandObserve, {
        pageId: "page-1",
        instruction: "Find the submit button",
        options: {},
      }),
      requestCall(StagehandMethods.stagehandAct, {
        pageId: "page-1",
        instruction: observedAction,
        options: {},
      }),
    ]);
  });

  it("routes stagehand.observe with an explicit page and options", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.stagehandObserve, {
      data: [
        {
          selector: "xpath=/html/body/button",
          description: "Submit button",
          method: "click",
          arguments: [],
        },
      ],
      metadata: { cache: { status: "MISS" }, usage: zeroUsage },
    });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    await expect(
      stagehand.observe("Find the submit button", {
        page,
        locator: page.locator("main"),
        ignoreLocators: [page.locator("nav").nth(1)],
        variables: {
          accountEmail: {
            value: "user@example.com",
            description: "The account email",
          },
        },
      }),
    ).resolves.toStrictEqual({
      data: [
        {
          selector: "xpath=/html/body/button",
          description: "Submit button",
          method: "click",
          arguments: [],
        },
      ],
      metadata: { cache: { status: "MISS" }, usage: zeroUsage },
    });
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.stagehandObserve, {
        pageId: "page-1",
        instruction: "Find the submit button",
        options: {
          locator: { selector: "main" },
          ignoreLocators: [{ selector: "nav", nth: 1 }],
          variables: {
            accountEmail: {
              value: "user@example.com",
              description: "The account email",
            },
          },
        },
      }),
    ]);
  });

  it("uses the active page when stagehand.observe has no explicit page or instruction", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextActivePage, { pageId: "page-1" });
    client.queueResponse(StagehandMethods.stagehandObserve, {
      data: [],
      metadata: { usage: zeroUsage, cache: { status: "DISABLED" } },
    });
    const stagehand = createStagehandWithClientForTest(client);

    await expect(stagehand.observe()).resolves.toStrictEqual({
      data: [],
      metadata: { usage: zeroUsage, cache: { status: "DISABLED" } },
    });
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextActivePage, {}),
      requestCall(StagehandMethods.stagehandObserve, { pageId: "page-1" }),
    ]);
  });

  it("rejects stagehand methods when there is no active page", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextActivePage, null);
    const stagehand = createStagehandWithClientForTest(client);

    await expect(stagehand.act("Click the submit button")).rejects.toThrow(
      "Stagehand has no active page",
    );
    expect(client.calls).toStrictEqual([requestCall(StagehandMethods.contextActivePage, {})]);
  });

  it("sends the caller's Zod schema through stagehand.extract", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.stagehandExtract, {
      data: { heading: "Example Domain" },
      metadata: { cache: { status: "HIT" }, usage: zeroUsage },
    });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });
    const schema = z.object({ heading: z.string() });

    await expect(
      stagehand.extract("Extract the page heading", schema, {
        page,
        locator: page.locator("main").nth(1),
        ignoreLocators: [page.locator("nav")],
      }),
    ).resolves.toStrictEqual({
      data: { heading: "Example Domain" },
      metadata: { cache: { status: "HIT" }, usage: zeroUsage },
    });
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.stagehandExtract, {
        pageId: "page-1",
        instruction: "Extract the page heading",
        schema: z.json().parse(z.toJSONSchema(schema)),
        options: {
          locator: { selector: "main", nth: 1 },
          ignoreLocators: [{ selector: "nav" }],
        },
      }),
    ]);
  });

  it("uses the default extraction schema when stagehand.extract omits a schema", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.contextActivePage, { pageId: "page-1" });
    client.queueResponse(StagehandMethods.stagehandExtract, {
      data: { extraction: "Example Domain" },
      metadata: { cache: { status: "HIT" }, usage: zeroUsage },
    });
    const stagehand = createStagehandWithClientForTest(client);

    const result = await stagehand.extract("Extract the page text");

    expect(result.data.extraction).toBe("Example Domain");
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.contextActivePage, {}),
      requestCall(StagehandMethods.stagehandExtract, {
        pageId: "page-1",
        instruction: "Extract the page text",
      }),
    ]);
  });

  it("accepts extract options as the second argument with the default schema", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.stagehandExtract, {
      data: { extraction: "Example Domain" },
      metadata: { cache: { status: "MISS" }, usage: zeroUsage },
    });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    await expect(
      stagehand.extract("Extract the page text", { page, locator: page.locator("main") }),
    ).resolves.toStrictEqual({
      data: { extraction: "Example Domain" },
      metadata: { cache: { status: "MISS" }, usage: zeroUsage },
    });
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.stagehandExtract, {
        pageId: "page-1",
        instruction: "Extract the page text",
        options: { locator: { selector: "main" } },
      }),
    ]);
  });

  it("rejects act, observe, and extract locators from a different page", async () => {
    const client = new FakeProtocolClient();
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });
    const otherPage = new Page(client, { pageId: "page-2" });

    await expect(
      stagehand.act("Click the submit button", {
        page,
        locator: otherPage.locator("button"),
      }),
    ).rejects.toThrow("act(): locator must belong to the target page");

    await expect(
      stagehand.act("Click the submit button", {
        page,
        ignoreLocators: [otherPage.locator("nav")],
      }),
    ).rejects.toThrow("act(): locator must belong to the target page");

    client.queueResponse(StagehandMethods.contextActivePage, { pageId: "page-1" });
    await expect(
      stagehand.act("Click the submit button", {
        locator: otherPage.locator("button"),
      }),
    ).rejects.toThrow("act(): locator must belong to the target page");

    await expect(
      stagehand.observe("Find the submit button", {
        page,
        locator: otherPage.locator("button"),
      }),
    ).rejects.toThrow("observe(): locator must belong to the target page");

    await expect(
      stagehand.extract("Extract the page text", {
        page,
        ignoreLocators: [otherPage.locator("nav")],
      }),
    ).rejects.toThrow("extract(): locator must belong to the target page");
  });

  it("requires a runtime schema when selecting a custom extract type", () => {
    const stagehand = createStagehandWithClientForTest(new FakeProtocolClient());
    const customSchema = z.object({ heading: z.string() });
    const typecheck = (): void => {
      // @ts-expect-error A custom schema generic requires the matching runtime schema.
      void stagehand.extract<typeof customSchema>("Extract the heading", undefined);
    };

    expect(typecheck).toBeTypeOf("function");
  });

  it("validates stagehand.extract data with the caller's original Zod schema", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.stagehandExtract, {
      data: { heading: 42 },
      metadata: { usage: zeroUsage, cache: { status: "DISABLED" } },
    });
    const stagehand = createStagehandWithClientForTest(client);
    const page = new Page(client, { pageId: "page-1" });

    await expect(
      stagehand.extract("Extract the page heading", z.object({ heading: z.string() }), { page }),
    ).rejects.toThrow();
  });

  it("does not expose AI methods on Page", () => {
    const client = new FakeProtocolClient();
    const page = new Page(client, { pageId: "page-1" });

    expect(page).not.toHaveProperty("act");
    expect(page).not.toHaveProperty("observe");
    expect(page).not.toHaveProperty("extract");
  });

  it.each([undefined, {}, { timeout: 0 }, { timeout: 75 }])(
    "forwards timeout options %j for every terminal locator method",
    async (options) => {
      const client = new FakeProtocolClient();
      const send = vi.spyOn(client, "send").mockResolvedValue(undefined);
      const locator = new Page(client, { pageId: "page-1" }).locator("button").nth(2);
      await locator.click(options);
      await locator.hover(options);
      await locator.fill("hello", options);
      await locator.count(options);
      await locator.isChecked(options);
      await locator.inputValue(options);
      await locator.isVisible(options);
      await locator.innerText(options);
      await locator.innerHtml(options);
      await locator.textContent(options);
      await locator.scrollTo(50, options);
      await locator.centroid(options);
      await locator.highlight(options);
      await locator.sendClickEvent(options);
      await locator.type("hello", options);
      await locator.selectOption("a", options);
      await locator.setInputFiles([], options);

      const registered = Object.values(StagehandMethods).filter(({ name }) =>
        name.startsWith("locator."),
      );
      expect(send.mock.calls.map(([method]) => method.name).sort()).toEqual(
        registered.map(({ name }) => name).sort(),
      );
      for (const [method, params] of send.mock.calls) {
        expect(method.params.parse(params)).toMatchObject({
          pageId: "page-1",
          selector: "button",
          nth: 2,
        });
        if (options === undefined) expect(params).not.toHaveProperty("options");
        else expect(params).toHaveProperty("options", options);
      }
    },
  );

  it("creates descriptor-backed locators without sending protocol calls", () => {
    const client = new FakeProtocolClient();
    const page = new Page(client, { pageId: "page-1" });

    const locator = page.locator("button[type=submit]");

    expect(locator).toBeInstanceOf(Locator);
    expect(client.calls).toStrictEqual([]);
  });

  it("routes locator.click with the page descriptor", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorClick, { clicked: true });
    const page = new Page(client, { pageId: "page-1" });

    await page.locator("button").click({
      button: "left",
      clickCount: 2,
    });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorClick, {
        pageId: "page-1",
        selector: "button",
        options: {
          button: "left",
          clickCount: 2,
        },
      }),
    ]);
  });

  it("routes locator.fill with the page descriptor", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorFill, { filled: true });
    const page = new Page(client, { pageId: "page-1" });

    await page.locator("#email").fill("user@example.com");

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorFill, {
        pageId: "page-1",
        selector: "#email",
        value: "user@example.com",
      }),
    ]);
  });

  it("routes locator.isVisible", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorIsVisible, true);
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.locator("#message").isVisible()).resolves.toBe(true);
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorIsVisible, {
        pageId: "page-1",
        selector: "#message",
      }),
    ]);
  });

  it("routes locator.textContent", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorTextContent, "hello");
    const page = new Page(client, { pageId: "page-1" });

    await expect(page.locator("#message").textContent()).resolves.toBe("hello");
    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorTextContent, {
        pageId: "page-1",
        selector: "#message",
      }),
    ]);
  });

  it("routes read locator methods", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorCount, 2);
    client.queueResponse(StagehandMethods.locatorIsChecked, true);
    client.queueResponse(StagehandMethods.locatorInputValue, "user@example.com");
    client.queueResponse(StagehandMethods.locatorInnerText, "visible text");
    client.queueResponse(StagehandMethods.locatorInnerHtml, "<span>visible text</span>");
    client.queueResponse(StagehandMethods.locatorCentroid, { x: 12, y: 34 });
    const page = new Page(client, { pageId: "page-1" });
    const locator = page.locator("#field");

    await expect(locator.count()).resolves.toBe(2);
    await expect(locator.isChecked()).resolves.toBe(true);
    await expect(locator.inputValue()).resolves.toBe("user@example.com");
    await expect(locator.innerText()).resolves.toBe("visible text");
    await expect(locator.innerHtml()).resolves.toBe("<span>visible text</span>");
    await expect(locator.centroid()).resolves.toStrictEqual({ x: 12, y: 34 });

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorCount, { pageId: "page-1", selector: "#field" }),
      requestCall(StagehandMethods.locatorIsChecked, { pageId: "page-1", selector: "#field" }),
      requestCall(StagehandMethods.locatorInputValue, { pageId: "page-1", selector: "#field" }),
      requestCall(StagehandMethods.locatorInnerText, { pageId: "page-1", selector: "#field" }),
      requestCall(StagehandMethods.locatorInnerHtml, { pageId: "page-1", selector: "#field" }),
      requestCall(StagehandMethods.locatorCentroid, { pageId: "page-1", selector: "#field" }),
    ]);
  });

  it("routes write locator methods with their options", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorHover, { hovered: true });
    client.queueResponse(StagehandMethods.locatorScrollTo, { scrolled: true });
    client.queueResponse(StagehandMethods.locatorHighlight, { highlighted: true });
    client.queueResponse(StagehandMethods.locatorSendClickEvent, { clicked: true });
    client.queueResponse(StagehandMethods.locatorType, { typed: true });
    client.queueResponse(StagehandMethods.locatorSelectOption, ["pro"]);
    const page = new Page(client, { pageId: "page-1" });
    const locator = page.locator("#field");

    await locator.hover();
    await locator.scrollTo(50);
    await locator.highlight({ durationMs: 0, borderColor: { r: 1, g: 2, b: 3 } });
    await locator.sendClickEvent({ detail: 2 });
    await locator.type("hello", { delay: 1 });
    await expect(locator.selectOption(["starter", "pro"])).resolves.toStrictEqual(["pro"]);

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorHover, { pageId: "page-1", selector: "#field" }),
      requestCall(StagehandMethods.locatorScrollTo, {
        pageId: "page-1",
        selector: "#field",
        percent: 50,
      }),
      requestCall(StagehandMethods.locatorHighlight, {
        pageId: "page-1",
        selector: "#field",
        options: { durationMs: 0, borderColor: { r: 1, g: 2, b: 3 } },
      }),
      requestCall(StagehandMethods.locatorSendClickEvent, {
        pageId: "page-1",
        selector: "#field",
        options: { detail: 2 },
      }),
      requestCall(StagehandMethods.locatorType, {
        pageId: "page-1",
        selector: "#field",
        text: "hello",
        options: { delay: 1 },
      }),
      requestCall(StagehandMethods.locatorSelectOption, {
        pageId: "page-1",
        selector: "#field",
        values: ["starter", "pro"],
      }),
    ]);
  });

  it("normalizes files and payloads and routes locator.setInputFiles", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "stagehand-upload-test-"));
    const filePath = path.join(directory, "hello.txt");
    const historicalPath = path.join(directory, "historical.txt");
    await writeFile(filePath, "hello");
    await writeFile(historicalPath, "old");
    await utimes(historicalPath, new Date(0), new Date(-1_000));
    // libuv cannot represent pre-epoch mtimes on Windows: utimes wraps them into a
    // positive value, so only POSIX reports the negative mtime back. Derive the
    // expected lastModified from what the filesystem actually reports.
    const historicalMtimeMs = (await stat(historicalPath)).mtimeMs;
    const historicalLastModified =
      historicalMtimeMs < 0 ? {} : { lastModified: Math.trunc(historicalMtimeMs) };
    try {
      const client = new FakeProtocolClient();
      client.queueResponse(StagehandMethods.locatorSetInputFiles, { set: true });
      client.queueResponse(StagehandMethods.locatorSetInputFiles, { set: true });
      client.queueResponse(StagehandMethods.locatorSetInputFiles, { set: true });
      client.queueResponse(StagehandMethods.locatorSetInputFiles, { set: true });
      const page = new Page(client, { pageId: "page-1" });
      const locator = page.locator("#upload");

      await locator.setInputFiles(filePath);
      await locator.setInputFiles([
        {
          name: "bytes.bin",
          mimeType: "application/octet-stream",
          buffer: new Uint8Array([0, 127, 255]),
          lastModified: 42,
        },
        { name: "message.txt", buffer: "hello" },
      ]);
      await locator.setInputFiles([]);
      await locator.setInputFiles(historicalPath);

      expect(client.calls[0]).toMatchObject({
        method: "locator.set_input_files",
        params: {
          pageId: "page-1",
          selector: "#upload",
          files: [{ name: "hello.txt", data: "aGVsbG8=" }],
        },
      });
      expect(client.calls[1]).toStrictEqual(
        requestCall(StagehandMethods.locatorSetInputFiles, {
          pageId: "page-1",
          selector: "#upload",
          files: [
            {
              name: "bytes.bin",
              mimeType: "application/octet-stream",
              data: "AH//",
              lastModified: 42,
            },
            { name: "message.txt", data: "aGVsbG8=" },
          ],
        }),
      );
      expect(client.calls[2]).toStrictEqual(
        requestCall(StagehandMethods.locatorSetInputFiles, {
          pageId: "page-1",
          selector: "#upload",
          files: [],
        }),
      );
      expect(client.calls[3]).toStrictEqual(
        requestCall(StagehandMethods.locatorSetInputFiles, {
          pageId: "page-1",
          selector: "#upload",
          files: [{ name: "historical.txt", data: "b2xk", ...historicalLastModified }],
        }),
      );

      const missingPath = path.join(directory, "private", "missing.txt");
      const missingError = await locator
        .setInputFiles(missingPath)
        .catch((error: unknown) => error);
      expect(missingError).toBeInstanceOf(TypeError);
      expect((missingError as Error).message).toBe("setInputFiles(): could not read file");
      expect((missingError as Error).message).not.toContain(directory);
      await expect(
        locator.setInputFiles({ name: "historical.txt", buffer: "old", lastModified: -1 }),
      ).rejects.toThrow("lastModified must be a non-negative integer");

      const oversizedPath = path.join(directory, "oversized.bin");
      await writeFile(oversizedPath, "");
      await truncate(oversizedPath, 50 * 1024 * 1024 + 1);
      await expect(locator.setInputFiles(oversizedPath)).rejects.toThrow(
        "file is larger than the 50 MiB upload limit",
      );

      const oversizedMemoryPayload = new Uint8Array(50 * 1024 * 1024 + 1);
      const bufferFrom = vi.spyOn(Buffer, "from");
      try {
        await expect(
          locator.setInputFiles({ name: "oversized.bin", buffer: oversizedMemoryPayload }),
        ).rejects.toThrow("file is larger than the 50 MiB upload limit");
        expect(bufferFrom).not.toHaveBeenCalled();
      } finally {
        bufferFrom.mockRestore();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports when file paths are unavailable outside Node.js", async () => {
    const client = new FakeProtocolClient(browserPlatform);
    const locator = new Page(client, { pageId: "page-1" }).locator("#upload");

    await expect(locator.setInputFiles("example.txt")).rejects.toThrow(
      "setInputFiles(): file paths are only supported in Node.js; use a file payload instead",
    );
    expect(client.calls).toHaveLength(0);
  });

  it("encodes string file payloads only once", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorSetInputFiles, { set: true });
    const locator = new Page(client, { pageId: "page-1" }).locator("#upload");
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      await locator.setInputFiles({ name: "message.txt", buffer: "hello" });

      expect(encode).toHaveBeenCalledTimes(1);
      expect(client.calls[0]).toStrictEqual(
        requestCall(StagehandMethods.locatorSetInputFiles, {
          pageId: "page-1",
          selector: "#upload",
          files: [{ name: "message.txt", data: "aGVsbG8=" }],
        }),
      );
    } finally {
      encode.mockRestore();
    }
  });

  it("rejects oversized string file payloads before encoding in Node.js", async () => {
    const client = new FakeProtocolClient();
    const locator = new Page(client, { pageId: "page-1" }).locator("#upload");
    const byteLength = vi.spyOn(Buffer, "byteLength").mockReturnValue(50 * 1024 * 1024 + 1);
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      await expect(
        locator.setInputFiles({ name: "oversized.txt", buffer: "oversized" }),
      ).rejects.toThrow("file is larger than the 50 MiB upload limit");
      expect(encode).not.toHaveBeenCalled();
      expect(client.calls).toHaveLength(0);
    } finally {
      byteLength.mockRestore();
      encode.mockRestore();
    }
  });

  it("rejects oversized string file payloads before encoding in a worker", async () => {
    const client = new FakeProtocolClient(browserPlatform);
    const locator = new Page(client, { pageId: "page-1" }).locator("#upload");
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    vi.stubGlobal("Buffer", undefined);
    try {
      await expect(
        locator.setInputFiles({
          name: "oversized.txt",
          buffer: "a".repeat(50 * 1024 * 1024 + 1),
        }),
      ).rejects.toThrow("file is larger than the 50 MiB upload limit");
      expect(encode).not.toHaveBeenCalled();
      expect(client.calls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      encode.mockRestore();
    }
  });

  it("creates descriptor-backed nth locators without sending protocol calls", async () => {
    const client = new FakeProtocolClient();
    client.queueResponse(StagehandMethods.locatorClick, { clicked: true });
    const page = new Page(client, { pageId: "page-1" });

    const locator = page.locator("button").first().nth(2);

    expect(locator).toBeInstanceOf(Locator);
    expect(client.calls).toStrictEqual([]);

    await locator.click();

    expect(client.calls).toStrictEqual([
      requestCall(StagehandMethods.locatorClick, {
        pageId: "page-1",
        selector: "button",
        nth: 2,
      }),
    ]);
  });

  it("rejects invalid nth indexes before sending protocol calls", () => {
    const client = new FakeProtocolClient();
    const page = new Page(client, { pageId: "page-1" });

    expect(() => page.locator("button").nth(-1)).toThrow("Too small: expected number to be >=0");
    expect(client.calls).toStrictEqual([]);
  });
});
