import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeTabTargetController } from "../understudy/chromeTabs.ts";
import { CdpConnection } from "../understudy/cdp.ts";
import { BrowserContext } from "../understudy/context.ts";
import type { Page } from "../understudy/page.ts";

function createPage(targetId: string): Page {
  return {
    targetId: () => targetId,
    mainFrameWrapper: {
      getExtensionWorldExecutionContextId: vi.fn(async () => 1),
    },
  } as unknown as Page;
}

function createContext() {
  const connectionState = {
    connected: true,
    on: vi.fn(),
    enableAutoAttach: vi.fn(async () => {}),
    getTargets: vi.fn(async (): Promise<unknown[]> => []),
    attachToTarget: vi.fn(async () => ({})),
    send: vi.fn(async (method: string) =>
      method === "Target.createTarget" ? { targetId: "created-target" } : {},
    ),
    close: vi.fn(async () => {}),
  };
  const connection = connectionState as unknown as CdpConnection;
  const chromeTabs: ChromeTabTargetController = {
    activeTargetId: vi.fn(async () => undefined),
    targetIdForTabId: vi.fn(async () => undefined),
    tabIdForTargetId: vi.fn(async () => undefined),
    activateTarget: vi.fn(async () => {}),
  };
  const logger = { debug: vi.fn() };
  return {
    connection,
    connectionState,
    context: new BrowserContext(connection, logger as never, chromeTabs),
    chromeTabs,
    logger,
  };
}

const initialTab = {
  targetId: "page-target",
  type: "page",
  url: "about:blank",
  attached: true,
};

function createOptions() {
  const { chromeTabs, logger } = createContext();
  return {
    websocketFactory: vi.fn() as never,
    blankPageUrl: "about:blank",
    fallbackLocatorScriptSource: "",
    chromeTabs,
    logger: logger as never,
  };
}

describe("BrowserContext first top-level page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("releases domain rules and the connection if bootstrap fails", async () => {
    const close = vi.fn(async () => {});
    const rules = { replace: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    vi.spyOn(CdpConnection, "connect").mockResolvedValue({
      connected: true,
      close,
    } as unknown as CdpConnection);
    vi.spyOn(BrowserContext.prototype, "bootstrap").mockRejectedValue(
      new Error("bootstrap failed"),
    );

    await expect(
      BrowserContext.create("ws://cdp.test", {
        ...createOptions(),
        domainPolicyRules: rules,
      }),
    ).rejects.toThrow("bootstrap failed");

    expect(close).toHaveBeenCalledOnce();
    expect(rules.close).toHaveBeenCalledOnce();
  });

  it("keeps an existing top-level page without creating a fallback", async () => {
    vi.spyOn(CdpConnection, "connect").mockResolvedValue({ connected: true } as CdpConnection);
    vi.spyOn(BrowserContext.prototype, "bootstrap").mockImplementation(async function () {
      this.typeByTarget.set("page-target", "page");
      this.pagesByTarget.set("page-target", createPage("page-target"));
    });
    const newPage = vi
      .spyOn(BrowserContext.prototype, "newPage")
      .mockResolvedValue(createPage("fallback-target"));

    await BrowserContext.create("ws://cdp.test", createOptions());

    expect(newPage).not.toHaveBeenCalled();
  });

  it("does not create a blank fallback while an existing tab is still registering", async () => {
    vi.spyOn(CdpConnection, "connect").mockResolvedValue({ connected: true } as CdpConnection);
    vi.spyOn(BrowserContext.prototype, "bootstrap").mockImplementation(async function () {
      this.pendingInitialTopLevelTargets.set("page-target", {
        url: "about:blank",
        registered: Promise.withResolvers<void>(),
      });
    });
    const newPage = vi
      .spyOn(BrowserContext.prototype, "newPage")
      .mockResolvedValue(createPage("fallback-target"));

    await BrowserContext.create("ws://cdp.test", createOptions());

    expect(newPage).not.toHaveBeenCalled();
  });

  it("creates the blank fallback immediately when bootstrap reports no page", async () => {
    vi.spyOn(CdpConnection, "connect").mockResolvedValue({ connected: true } as CdpConnection);
    vi.spyOn(BrowserContext.prototype, "bootstrap").mockResolvedValue();
    const newPage = vi
      .spyOn(BrowserContext.prototype, "newPage")
      .mockResolvedValue(createPage("fallback-target"));

    await BrowserContext.create("ws://cdp.test", createOptions());

    expect(newPage).toHaveBeenCalledOnce();
    expect(newPage).toHaveBeenCalledWith();
  });

  it("waits for a pending tab without a separate deadline until its target is destroyed", async () => {
    const { connectionState, context } = createContext();
    const newPage = vi.spyOn(context, "newPage").mockResolvedValue(createPage("fallback-target"));
    connectionState.getTargets.mockResolvedValue([initialTab]);
    await context.bootstrap();
    expect(context.pendingPages()).toEqual([{ pageId: "page-target", url: "about:blank" }]);
    let registered = false;
    const waiting = context.waitForPage("page-target").then(() => (registered = true));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(registered).toBe(false);
    expect(newPage).not.toHaveBeenCalled();
    context.cleanupByTarget("page-target");

    await waiting;
    expect(context.pendingPages()).toEqual([]);
    expect(newPage).toHaveBeenCalledOnce();
  });

  it("keeps waiting on the other tabs before opening a blank page", async () => {
    const { connectionState, context } = createContext();
    const newPage = vi.spyOn(context, "newPage").mockResolvedValue(createPage("fallback-target"));
    connectionState.getTargets.mockResolvedValue([
      initialTab,
      { ...initialTab, targetId: "other-target" },
    ]);
    await context.bootstrap();

    context.cleanupByTarget("page-target");
    expect(newPage).not.toHaveBeenCalled();
    context.cleanupByTarget("other-target");

    expect(newPage).toHaveBeenCalledOnce();
  });

  it("opens one blank page when the only tab fails while connecting", async () => {
    const { connectionState } = createContext();
    connectionState.getTargets.mockResolvedValue([{ ...initialTab, attached: false }]);
    connectionState.attachToTarget.mockRejectedValue(new Error("attach failed"));
    vi.spyOn(CdpConnection, "connect").mockResolvedValue(
      connectionState as unknown as CdpConnection,
    );
    const newPage = vi
      .spyOn(BrowserContext.prototype, "newPage")
      .mockResolvedValue(createPage("fallback-target"));

    await BrowserContext.create("ws://cdp.test", createOptions());

    expect(newPage).toHaveBeenCalledOnce();
  });

  it("registers initial targets before auto-attach can report a terminal failure", async () => {
    const { connectionState, context } = createContext();
    vi.spyOn(context, "newPage").mockResolvedValue(createPage("fallback-target"));
    connectionState.getTargets.mockResolvedValue([
      {
        targetId: "page-target",
        type: "page",
        url: "about:blank",
        attached: true,
      },
    ]);
    connectionState.enableAutoAttach.mockImplementation(async () => {
      expect(context.pendingInitialTopLevelTargets.has("page-target")).toBe(true);
      context.cleanupByTarget("page-target");
    });

    await expect(context.bootstrap()).resolves.toBeUndefined();
    expect(context.pendingPages()).toEqual([]);
    expect(context.pageCreationFailures.has("page-target")).toBe(false);
  });

  it("stops waiting for a pending tab whose attach fails", async () => {
    const { connectionState, context } = createContext();
    vi.spyOn(context, "newPage").mockResolvedValue(createPage("fallback-target"));
    connectionState.getTargets.mockResolvedValue([{ ...initialTab, attached: false }]);
    connectionState.attachToTarget.mockRejectedValue(new Error("attach failed"));

    await context.bootstrap();

    await expect(context.waitForPage("page-target")).resolves.toBeUndefined();
    expect(context.pendingPages()).toEqual([]);
  });

  it("waits beyond ten seconds for a newly created page to register", async () => {
    const { context } = createContext();
    const waiting = context.newPage();
    setTimeout(
      () => context.pagesByTarget.set("created-target", createPage("created-target")),
      10_001,
    );

    await vi.advanceTimersByTimeAsync(10_026);

    await expect(waiting).resolves.toMatchObject({
      targetId: expect.any(Function),
    });
  });

  it("rejects newPage when its created target is destroyed", async () => {
    const { context } = createContext();
    const waiting = context.newPage();
    const rejection = expect(waiting).rejects.toThrow(
      "Target closed before page registration (created-target)",
    );
    await vi.advanceTimersByTimeAsync(0);
    context.cleanupByTarget("created-target");

    await vi.advanceTimersByTimeAsync(25);

    await rejection;
  });

  it("rejects newPage when page registration fails", async () => {
    const { context } = createContext();
    const waiting = context.newPage();
    const rejection = expect(waiting).rejects.toThrow("page registration failed");
    await vi.advanceTimersByTimeAsync(0);
    context.pageCreationFailures.set("created-target", new Error("page registration failed"));

    await vi.advanceTimersByTimeAsync(25);

    await rejection;
  });

  it("preserves the original page failure when target cleanup follows", () => {
    const { context } = createContext();
    const originalFailure = new Error("Page.create failed");
    context.pendingNewPageTargets.add("created-target");
    context.pageCreationFailures.set("created-target", originalFailure);

    context.cleanupByTarget("created-target");

    expect(context.pageCreationFailures.get("created-target")).toBe(originalFailure);
  });

  it("stops waiting for a pending tab when the context closes", async () => {
    const { connectionState, context } = createContext();
    connectionState.getTargets.mockResolvedValue([initialTab]);
    await context.bootstrap();
    const waiting = context.waitForPage("page-target");

    await context.close();

    await expect(waiting).resolves.toBeUndefined();
  });
});
