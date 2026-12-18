import { afterEach, describe, expect, it, vi } from "vitest";
import type { StagehandLogger } from "../logger.ts";
import { CdpConnection } from "../understudy/cdp.ts";
import type { CdpWebSocketTransport } from "../understudy/cdp.ts";
import type { ChromeTabTargetController } from "../understudy/chromeTabs.ts";
import { BrowserContext } from "../understudy/context.ts";

const MAIN_FRAME = "main-frame";
const CHILD_FRAME = "child-frame";
const PAGE_SESSION = "page-session";
const CHILD_SESSION = "child-session";
const WORKER_SESSION = "worker-session";
const PAGE_TARGET = { targetId: "page-target", type: "page", url: "https://app.example.com/" };
const CHILD_TARGET = {
  targetId: "child-target",
  type: "iframe",
  url: "https://child.example.net/",
};
const WORKER_TARGET = {
  targetId: "worker-target",
  type: "worker",
  title: "https://app.example.com/worker.js",
  url: "https://app.example.com/worker.js",
  parentId: PAGE_TARGET.targetId,
  parentFrameId: MAIN_FRAME,
};
const CONTEXT_HEADERS = { "x-context": "context-v1", "x-shared": "from-context" };
const PAGE_HEADERS = { "x-page": "page-v1", "x-shared": "from-page" };
const MERGED_HEADERS = {
  "x-context": "context-v1",
  "x-page": "page-v1",
  "x-shared": "from-page",
};
/** The header write always travels ahead of the resume, so the first request already has it. */
const HEADER_WRITE_THEN_RESUME = [
  "Network.enable",
  "Network.setExtraHTTPHeaders",
  "Runtime.runIfWaitingForDebugger",
];

function frame(id: string, url: string, parentId?: string) {
  return {
    id,
    ...(parentId && { parentId }),
    loaderId: `${id}-loader`,
    url,
    domainAndRegistry: "",
    securityOrigin: new URL(url).origin,
    mimeType: "text/html",
    secureContextType: "Secure",
    crossOriginIsolatedContextType: "NotIsolated",
    gatedAPIFeatures: [],
  };
}

type CdpCommand = {
  id: number;
  method: string;
  params?: { headers?: Record<string, string> };
  sessionId?: string;
};

type Held = { method: string; sessionId?: string; skip: number; reply?: () => void };

type BrowserOptions = { deferPageFrameTree?: boolean };

/**
 * A tab whose page can start dedicated workers. Chrome reports an attached worker to the session
 * that auto-attaches it, and the production CDP routing forwards that report to the root
 * listeners as well.
 */
class BrowserWithWorkers implements CdpWebSocketTransport {
  connected = true;
  /** Every command the context sent, in the order it was sent. */
  readonly sent: CdpCommand[] = [];
  /** Sessions whose commands are refused, as they are once their target is gone. */
  readonly closedSessions = new Set<string>();
  releasePageFrameTree: (() => void) | undefined;

  private messageHandler: (data: string) => void = () => {};
  private readonly held: Held[] = [];

  constructor(private readonly opts: BrowserOptions = {}) {}

  send(payload: string): void {
    const command = JSON.parse(payload) as CdpCommand;
    this.sent.push(command);
    void this.respond(command);
  }

  async close(): Promise<void> {
    this.connected = false;
  }

  onMessage(handler: (data: string) => void): void {
    this.messageHandler = handler;
  }

  onClose(): void {}

  onError(): void {}

  /**
   * Holds a command's reply until its `reply` is called. The first `skip` matching commands are
   * answered normally, so a test can hold the second `Network.enable` sent to a session.
   */
  hold(method: string, sessionId?: string, skip = 0): Held {
    const held = { method, sessionId, skip };
    this.held.push(held);
    return held;
  }

  commands(sessionId?: string): string[] {
    return this.sent
      .filter((command) => command.sessionId === sessionId)
      .map((command) => command.method);
  }

  headerWrites(sessionId: string): Array<Record<string, string>> {
    return this.sent
      .filter(
        (command) =>
          command.sessionId === sessionId && command.method === "Network.setExtraHTTPHeaders",
      )
      .map((command) => ({ ...command.params?.headers }));
  }

  attachWorker(
    targetInfo: object = WORKER_TARGET,
    reportedBy: "page" | "child" | "root" = "page",
  ): void {
    this.attach(
      WORKER_SESSION,
      targetInfo,
      reportedBy === "page" ? PAGE_SESSION : reportedBy === "child" ? CHILD_SESSION : undefined,
    );
  }

  attachChild(): void {
    this.attach(CHILD_SESSION, CHILD_TARGET, PAGE_SESSION);
  }

  detachWorker(): void {
    this.emit("Target.detachedFromTarget", {
      sessionId: WORKER_SESSION,
      targetId: WORKER_TARGET.targetId,
    });
  }

  closePage(): void {
    this.emit("Target.targetDestroyed", { targetId: PAGE_TARGET.targetId });
  }

  private emit(method: string, params: unknown, sessionId?: string): void {
    this.messageHandler(JSON.stringify({ method, params, ...(sessionId && { sessionId }) }));
  }

  private attach(sessionId: string, targetInfo: object, parentSessionId?: string): void {
    this.emit(
      "Target.attachedToTarget",
      { sessionId, targetInfo: { ...targetInfo, attached: true }, waitingForDebugger: true },
      parentSessionId,
    );
  }

  private async respond(command: CdpCommand): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    const deliver = (payload: object) => {
      this.messageHandler(
        JSON.stringify({
          id: command.id,
          ...payload,
          ...(command.sessionId && { sessionId: command.sessionId }),
        }),
      );
    };
    if (command.sessionId && this.closedSessions.has(command.sessionId)) {
      deliver({ error: { code: -32001, message: "No session with given id" } });
      return;
    }
    const reply = (result: unknown = {}) => {
      const held = this.held.find(
        (item) =>
          item.method === command.method &&
          item.sessionId === command.sessionId &&
          !item.reply &&
          item.skip-- === 0,
      );
      if (held) held.reply = () => deliver({ result });
      else deliver({ result });
    };

    const { method, sessionId } = command;
    if (method === "Target.getTargets") {
      reply({ targetInfos: [{ ...PAGE_TARGET, attached: true }] });
      return;
    }
    if (method === "Target.setAutoAttach" && !sessionId) {
      reply();
      // The initial page is reported to the root connection.
      this.attach(PAGE_SESSION, PAGE_TARGET);
      return;
    }
    if (method === "Page.getFrameTree" && sessionId === PAGE_SESSION) {
      if (this.opts.deferPageFrameTree) {
        await new Promise<void>((resolve) => (this.releasePageFrameTree = resolve));
      }
      reply({ frameTree: { frame: frame(MAIN_FRAME, PAGE_TARGET.url) } });
      return;
    }
    if (method === "Page.getFrameTree" && sessionId === CHILD_SESSION) {
      reply({ frameTree: { frame: frame(CHILD_FRAME, CHILD_TARGET.url, MAIN_FRAME) } });
      return;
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

async function connect(opts: BrowserOptions & { contextHeaders?: boolean } = {}) {
  const browser = new BrowserWithWorkers(opts);
  const context = new BrowserContext(new CdpConnection(browser, logger), logger, chromeTabs);
  contexts.push(context);
  await context.bootstrap();
  await vi.waitFor(() => expect(context.pages()).toHaveLength(1));
  const page = context.pages()[0]!;
  if (opts.contextHeaders !== false) await context.setExtraHTTPHeaders(CONTEXT_HEADERS);
  return { browser, context, page };
}

function expectWorkerHeaders(browser: BrowserWithWorkers, headers: object) {
  return vi.waitFor(() => expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual(headers));
}

async function expectWorkerResumed(browser: BrowserWithWorkers) {
  await vi.waitFor(() =>
    expect(browser.commands(WORKER_SESSION)).toContain("Runtime.runIfWaitingForDebugger"),
  );
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
});

describe("dedicated workers and extra HTTP headers", () => {
  it("sends the context and page headers before the worker is resumed", async () => {
    const { browser, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);

    browser.attachWorker();

    await expectWorkerHeaders(browser, MERGED_HEADERS);
    expect(browser.commands(WORKER_SESSION).slice(0, 3)).toEqual(HEADER_WRITE_THEN_RESUME);
    // The page session and the root connection both report the attach.
    expect(browser.headerWrites(WORKER_SESSION)).toHaveLength(1);
  });

  it("finds the page of a worker that only the root connection reports", async () => {
    const { browser, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);

    browser.attachWorker(WORKER_TARGET, "root");

    await expectWorkerHeaders(browser, MERGED_HEADERS);
    expect(browser.commands(WORKER_SESSION)).toEqual(HEADER_WRITE_THEN_RESUME);
  });

  it("finds the page of a worker that names no parent frame", async () => {
    const { browser, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    // Without a parent frame, only the session that reports the worker names its page.
    browser.attachWorker({
      targetId: "worker-target",
      type: "worker",
      title: WORKER_TARGET.title,
      url: WORKER_TARGET.url,
      parentId: PAGE_TARGET.targetId,
    });

    await expectWorkerHeaders(browser, MERGED_HEADERS);
    expect(browser.headerWrites(WORKER_SESSION)).toHaveLength(1);
  });

  it("finds the page through the cross-site iframe that started the worker", async () => {
    const { browser, context, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    browser.attachChild();
    await vi.waitFor(() => expect(context.sessionOwnerPage.get(CHILD_SESSION)).toBe(page));

    browser.attachWorker(
      { ...WORKER_TARGET, parentId: CHILD_TARGET.targetId, parentFrameId: CHILD_FRAME },
      "child",
    );

    await expectWorkerHeaders(browser, MERGED_HEADERS);
    expect(browser.headerWrites(WORKER_SESSION)).toHaveLength(1);
  });

  it("sends headers set after the worker started", async () => {
    const { browser, context, page } = await connect({ contextHeaders: false });
    browser.attachWorker();
    await expectWorkerResumed(browser);
    expect(browser.headerWrites(WORKER_SESSION)).toEqual([]);

    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    expect(browser.headerWrites(WORKER_SESSION)).toEqual([PAGE_HEADERS]);

    await context.setExtraHTTPHeaders(CONTEXT_HEADERS);
    expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual(MERGED_HEADERS);

    await page.setExtraHTTPHeaders({});
    expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual(CONTEXT_HEADERS);
  });

  it("gives a worker that starts before its page registers the context's headers, then the page's", async () => {
    const browser = new BrowserWithWorkers({ deferPageFrameTree: true });
    const context = new BrowserContext(new CdpConnection(browser, logger), logger, chromeTabs);
    contexts.push(context);
    const bootstrap = context.bootstrap();
    await vi.waitFor(() => expect(browser.releasePageFrameTree).toBeDefined());
    try {
      // The page is resumed but not registered yet, and its first script already started a worker.
      await context.setExtraHTTPHeaders(CONTEXT_HEADERS);
      browser.attachWorker();

      await expectWorkerHeaders(browser, CONTEXT_HEADERS);
      expect(browser.commands(WORKER_SESSION).slice(0, 3)).toEqual(HEADER_WRITE_THEN_RESUME);
    } finally {
      browser.releasePageFrameTree!();
      await bootstrap;
    }

    const page = context.pages()[0]!;
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual(MERGED_HEADERS);
  });

  it("resumes the worker without waiting for Network.enable to be answered", async () => {
    const { browser, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    const enable = browser.hold("Network.enable", WORKER_SESSION);

    browser.attachWorker();
    await vi.waitFor(() => expect(enable.reply).toBeDefined());

    try {
      expect(browser.commands(WORKER_SESSION).slice(0, 3)).toEqual(HEADER_WRITE_THEN_RESUME);
    } finally {
      enable.reply!();
    }
  });

  it("keeps a completed context update when an older page update to the worker resumes", async () => {
    const { browser, context, page } = await connect();
    // The first enable configures the worker; the second belongs to the page update below.
    const enable = browser.hold("Network.enable", WORKER_SESSION, 1);
    browser.attachWorker();
    await expectWorkerHeaders(browser, CONTEXT_HEADERS);
    const olderUpdate = page.setExtraHTTPHeaders({ "x-page": "page-v1" });
    await vi.waitFor(() => expect(enable.reply).toBeDefined());

    try {
      // The newer context call finishes while the page call still waits for Network.enable.
      await context.setExtraHTTPHeaders({ "x-context": "context-v2" });
      expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual({
        "x-context": "context-v2",
        "x-page": "page-v1",
      });
    } finally {
      enable.reply!();
      await olderUpdate;
    }
    expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual({
      "x-context": "context-v2",
      "x-page": "page-v1",
    });
  });

  it("sends a worker its page's headers when the page registers during a context update", async () => {
    const browser = new BrowserWithWorkers({ deferPageFrameTree: true });
    const context = new BrowserContext(new CdpConnection(browser, logger), logger, chromeTabs);
    contexts.push(context);
    const bootstrap = context.bootstrap();
    await vi.waitFor(() => expect(browser.releasePageFrameTree).toBeDefined());
    try {
      // The page is resumed but not registered yet, and its first script already started a worker.
      await context.setExtraHTTPHeaders(CONTEXT_HEADERS);
      // The first enable configures the worker; the second belongs to the update below.
      const enable = browser.hold("Network.enable", WORKER_SESSION, 1);
      browser.attachWorker();
      await expectWorkerHeaders(browser, CONTEXT_HEADERS);
      const update = context.setExtraHTTPHeaders({ "x-context": "context-v2" });
      await vi.waitFor(() => expect(enable.reply).toBeDefined());

      try {
        browser.releasePageFrameTree!();
        await bootstrap;
        const page = context.pages()[0]!;
        await page.setExtraHTTPHeaders(PAGE_HEADERS);
        expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual({
          "x-context": "context-v2",
          ...PAGE_HEADERS,
        });
      } finally {
        enable.reply!();
        await update;
      }
      expect(browser.headerWrites(WORKER_SESSION).at(-1)).toEqual({
        "x-context": "context-v2",
        ...PAGE_HEADERS,
      });
    } finally {
      browser.releasePageFrameTree!();
      await bootstrap;
    }
  });

  it("stops sending headers to a worker after it detaches", async () => {
    const { browser, context, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    browser.attachWorker();
    await expectWorkerHeaders(browser, MERGED_HEADERS);

    browser.detachWorker();
    await context.conn.messageQueue;

    await page.setExtraHTTPHeaders({ "x-page": "page-v2" });
    await context.setExtraHTTPHeaders({ "x-context": "context-v2" });
    expect(browser.headerWrites(WORKER_SESSION)).toHaveLength(1);
  });

  it("stops tracking a worker once its page closes", async () => {
    const { browser, context, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    browser.attachWorker();
    await expectWorkerHeaders(browser, MERGED_HEADERS);

    browser.closePage();
    await vi.waitFor(() => expect(context.pages()).toHaveLength(0));

    await context.setExtraHTTPHeaders({ "x-context": "context-v2" });
    expect(browser.headerWrites(WORKER_SESSION)).toHaveLength(1);
  });

  it("finishes a header update although a worker has already been torn down", async () => {
    const { browser, context, page } = await connect();
    await page.setExtraHTTPHeaders(PAGE_HEADERS);
    browser.attachWorker();
    await expectWorkerHeaders(browser, MERGED_HEADERS);
    browser.closedSessions.add(WORKER_SESSION);

    await expect(page.setExtraHTTPHeaders({ "x-page": "page-v2" })).resolves.toBeUndefined();
    await expect(
      context.setExtraHTTPHeaders({ "x-context": "context-v2" }),
    ).resolves.toBeUndefined();
  });

  it.each(["service_worker", "shared_worker", "other"])(
    "only resumes a %s target",
    async (type) => {
      const { browser } = await connect();
      browser.attachWorker({ ...WORKER_TARGET, type });

      await expectWorkerResumed(browser);
      expect(browser.commands(WORKER_SESSION)).not.toContain("Network.setExtraHTTPHeaders");
    },
  );
});
