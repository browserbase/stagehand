import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAGEHAND_PROTOCOL_VERSION } from "@browserbasehq/stagehand-protocol/schemas";
import type { StagehandRpcRequest } from "@browserbasehq/stagehand-protocol/types";
import { CLIENT_TARGET_URL } from "../clientLifecycle.ts";
import { RPCRouter } from "../rpcRouter.ts";
import { createStagehandRuntime } from "../runtime.ts";
import {
  startStagehandServiceWorker,
  type StagehandServiceWorkerScope,
} from "../service-worker.ts";
import type { CdpWebSocketCloseEvent, CdpWebSocketTransport } from "../understudy/cdp.ts";
import type { ChromeTabTargetController } from "../understudy/chromeTabs.ts";
import { BrowserContext } from "../understudy/context.ts";

const BUSY_TAB = { targetId: "busy-tab", type: "page", url: "https://busy.example/" };
const LIVE_TAB = { targetId: "live-tab", type: "page", url: "https://live.example/" };
const CLIENT_TARGET = { targetId: "client-target", type: "other", url: CLIENT_TARGET_URL };
const TAB_SESSIONS = new Map([
  ["busy-session", BUSY_TAB],
  ["live-session", LIVE_TAB],
]);
const INIT_PARAMS = {
  protocolVersion: STAGEHAND_PROTOCOL_VERSION,
  clientInfo: { name: "stagehand-sdk-test", version: "1.0.0" },
  logLevel: "info" as const,
  browserCdpUrl: "ws://browser.test",
};

type CdpRequest = { id: number; method: string; sessionId?: string; params?: { source?: string } };

/** A browser with one tab stuck in a script loop: its renderer never answers CDP. */
class BrowserWithBusyTab implements CdpWebSocketTransport {
  constructor(readonly tabs = TAB_SESSIONS) {}

  connected = true;
  busy = true;
  readonly requests: CdpRequest[] = [];
  private handler: (data: string) => void = () => {};
  private closeHandler: (event: CdpWebSocketCloseEvent) => void = () => {};
  private readonly unanswered: CdpRequest[] = [];

  send(payload: string): void {
    const request = JSON.parse(payload) as CdpRequest;
    this.requests.push(request);
    if (this.busy && request.sessionId === "busy-session") {
      this.unanswered.push(request);
      return;
    }
    queueMicrotask(() => this.respond(request));
  }

  recover(): void {
    this.busy = false;
    for (const request of this.unanswered.splice(0)) this.respond(request);
  }

  closeTab(targetId: string): void {
    this.emit({ method: "Target.targetDestroyed", params: { targetId } });
  }

  drop(): void {
    this.connected = false;
    this.closeHandler({ code: 1006, reason: "dropped" });
  }

  sent(method: string, sessionId?: string): CdpRequest[] {
    return this.requests.filter(
      (request) => request.method === method && request.sessionId === sessionId,
    );
  }

  async close(): Promise<void> {
    this.connected = false;
  }

  onMessage(handler: (data: string) => void): void {
    this.handler = handler;
  }

  onClose(handler: (event: CdpWebSocketCloseEvent) => void): void {
    this.closeHandler = handler;
  }

  onError(): void {}

  private emit(message: object): void {
    this.handler(JSON.stringify(message));
  }

  private respond({ id, method, sessionId }: CdpRequest): void {
    const reply = (result: object = {}) =>
      this.emit({ id, result, ...(sessionId && { sessionId }) });
    if (method === "Target.getTargets") {
      return reply({
        targetInfos: [...this.tabs.values(), CLIENT_TARGET].map((target) => ({
          ...target,
          attached: true,
        })),
      });
    }
    const tab = sessionId ? this.tabs.get(sessionId) : undefined;
    if (method === "Page.getFrameTree" && tab) {
      return reply({
        frameTree: {
          frame: {
            id: `${tab.targetId}-frame`,
            loaderId: `${tab.targetId}-loader`,
            url: tab.url,
            domainAndRegistry: "",
            securityOrigin: new URL(tab.url).origin,
            mimeType: "text/html",
            secureContextType: "Secure",
            crossOriginIsolatedContextType: "NotIsolated",
            gatedAPIFeatures: [],
          },
        },
      });
    }
    reply();
    if (method !== "Target.setAutoAttach" || sessionId) return;
    for (const [session, targetInfo] of this.tabs) {
      this.emit({
        method: "Target.attachedToTarget",
        params: {
          sessionId: session,
          targetInfo: { ...targetInfo, attached: true },
          waitingForDebugger: false,
        },
      });
    }
  }
}

function startExtension(browser: BrowserWithBusyTab, activeTab?: string) {
  const chromeTabs: ChromeTabTargetController = {
    activeTargetId: async () => activeTab,
    targetIdForTabId: async () => undefined,
    tabIdForTargetId: async () => undefined,
    activateTarget: async () => {},
  };
  const runtime = createStagehandRuntime({
    browserSessionFactory: (cdpUrl, logger, bootstrapLogger) =>
      BrowserContext.create(cdpUrl, {
        websocketFactory: async () => browser,
        logger,
        bootstrapLogger,
        blankPageUrl: "about:blank",
        fallbackLocatorScriptSource: "",
        chromeTabs,
      }),
  });
  const scope: StagehandServiceWorkerScope = {};
  startStagehandServiceWorker(scope, runtime);
  const router = new RPCRouter(runtime);
  const attach = () =>
    scope.__stagehandClientLifecycle!({
      action: "attach",
      targetId: CLIENT_TARGET.targetId,
      cdpUrl: INIT_PARAMS.browserCdpUrl,
      closeBrowserOnDisconnect: false,
    });
  const pageUrl = (pageId: string) =>
    router.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "page.url",
      params: { page_id: pageId },
    } as StagehandRpcRequest);
  const tabs = () => runtime.browserSession?.pages().map((page) => page.targetId());
  return { runtime, attach, pageUrl, tabs };
}

describe("client attach with a busy tab", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function outcomeAfter(promise: Promise<unknown>, ms: number) {
    const outcome = promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return await Promise.race([outcome, Promise.resolve("pending")]);
  }

  async function attachAndInitialize(browser: BrowserWithBusyTab, activeTab?: string) {
    const extension = startExtension(browser, activeTab);
    expect(await outcomeAfter(extension.attach(), 0)).toEqual({ value: undefined });
    const init = await outcomeAfter(extension.runtime.initialize(INIT_PARAMS), 0);
    return { extension, init };
  }

  it("attaches and initializes without waiting for a tab that never answers CDP", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension, init } = await attachAndInitialize(browser);

    expect(init).toEqual({
      value: {
        initialized: true,
        pages: [
          { pageId: LIVE_TAB.targetId, url: LIVE_TAB.url },
          { pageId: BUSY_TAB.targetId, url: BUSY_TAB.url },
        ],
      },
    });
    expect(await outcomeAfter(extension.pageUrl(LIVE_TAB.targetId), 0)).toEqual({
      value: LIVE_TAB.url,
    });
    expect(extension.tabs()).toEqual([LIVE_TAB.targetId]);
    expect(browser.sent("Target.createTarget")).toEqual([]);
  });

  it("lists the only tab without opening a blank one while that tab never answers CDP", async () => {
    const browser = new BrowserWithBusyTab(new Map([["busy-session", BUSY_TAB]]));
    const { extension, init } = await attachAndInitialize(browser);

    expect(init).toEqual({
      value: { initialized: true, pages: [{ pageId: BUSY_TAB.targetId, url: BUSY_TAB.url }] },
    });
    expect(extension.tabs()).toEqual([]);
    expect(browser.sent("Target.createTarget")).toEqual([]);
  });

  it("registers the busy tab once it answers CDP", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser);

    browser.recover();

    await vi.waitFor(() => expect(extension.tabs()).toContain(BUSY_TAB.targetId));
    expect(await outcomeAfter(extension.pageUrl(BUSY_TAB.targetId), 0)).toEqual({
      value: BUSY_TAB.url,
    });
    expect(await extension.runtime.contextPages()).toHaveLength(2);
  });

  it("holds a call aimed at the busy tab until the tab answers, with no deadline of its own", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser);

    const url = extension.pageUrl(BUSY_TAB.targetId);
    expect(await outcomeAfter(url, 60_000)).toBe("pending");

    browser.recover();

    await expect(url).resolves.toBe(BUSY_TAB.url);
  });

  it("fails a call waiting on the busy tab with page-not-found when the tab closes", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser);

    const url = extension.pageUrl(BUSY_TAB.targetId);
    expect(await outcomeAfter(url, 1_000)).toBe("pending");
    browser.closeTab(BUSY_TAB.targetId);

    await expect(url).rejects.toThrow(`Stagehand page "${BUSY_TAB.targetId}" was not found`);
  });

  it("ends a call waiting on the busy tab when the browser connection drops", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser);

    const url = extension.pageUrl(BUSY_TAB.targetId);
    expect(await outcomeAfter(url, 1_000)).toBe("pending");
    browser.drop();

    await expect(url).rejects.toThrow("Stagehand loopback CDP is disconnected");
  });

  it("returns the active tab once it answers, past the active-page poll", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser, BUSY_TAB.targetId);

    const active = extension.runtime.contextActivePage();
    expect(await outcomeAfter(active, 5_000)).toBe("pending");
    browser.recover();

    await expect(active).resolves.toEqual({ pageId: BUSY_TAB.targetId, url: BUSY_TAB.url });
  });

  it("starts the active-page poll after the wait for a busy active tab ends", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser, BUSY_TAB.targetId);

    const active = extension.runtime.contextActivePage();
    expect(await outcomeAfter(active, 5_000)).toBe("pending");
    browser.closeTab(BUSY_TAB.targetId);

    expect(await outcomeAfter(active, 2_900)).toBe("pending");
    expect(await outcomeAfter(active, 200)).toMatchObject({ error: { name: "TimeoutError" } });
  });

  it("installs a context init script added while the busy tab was still setting up", async () => {
    const browser = new BrowserWithBusyTab();
    const { extension } = await attachAndInitialize(browser);
    const source = "globalThis.addedDuringSetup = true";

    await extension.runtime.contextAddInitScript({ source });
    browser.recover();

    await vi.waitFor(() =>
      expect(
        browser
          .sent("Page.addScriptToEvaluateOnNewDocument", "busy-session")
          .map((request) => request.params?.source),
      ).toContain(source),
    );
  });
});
