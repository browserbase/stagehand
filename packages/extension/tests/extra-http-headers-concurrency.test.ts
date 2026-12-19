import { afterEach, describe, expect, it, vi } from "vitest";
import type { StagehandLogger } from "../logger.js";
import { CdpConnection, type CdpWebSocketTransport } from "../understudy/cdp.js";
import type { ChromeTabTargetController } from "../understudy/chromeTabs.js";
import { BrowserContext } from "../understudy/context.js";

const PAGE_SESSION = "page-session";
const CHILD_SESSION = "child-session";
const GRANDCHILD_SESSION = "grandchild-session";
const PAGE_TARGET = { targetId: "page-target", type: "page", url: "https://app.example.com/" };
type Command = {
  id: number;
  method: string;
  params?: { headers?: Record<string, string> };
  sessionId?: string;
};

type DelayedResponse = {
  method: string;
  sessionId: string;
  skip: number;
  reply?: () => void;
};

/** Uses production CDP routing, delaying selected responses without reordering commands. */
class HeaderBrowser implements CdpWebSocketTransport {
  connected = true;
  private readonly appliedHeaders = new Map<string, Record<string, string>[]>();
  /** The headers each session had when it was resumed, before its first request. */
  readonly headersAtResume = new Map<string, Record<string, string> | undefined>();
  private messageHandler: (data: string) => void = () => {};
  private readonly delays: DelayedResponse[] = [];
  private childParentId = "main";

  delayResponse(method: string, sessionId = PAGE_SESSION, skip = 0): DelayedResponse {
    const delay = { method, sessionId, skip };
    this.delays.push(delay);
    return delay;
  }

  headers(sessionId = PAGE_SESSION): Record<string, string> | undefined {
    return this.appliedHeaders.get(sessionId)?.at(-1);
  }

  headerWriteCount(sessionId: string): number {
    return this.appliedHeaders.get(sessionId)?.length ?? 0;
  }

  attachChild(parentId = "main"): void {
    this.childParentId = parentId;
    this.messageHandler(
      JSON.stringify({
        method: "Target.attachedToTarget",
        sessionId: PAGE_SESSION,
        params: {
          sessionId: CHILD_SESSION,
          targetInfo: {
            targetId: "child-target",
            type: "iframe",
            url: "https://child.example.net/",
            attached: true,
          },
          waitingForDebugger: true,
        },
      }),
    );
  }

  attachGrandchild(): void {
    this.messageHandler(
      JSON.stringify({
        method: "Target.attachedToTarget",
        sessionId: CHILD_SESSION,
        params: {
          sessionId: GRANDCHILD_SESSION,
          targetInfo: {
            targetId: "grandchild-target",
            type: "iframe",
            url: "https://grandchild.example.org/",
            attached: true,
          },
          waitingForDebugger: true,
        },
      }),
    );
  }

  send(payload: string): void {
    const command = JSON.parse(payload) as Command;
    setImmediate(() => this.respond(command));
  }
  async close(): Promise<void> {
    this.connected = false;
  }
  onMessage(handler: (data: string) => void): void {
    this.messageHandler = handler;
  }
  onClose(): void {}
  onError(): void {}

  private respond({ id, method, params, sessionId }: Command): void {
    const reply = (result: unknown = {}) => {
      const deliver = () => this.messageHandler(JSON.stringify({ id, result, sessionId }));
      const delay = this.delays.find(
        (item) => item.method === method && item.sessionId === sessionId && !item.reply,
      );
      if (delay && delay.skip-- === 0) {
        delay.reply = deliver;
      } else {
        deliver();
      }
    };
    if (method === "Target.getTargets") {
      return reply({ targetInfos: [{ ...PAGE_TARGET, attached: true }] });
    }
    if (method === "Target.setAutoAttach" && !sessionId) {
      reply();
      this.messageHandler(
        JSON.stringify({
          method: "Target.attachedToTarget",
          params: {
            sessionId: PAGE_SESSION,
            targetInfo: { ...PAGE_TARGET, attached: true },
            waitingForDebugger: true,
          },
        }),
      );
      return;
    }
    if (method === "Page.getFrameTree") {
      return reply({
        frameTree: {
          frame: {
            id:
              sessionId === CHILD_SESSION
                ? "child-frame"
                : sessionId === GRANDCHILD_SESSION
                  ? "grandchild-frame"
                  : "main",
            ...(sessionId === CHILD_SESSION && { parentId: this.childParentId }),
            ...(sessionId === GRANDCHILD_SESSION && { parentId: "child-frame" }),
            loaderId: "main-loader",
            url: PAGE_TARGET.url,
            domainAndRegistry: "example.com",
            securityOrigin: "https://app.example.com",
            mimeType: "text/html",
            secureContextType: "Secure",
            crossOriginIsolatedContextType: "NotIsolated",
            gatedAPIFeatures: [],
          },
        },
      });
    }
    if (method === "Runtime.runIfWaitingForDebugger" && sessionId) {
      this.headersAtResume.set(sessionId, this.headers(sessionId));
    }
    if (method === "Network.setExtraHTTPHeaders" && sessionId) {
      const writes = this.appliedHeaders.get(sessionId) ?? [];
      writes.push({ ...params?.headers });
      this.appliedHeaders.set(sessionId, writes);
    }
    reply();
  }
}

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as unknown as StagehandLogger;
const chromeTabs: ChromeTabTargetController = {
  activeTargetId: async () => undefined,
  targetIdForTabId: async () => undefined,
  tabIdForTargetId: async () => undefined,
  activateTarget: async () => {},
};
const contexts: BrowserContext[] = [];

async function connect() {
  const browser = new HeaderBrowser();
  const context = new BrowserContext(new CdpConnection(browser, logger), logger, chromeTabs);
  contexts.push(context);
  await context.bootstrap();
  await vi.waitFor(() => expect(context.pages()).toHaveLength(1));
  const page = context.pages()[0]!;
  await context.setExtraHTTPHeaders({ "x-context": "context-v1" });
  return { browser, context, page };
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
});

const contextChanges: { name: string; headers: Record<string, string> }[] = [
  { name: "update", headers: { "x-context": "context-v2" } },
  { name: "clear", headers: {} },
];

describe("concurrent HTTP header updates", () => {
  it.each(contextChanges)("keeps a sequential context $name", async ({ headers }) => {
    const { browser, context, page } = await connect();
    await page.setExtraHTTPHeaders({ "x-page": "page-v2" });
    await context.setExtraHTTPHeaders(headers);

    expect(browser.headers()).toEqual({ ...headers, "x-page": "page-v2" });
  });

  it.each(contextChanges)(
    "keeps a completed context $name when an older page update resumes",
    async ({ headers }) => {
      const { browser, context, page } = await connect();
      const delay = browser.delayResponse("Network.enable");
      const pageUpdate = page.setExtraHTTPHeaders({ "x-page": "page-v2" });
      await vi.waitFor(() => expect(delay.reply).toBeDefined());

      try {
        // A newer context call finishes while the page call is still waiting
        // for its Network.enable reply.
        await context.setExtraHTTPHeaders(headers);
        expect(browser.headers()).toEqual({ ...headers, "x-page": "page-v2" });
      } finally {
        delay.reply!();
        await pageUpdate;
      }

      expect(page.mergedExtraHTTPHeaders()).toEqual({ ...headers, "x-page": "page-v2" });
      // Both public calls resolved: the final browser state must match memory.
      expect(browser.headers()).toEqual({ ...headers, "x-page": "page-v2" });
    },
  );

  it.each(["update", "clear"] as const)(
    "keeps a completed page %s when an older page update resumes",
    async (operation) => {
      const { browser, page } = await connect();
      const delay = browser.delayResponse("Network.enable");
      const olderUpdate = page.setExtraHTTPHeaders({ "x-page": "page-v1" });
      await vi.waitFor(() => expect(delay.reply).toBeDefined());
      const headers: Record<string, string> = operation === "update" ? { "x-page": "page-v2" } : {};
      try {
        await page.setExtraHTTPHeaders(headers);
      } finally {
        delay.reply!();
        await olderUpdate;
      }
      expect(browser.headers()).toEqual({ "x-context": "context-v1", ...headers });
    },
  );

  it.each(contextChanges)(
    "keeps a context $name on a child session whose owner is still unknown",
    async ({ headers }) => {
      const { browser, context } = await connect();
      browser.attachChild("unknown-parent");
      await vi.waitFor(() => expect(context.pendingOopifByMainFrame.has("child-frame")).toBe(true));
      const delay = browser.delayResponse("Network.enable", CHILD_SESSION);
      const olderUpdate = context.setExtraHTTPHeaders({ "x-context": "older-update" });
      await vi.waitFor(() => expect(delay.reply).toBeDefined());
      try {
        await context.setExtraHTTPHeaders(headers);
      } finally {
        delay.reply!();
        await olderUpdate;
      }
      expect(context.sessionOwnerPage.has(CHILD_SESSION)).toBe(false);
      expect(browser.headers(CHILD_SESSION)).toEqual(headers);
    },
  );

  it("uses an owner assigned while a context update waits for Network.enable", async () => {
    const { browser, context, page } = await connect();
    await page.setExtraHTTPHeaders({ "x-page": "page-v1" });
    const frameTree = browser.delayResponse("Page.getFrameTree", CHILD_SESSION);
    browser.attachChild();
    await vi.waitFor(() => expect(frameTree.reply).toBeDefined());
    const delay = browser.delayResponse("Network.enable", CHILD_SESSION);
    const update = context.setExtraHTTPHeaders({ "x-context": "context-v2" });
    await vi.waitFor(() => expect(delay.reply).toBeDefined());
    try {
      expect(context.sessionOwnerPage.has(CHILD_SESSION)).toBe(false);
      frameTree.reply!();
      await vi.waitFor(() => expect(context.sessionOwnerPage.get(CHILD_SESSION)).toBe(page));
      await vi.waitFor(() =>
        expect(browser.headers(CHILD_SESSION)).toEqual({
          "x-context": "context-v2",
          "x-page": "page-v1",
        }),
      );
    } finally {
      delay.reply!();
      await update;
    }
    expect(browser.headers(CHILD_SESSION)).toEqual({
      "x-context": "context-v2",
      "x-page": "page-v1",
    });
  });

  it.each(["update", "clear"] as const)(
    "keeps a completed %s when delayed iframe adoption applies headers",
    async (operation) => {
      const { browser, context, page } = await connect();
      await page.setExtraHTTPHeaders({ "x-page": "page-v1" });
      // The first enable initializes the target; the second applies merged page headers.
      const delay = browser.delayResponse("Network.enable", CHILD_SESSION, 1);
      browser.attachChild();
      await vi.waitFor(() => expect(delay.reply).toBeDefined());
      let writesBeforeRelease = 0;
      try {
        expect(context.sessionOwnerPage.get(CHILD_SESSION)).toBe(page);
        await context.setExtraHTTPHeaders(
          operation === "update" ? { "x-context": "context-v2" } : {},
        );
        if (operation === "clear") await page.setExtraHTTPHeaders({});
        writesBeforeRelease = browser.headerWriteCount(CHILD_SESSION);
      } finally {
        delay.reply!();
      }
      // Adoption is fire-and-forget, so wait until its resumed write reaches the browser.
      await vi.waitFor(() =>
        expect(browser.headerWriteCount(CHILD_SESSION)).toBe(writesBeforeRelease + 1),
      );
      expect(browser.headers(CHILD_SESSION)).toEqual(
        operation === "update"
          ? {
              "x-context": "context-v2",
              "x-page": "page-v1",
            }
          : {},
      );
    },
  );

  describe("iframe startup requests", () => {
    it("sends the owning page's headers before a child resumes", async () => {
      const { browser, page } = await connect();
      await page.setExtraHTTPHeaders({ "x-page": "page-v1", "X-CONTEXT": "page-wins" });
      browser.attachChild();

      await vi.waitFor(() => expect(browser.headersAtResume.has(CHILD_SESSION)).toBe(true));
      expect(browser.headersAtResume.get(CHILD_SESSION)).toEqual({
        "x-page": "page-v1",
        "X-CONTEXT": "page-wins",
      });
    });

    it("sends page headers before a nested child resumes while its parent is pending", async () => {
      const { browser, context, page } = await connect();
      await page.setExtraHTTPHeaders({ "x-page": "page-v1" });
      const frameTree = browser.delayResponse("Page.getFrameTree", CHILD_SESSION);
      browser.attachChild();
      await vi.waitFor(() => expect(frameTree.reply).toBeDefined());
      browser.attachGrandchild();

      try {
        await vi.waitFor(() => expect(browser.headersAtResume.has(GRANDCHILD_SESSION)).toBe(true));
        expect(context.sessionOwnerPage.has(CHILD_SESSION)).toBe(false);
        expect(browser.headersAtResume.get(GRANDCHILD_SESSION)).toEqual({
          "x-context": "context-v1",
          "x-page": "page-v1",
        });
      } finally {
        frameTree.reply!();
      }
      await vi.waitFor(() => expect(context.sessionOwnerPage.get(GRANDCHILD_SESSION)).toBe(page));
    });

    it.each<{ name: string; pageHeaders: Record<string, string> }>([
      { name: "update", pageHeaders: { "x-page": "page-v2" } },
      { name: "clear", pageHeaders: {} },
    ])("keeps a page $name made while a child waits for adoption", async ({ pageHeaders }) => {
      const { browser, context, page } = await connect();
      await context.setExtraHTTPHeaders({});
      await page.setExtraHTTPHeaders({ "x-page": "page-v1" });
      const frameTree = browser.delayResponse("Page.getFrameTree", CHILD_SESSION);
      browser.attachChild();
      await vi.waitFor(() => expect(frameTree.reply).toBeDefined());
      expect(browser.headersAtResume.get(CHILD_SESSION)).toEqual({ "x-page": "page-v1" });

      await page.setExtraHTTPHeaders(pageHeaders);
      const writes = browser.headerWriteCount(CHILD_SESSION);
      frameTree.reply!();
      await vi.waitFor(() => expect(browser.headerWriteCount(CHILD_SESSION)).toBe(writes + 1));
      expect(browser.headers(CHILD_SESSION)).toEqual(pageHeaders);
    });

    it("clears page headers that a context update sent to a child waiting for adoption", async () => {
      const browser = new HeaderBrowser();
      const context = new BrowserContext(new CdpConnection(browser, logger), logger, chromeTabs);
      contexts.push(context);
      await context.bootstrap();
      await vi.waitFor(() => expect(context.pages()).toHaveLength(1));
      const page = context.pages()[0]!;
      const frameTree = browser.delayResponse("Page.getFrameTree", CHILD_SESSION);
      browser.attachChild();
      await vi.waitFor(() => expect(frameTree.reply).toBeDefined());

      await page.setExtraHTTPHeaders({ "x-page": "page-v1" });
      await context.setExtraHTTPHeaders({});
      expect(browser.headers(CHILD_SESSION)).toEqual({ "x-page": "page-v1" });
      await page.setExtraHTTPHeaders({});
      frameTree.reply!();
      await vi.waitFor(() => expect(context.sessionOwnerPage.get(CHILD_SESSION)).toBe(page));
      await vi.waitFor(() => expect(browser.headers(CHILD_SESSION)).toEqual({}));
    });

    it("keeps a context clear made while a child waits for adoption", async () => {
      const { browser, context, page } = await connect();
      await page.setExtraHTTPHeaders({ "x-page": "page-v1" });
      const frameTree = browser.delayResponse("Page.getFrameTree", CHILD_SESSION);
      browser.attachChild();
      await vi.waitFor(() => expect(frameTree.reply).toBeDefined());

      await context.setExtraHTTPHeaders({});
      expect(browser.headers(CHILD_SESSION)).toEqual({ "x-page": "page-v1" });
      frameTree.reply!();
      await vi.waitFor(() => expect(context.sessionOwnerPage.get(CHILD_SESSION)).toBe(page));
      await vi.waitFor(() =>
        expect(browser.headers(CHILD_SESSION)).toEqual({ "x-page": "page-v1" }),
      );
    });
  });
});
