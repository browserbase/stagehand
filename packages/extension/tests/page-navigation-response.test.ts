import type { Protocol } from "devtools-protocol";
import { describe, expect, it, vi } from "vitest";
import { TimeoutError } from "../errors.js";
import type { StagehandLogger } from "../logger.js";
import type { CDPSessionLike, CdpConnection } from "../understudy/cdp.js";
import { executionContexts } from "../understudy/executionContextRegistry.js";
import { Page } from "../understudy/page.js";

const MAIN_FRAME_ID = "frame-1";

type NavigationOptions = {
  commitBeforeReply?: boolean;
  emitResponse?: boolean;
  finalUrl?: string;
  finishAfterLifecycle?: boolean;
  followupUrl?: string;
  followupRequested?: boolean;
  followupReason?: Protocol.Page.ClientNavigationReason;
  skipFollowupCommit?: boolean;
  historyRewriteBeforeCommit?: boolean;
  isDownload?: boolean;
  navigationError?: string;
  navigationType?: Protocol.Page.FrameStartedNavigatingEvent["navigationType"];
  omitCommandedStart?: boolean;
  omitLoaderId?: boolean;
  precedingUrl?: string;
  precedingCommit?: boolean;
  precedingStartUnobserved?: boolean;
  replacementUrl?: string;
  skipCommandedCommit?: boolean;
  restoredLoaderId?: string;
  sameDocument?: boolean;
  startTiming?: "commandAfterReply" | "allAfterReply";
  status?: number;
  synchronousResponse?: boolean;
  unrelatedRequestDisposition?: Protocol.Page.ClientNavigationDisposition;
};

class NavigationCDPSession implements CDPSessionLike {
  readonly id = "main";
  readonly calls: Array<{ method: string; params?: object }> = [];
  readonly handlers = new Map<string, Set<(params: unknown) => void>>();

  currentUrl = "https://example.test/current";
  readyState = "complete";
  readonly committedUrls: string[] = [];
  readonly startedUrls: string[] = [];
  navigationOptions: NavigationOptions = {};
  historyEntries: Protocol.Page.NavigationEntry[] = [];
  historyIndex = -1;
  requestSequence = 0;

  async send<Result = unknown>(method: string, params?: object): Promise<Result> {
    this.calls.push({ method, params });

    if (method === "Page.navigate") {
      const url = String((params as { url?: string } | undefined)?.url ?? "");
      if (this.navigationOptions.isDownload) {
        return {
          frameId: MAIN_FRAME_ID,
          isDownload: true,
          errorText: this.navigationOptions.navigationError,
        } as Result;
      }
      this.currentUrl = url;
      const loaderId = this.dispatchNavigation(url, {
        ...this.navigationOptions,
        synchronousResponse: true,
      });
      return {
        frameId: MAIN_FRAME_ID,
        ...(this.navigationOptions.navigationError
          ? { errorText: this.navigationOptions.navigationError }
          : {}),
        ...(this.navigationOptions.sameDocument || this.navigationOptions.omitLoaderId
          ? {}
          : { loaderId }),
      } as Result;
    }

    if (method === "Page.reload") {
      this.dispatchNavigation(this.currentUrl, {
        ...this.navigationOptions,
        navigationType: (params as { ignoreCache?: boolean })?.ignoreCache
          ? "reloadBypassingCache"
          : "reload",
      });
      return {} as Result;
    }

    if (method === "Page.getNavigationHistory") {
      return {
        currentIndex: this.historyIndex,
        entries: this.historyEntries,
      } as Result;
    }

    if (method === "Page.navigateToHistoryEntry") {
      const entryId = Number((params as { entryId?: number } | undefined)?.entryId);
      const nextIndex = this.historyEntries.findIndex((entry) => entry.id === entryId);
      if (nextIndex === -1) throw new Error(`Unknown history entry ${entryId}`);
      this.historyIndex = nextIndex;
      this.currentUrl = this.historyEntries[nextIndex]!.url;
      this.dispatchNavigation(this.currentUrl, {
        ...this.navigationOptions,
        navigationType: this.navigationOptions.sameDocument
          ? "historySameDocument"
          : "historyDifferentDocument",
      });
      return {} as Result;
    }

    if (method === "Runtime.evaluate") {
      return {
        result: { type: "string", value: this.readyState },
      } as Result;
    }

    return {} as Result;
  }

  on<Params = unknown>(event: string, handler: (params: Params) => void): void {
    const handlers = this.handlers.get(event) ?? new Set<(params: unknown) => void>();
    handlers.add(handler as (params: unknown) => void);
    this.handlers.set(event, handlers);
  }

  off<Params = unknown>(event: string, handler: (params: Params) => void): void {
    this.handlers.get(event)?.delete(handler as (params: unknown) => void);
  }

  async close(): Promise<void> {}

  emit<Params>(event: string, params: Params): void {
    for (const handler of this.handlers.get(event) ?? []) handler(params);
  }

  callsFor(method: string): Array<{ method: string; params?: object }> {
    return this.calls.filter((call) => call.method === method);
  }

  private dispatchNavigation(url: string, options: NavigationOptions): string {
    const sequence = ++this.requestSequence;
    const requestId = `request-${sequence}`;
    const loaderId = `loader-${sequence}`;
    const finalUrl = options.finalUrl ?? url;
    const replacementLoaderId = `${loaderId}-replacement`;
    const followupLoaderId = `${loaderId}-followup`;

    const emitResponse = () => {
      if (options.emitResponse === false || options.restoredLoaderId) return;
      this.emit<Protocol.Network.ResponseReceivedEvent>("Network.responseReceived", {
        requestId,
        loaderId,
        timestamp: sequence,
        type: "Document",
        frameId: MAIN_FRAME_ID,
        hasExtraInfo: false,
        response: networkResponse(finalUrl, options.status ?? 200),
      });
    };

    const emitFrameRequested = (
      requestedUrl: string,
      disposition: Protocol.Page.ClientNavigationDisposition = "currentTab",
      reason: Protocol.Page.ClientNavigationReason = "scriptInitiated",
    ) => {
      this.emit<Protocol.Page.FrameRequestedNavigationEvent>("Page.frameRequestedNavigation", {
        frameId: MAIN_FRAME_ID,
        reason,
        url: requestedUrl,
        disposition,
      });
    };

    const emitFrameStarted = (
      startedUrl: string,
      startedLoaderId: string,
      navigationType: Protocol.Page.FrameStartedNavigatingEvent["navigationType"],
    ) => {
      this.startedUrls.push(startedUrl);
      this.emit<Protocol.Page.FrameStartedNavigatingEvent>("Page.frameStartedNavigating", {
        frameId: MAIN_FRAME_ID,
        url: startedUrl,
        loaderId: startedLoaderId,
        navigationType,
      });
    };

    const emitFrameNavigated = (
      committedUrl: string,
      committedLoaderId: string,
      type: Protocol.Page.NavigationType = "Navigation",
    ) => {
      this.committedUrls.push(committedUrl);
      this.emit<Protocol.Page.FrameNavigatedEvent>("Page.frameNavigated", {
        frame: {
          id: MAIN_FRAME_ID,
          loaderId: committedLoaderId,
          url: committedUrl,
          domainAndRegistry: "example.test",
          securityOrigin: new URL(committedUrl).origin,
          mimeType: "text/html",
          secureContextType: "Secure",
          crossOriginIsolatedContextType: "NotIsolated",
          gatedAPIFeatures: [],
        },
        type,
      });
    };

    const emitPrecedingNavigation = () => {
      if (!options.precedingUrl) return;
      const precedingLoaderId = `${loaderId}-preceding`;
      if (!options.precedingStartUnobserved) {
        emitFrameRequested(options.precedingUrl);
        emitFrameStarted(options.precedingUrl, precedingLoaderId, "differentDocument");
      }
      if (options.precedingCommit) {
        emitFrameNavigated(options.precedingUrl, precedingLoaderId);
      }
    };
    if (options.startTiming === "allAfterReply") setTimeout(emitPrecedingNavigation, 0);
    else emitPrecedingNavigation();

    const emitNavigationStarts = () => {
      if (!options.omitCommandedStart) {
        emitFrameStarted(
          finalUrl,
          loaderId,
          options.navigationType ?? (options.sameDocument ? "sameDocument" : "differentDocument"),
        );
      }

      if (options.historyRewriteBeforeCommit) {
        const rewrittenUrl = "https://example.test/outgoing#state";
        emitFrameRequested(rewrittenUrl);
        emitFrameStarted(rewrittenUrl, "outgoing-loader", "sameDocument");
        this.emit<Protocol.Page.NavigatedWithinDocumentEvent>("Page.navigatedWithinDocument", {
          frameId: MAIN_FRAME_ID,
          url: rewrittenUrl,
          navigationType: "historyApi",
        });
      }

      if (options.replacementUrl) {
        emitFrameRequested(options.replacementUrl);
        emitFrameStarted(options.replacementUrl, replacementLoaderId, "differentDocument");
      }
    };
    if (options.startTiming) setTimeout(emitNavigationStarts, 0);
    else emitNavigationStarts();

    if (options.synchronousResponse) emitResponse();

    const commit = () => {
      if (options.sameDocument) {
        this.emit<Protocol.Page.NavigatedWithinDocumentEvent>("Page.navigatedWithinDocument", {
          frameId: MAIN_FRAME_ID,
          url: finalUrl,
          navigationType: "fragment",
        });
        return;
      }

      const committedLoaderId = options.restoredLoaderId ?? loaderId;
      if (!options.skipCommandedCommit) {
        emitFrameNavigated(
          finalUrl,
          committedLoaderId,
          options.restoredLoaderId ? "BackForwardCacheRestore" : "Navigation",
        );
      }
      if (!options.synchronousResponse) emitResponse();

      let lifecycleUrl = finalUrl;
      let lifecycleLoaderId = committedLoaderId;
      if (options.followupUrl && options.followupRequested !== false) {
        emitFrameRequested(options.followupUrl, "currentTab", options.followupReason);
      }
      if (options.unrelatedRequestDisposition) {
        emitFrameRequested("https://example.test/separate", options.unrelatedRequestDisposition);
      }
      if (options.followupUrl) {
        emitFrameStarted(options.followupUrl, followupLoaderId, "differentDocument");
        if (!options.skipFollowupCommit) {
          emitFrameNavigated(options.followupUrl, followupLoaderId);
          lifecycleUrl = options.followupUrl;
          lifecycleLoaderId = followupLoaderId;
        }
      } else if (options.replacementUrl) {
        emitFrameNavigated(options.replacementUrl, replacementLoaderId);
        lifecycleUrl = options.replacementUrl;
        lifecycleLoaderId = replacementLoaderId;
      }

      this.currentUrl = lifecycleUrl;
      const emitFinished = () => {
        if (options.emitResponse === false || options.restoredLoaderId) return;
        this.emit<Protocol.Network.LoadingFinishedEvent>("Network.loadingFinished", {
          requestId,
          timestamp: sequence,
          encodedDataLength: 0,
        });
      };
      if (!options.finishAfterLifecycle) emitFinished();
      this.emit<Protocol.Page.LifecycleEventEvent>("Page.lifecycleEvent", {
        frameId: MAIN_FRAME_ID,
        loaderId: lifecycleLoaderId,
        name: "DOMContentLoaded",
        timestamp: sequence,
      });
      if (options.finishAfterLifecycle) setTimeout(emitFinished, 0);
    };
    if (options.commitBeforeReply) commit();
    else setTimeout(commit, 0);

    return loaderId;
  }
}

function networkResponse(url: string, status: number): Protocol.Network.Response {
  return {
    url,
    status,
    statusText: status === 200 ? "OK" : "Not Found",
    headers: { "content-type": "text/html; charset=utf-8" },
    mimeType: "text/html",
    charset: "utf-8",
    connectionReused: false,
    connectionId: 1,
    encodedDataLength: 0,
    securityState: "secure",
  };
}

function createPage(session: NavigationCDPSession): Page {
  executionContexts.register(session, MAIN_FRAME_ID, 1);
  const page = new Page(
    {} as CdpConnection,
    session,
    "target-1",
    MAIN_FRAME_ID,
    {} as StagehandLogger,
  );
  session.on<Protocol.Page.FrameNavigatedEvent>("Page.frameNavigated", ({ frame }) => {
    page.onFrameNavigated(frame, session);
  });
  return page;
}

function historyEntry(id: number, url: string): Protocol.Page.NavigationEntry {
  return {
    id,
    url,
    userTypedURL: url,
    title: url,
    transitionType: "typed",
  };
}

const navigationMethods = ["goto", "reload", "goBack", "goForward"] as const;
type NavigationMethod = (typeof navigationMethods)[number];

function runNavigation(
  page: Page,
  session: NavigationCDPSession,
  method: NavigationMethod,
): Promise<unknown> {
  if (method === "goto") return page.goto("https://example.test/destination");
  if (method === "reload") return page.reload();

  session.historyEntries = [
    historyEntry(1, "https://example.test/first"),
    historyEntry(2, "https://example.test/second"),
  ];
  if (method === "goBack") {
    session.historyIndex = 1;
    session.currentUrl = session.historyEntries[1]!.url;
    return page.goBack();
  }

  session.historyIndex = 0;
  session.currentUrl = session.historyEntries[0]!.url;
  return page.goForward();
}

describe("Page navigation responses", () => {
  it("captures a goto response that arrives before Page.navigate resolves", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = {
      finalUrl: "https://example.test/final",
      status: 404,
    };
    const page = createPage(session);

    const response = await page.goto("https://example.test/redirect");

    expect(response).not.toBeNull();
    expect(response!.url()).toBe("https://example.test/final");
    expect(response!.status()).toBe(404);
    expect(response!.ok()).toBe(false);
    await expect(response!.finished()).resolves.toBeNull();
  });

  it("captures a buffered goto response when Page.navigate omits its loader id", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = {
      finalUrl: "https://example.test/final-without-loader",
      omitLoaderId: true,
    };
    const page = createPage(session);

    const response = await page.goto("https://example.test/no-loader");

    expect(response).not.toBeNull();
    expect(response!.url()).toBe("https://example.test/final-without-loader");
    expect(response!.status()).toBe(200);
    await expect(response!.finished()).resolves.toBeNull();
  });

  it.each(["net::ERR_ABORTED", undefined])(
    "reports a direct download even when Chrome returns %s",
    async (navigationError) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = { isDownload: true, navigationError };
      const page = createPage(session);

      await expect(page.goto("https://example.test/download", { timeout: 100 })).rejects.toThrow(
        "Download is starting",
      );
      expect(session.committedUrls).toHaveLength(0);
    },
  );

  it("captures reload responses with the default options", async () => {
    const session = new NavigationCDPSession();
    const page = createPage(session);

    const response = await page.reload();

    expect(response).not.toBeNull();
    expect(response!.url()).toBe("https://example.test/current");
    expect(session.callsFor("Page.reload")).toStrictEqual([
      {
        method: "Page.reload",
        params: { ignoreCache: false },
      },
    ]);
  });

  it("matches a cache-bypassing reload after a preceding navigation", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = { precedingUrl: "https://example.test/preceding" };
    const page = createPage(session);

    await expect(page.reload({ ignoreCache: true })).resolves.not.toBeNull();
  });

  it("keeps the response alive when loading finishes after navigation returns", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = { finishAfterLifecycle: true };
    const page = createPage(session);

    const response = await page.goto("https://example.test/slow-body");

    expect(response).not.toBeNull();
    await expect(response!.finished()).resolves.toBeNull();
  });

  it("captures back and forward responses with the default options", async () => {
    const session = new NavigationCDPSession();
    session.historyEntries = [
      historyEntry(1, "https://example.test/first"),
      historyEntry(2, "https://example.test/second"),
    ];
    session.historyIndex = 1;
    session.currentUrl = session.historyEntries[1]!.url;
    const page = createPage(session);

    const backResponse = await page.goBack();
    const forwardResponse = await page.goForward();

    expect(backResponse?.url()).toBe("https://example.test/first");
    expect(forwardResponse?.url()).toBe("https://example.test/second");
    expect(session.callsFor("Page.navigateToHistoryEntry")).toStrictEqual([
      { method: "Page.navigateToHistoryEntry", params: { entryId: 1 } },
      { method: "Page.navigateToHistoryEntry", params: { entryId: 2 } },
    ]);
  });

  it("returns null when history traversal has nowhere to go", async () => {
    const session = new NavigationCDPSession();
    session.historyEntries = [historyEntry(1, "https://example.test/only")];
    session.historyIndex = 0;
    const page = createPage(session);

    await expect(page.goBack()).resolves.toBeNull();
    await expect(page.goForward()).resolves.toBeNull();
    expect(session.callsFor("Page.navigateToHistoryEntry")).toHaveLength(0);
  });

  it.each(["goBack", "goForward"] as const)(
    "completes %s when a cached document restores its original loader",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = { restoredLoaderId: "cached-loader" };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).resolves.toBeNull();
      expect(session.committedUrls).toHaveLength(1);
    },
  );

  it.each(["goBack", "goForward"] as const)(
    "rejects interrupted %s even when a cached document restores",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        restoredLoaderId: "cached-loader",
        replacementUrl: "https://example.test/replacement",
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).rejects.toThrow(
        "Navigation was interrupted by another navigation",
      );
    },
  );

  it("does not accept a cached document restore as a goto commit", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = { restoredLoaderId: "cached-loader" };
    const page = createPage(session);

    await expect(page.goto("https://example.test/destination", { timeout: 50 })).rejects.toThrow(
      "Navigation start timed out",
    );
  });

  it.each(["data:text/html,<p>inline</p>", "about:blank"])(
    "returns null for the non-network navigation %s",
    async (url) => {
      const session = new NavigationCDPSession();
      const page = createPage(session);

      await expect(page.goto(url)).resolves.toBeNull();
    },
  );

  it("returns null for a same-document navigation without a document response", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = { emitResponse: false, sameDocument: true };
    const page = createPage(session);

    await expect(page.goto("https://example.test/current#details")).resolves.toBeNull();
  });

  it.each(["goBack", "goForward"] as const)(
    "completes a same-document %s after a preceding navigation",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        sameDocument: true,
        emitResponse: false,
        precedingUrl: "https://example.test/preceding",
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).resolves.toBeNull();
      expect(session.committedUrls).toHaveLength(0);
    },
  );

  it.each(["scriptInitiated", "metaTagRefresh", "httpHeaderRefresh"] as const)(
    "follows a %s redirect requested after the commanded document commits",
    async (followupReason) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        followupUrl: "https://example.test/followup",
        followupReason,
      };
      const page = createPage(session);

      const response = await page.goto("https://example.test/destination");

      expect(response?.url()).toBe("https://example.test/destination");
      expect(session.committedUrls).toStrictEqual([
        "https://example.test/destination",
        "https://example.test/followup",
      ]);
    },
  );

  it("tracks the latest document when both commits precede the goto reply", async () => {
    const session = new NavigationCDPSession();
    const followupUrl = "https://example.test/dashboard";
    session.navigationOptions = { commitBeforeReply: true, followupUrl };
    const page = createPage(session);
    const idle = vi.spyOn(page.networkManager, "waitForIdle").mockReturnValue({
      promise: Promise.resolve(),
      dispose: () => {},
    });

    const response = await page.goto("https://example.test/login", { waitUntil: "networkidle" });

    expect(response?.url()).toBe("https://example.test/login");
    expect(page.url()).toBe(followupUrl);
    const filter = idle.mock.calls[0]![0].filter!;
    expect(filter({ loaderId: "loader-1-followup" } as never)).toBe(true);
    expect(filter({ loaderId: "loader-1" } as never)).toBe(false);
  });

  it.each(["goBack", "goForward"] as const)(
    "preserves the URL of a follow-up that commits before %s replies",
    async (method) => {
      const session = new NavigationCDPSession();
      const followupUrl = "https://example.test/dashboard";
      session.navigationOptions = { commitBeforeReply: true, followupUrl };
      const page = createPage(session);

      await runNavigation(page, session, method);
      expect(page.url()).toBe(followupUrl);
    },
  );

  describe.each(navigationMethods)("%s after the commanded document commits", (method) => {
    it.each(["anchorClick", "formSubmissionGet", "formSubmissionPost"] as const)(
      "follows a replacement caused by %s",
      async (followupReason) => {
        const session = new NavigationCDPSession();
        session.navigationOptions = {
          followupUrl: "https://example.test/replacement",
          followupReason,
        };
        const page = createPage(session);

        await expect(runNavigation(page, session, method)).resolves.not.toBeNull();
        expect(page.url()).toBe("https://example.test/replacement");
      },
    );
  });

  it.each(["anchorClick", "formSubmissionGet", "formSubmissionPost"] as const)(
    "does not reject a %s request that never replaces the document",
    async (followupReason) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        followupUrl: "https://example.test/download",
        followupReason,
        skipFollowupCommit: true,
      };
      const page = createPage(session);

      const response = await page.goto("https://example.test/destination");

      expect(response?.url()).toBe("https://example.test/destination");
      expect(session.committedUrls).toStrictEqual(["https://example.test/destination"]);
    },
  );

  it.each(["newTab", "newWindow", "download"] as const)(
    "follows a current-tab replacement without a reported reason after a %s request",
    async (disposition) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        unrelatedRequestDisposition: disposition,
        followupUrl: "https://example.test/replacement",
        followupRequested: false,
      };
      const page = createPage(session);

      const response = await page.goto("https://example.test/destination");
      expect(response?.url()).toBe("https://example.test/destination");
      expect(session.committedUrls.at(-1)).toBe("https://example.test/replacement");
    },
  );

  it.each(["newTab", "newWindow", "download"] as const)(
    "completes the commanded navigation despite a %s request",
    async (disposition) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = { unrelatedRequestDisposition: disposition };
      const page = createPage(session);

      const response = await page.goto("https://example.test/destination");

      expect(response?.url()).toBe("https://example.test/destination");
      expect(session.committedUrls).toStrictEqual(["https://example.test/destination"]);
    },
  );

  it.each(["newTab", "newWindow", "download"] as const)(
    "preserves a current-tab follow-up requested before a %s request",
    async (disposition) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        followupUrl: "https://example.test/followup",
        unrelatedRequestDisposition: disposition,
      };
      const page = createPage(session);

      await expect(page.goto("https://example.test/destination")).resolves.not.toBeNull();
      expect(session.committedUrls).toStrictEqual([
        "https://example.test/destination",
        "https://example.test/followup",
      ]);
    },
  );

  it.each(navigationMethods)(
    "does not treat a preceding navigation as an interruption of %s",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = { precedingUrl: "https://example.test/preceding" };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).resolves.not.toBeNull();
      expect(session.committedUrls).toHaveLength(1);
    },
  );

  it.each(["commandAfterReply", "allAfterReply"] as const)(
    "waits for the commanded start before judging an earlier navigation (%s)",
    async (startTiming) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        precedingUrl: "https://example.test/preceding",
        startTiming,
      };
      const page = createPage(session);

      const response = await page.goto("https://example.test/destination");

      expect(response?.url()).toBe("https://example.test/destination");
      expect(session.committedUrls).toStrictEqual(["https://example.test/destination"]);
    },
  );

  it.each(["commandAfterReply", "allAfterReply"] as const)(
    "rejects a later replacement after the commanded start arrives late (%s)",
    async (startTiming) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        precedingUrl: "https://example.test/preceding",
        replacementUrl: "https://example.test/replacement",
        skipCommandedCommit: true,
        startTiming,
      };
      const page = createPage(session);

      await expect(
        page.goto("https://example.test/destination", { timeout: 1_000 }),
      ).rejects.toThrow("Navigation was interrupted by another navigation");
      expect(session.startedUrls).toStrictEqual([
        "https://example.test/preceding",
        "https://example.test/destination",
        "https://example.test/replacement",
      ]);
      expect(session.committedUrls).not.toContain("https://example.test/destination");
    },
  );

  it.each(["commandAfterReply", "allAfterReply"] as const)(
    "reports a browser navigation failure without waiting for a delayed start (%s)",
    async (startTiming) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        precedingUrl: "https://example.test/preceding",
        navigationError: "net::ERR_ABORTED",
        skipCommandedCommit: true,
        startTiming,
      };
      const page = createPage(session);

      await expect(page.goto("https://example.test/destination")).rejects.toThrow(
        "net::ERR_ABORTED",
      );
      expect(session.startedUrls).not.toContain("https://example.test/destination");
    },
  );

  it("accepts the commanded commit when its start event is missing", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = {
      precedingUrl: "https://example.test/preceding",
      omitCommandedStart: true,
    };
    const page = createPage(session);

    const response = await page.goto("https://example.test/destination");

    expect(response?.url()).toBe("https://example.test/destination");
    expect(session.committedUrls).toStrictEqual(["https://example.test/destination"]);
  });

  it("times out instead of accepting a replacement when the commanded start is missing", async () => {
    const session = new NavigationCDPSession();
    session.navigationOptions = {
      replacementUrl: "https://example.test/replacement",
      omitCommandedStart: true,
      skipCommandedCommit: true,
    };
    const page = createPage(session);

    await expect(page.goto("https://example.test/destination", { timeout: 100 })).rejects.toThrow(
      TimeoutError,
    );
    expect(session.committedUrls).toStrictEqual(["https://example.test/replacement"]);
  });

  it.each(navigationMethods)(
    "does not adopt a preceding commit before %s starts",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        precedingUrl: "https://example.test/preceding",
        precedingCommit: true,
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).resolves.not.toBeNull();
      expect(session.committedUrls).toHaveLength(2);
    },
  );

  it.each(navigationMethods)(
    "rejects a later replacement of %s even when an earlier navigation exists",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        precedingUrl: "https://example.test/preceding",
        replacementUrl: "https://example.test/replacement",
        skipCommandedCommit: true,
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).rejects.toThrow(
        "Navigation was interrupted by another navigation",
      );
    },
  );

  it.each(navigationMethods)(
    "ignores a preceding commit whose start predates the %s watcher",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        precedingUrl: "https://example.test/preceding",
        precedingCommit: true,
        precedingStartUnobserved: true,
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).resolves.not.toBeNull();
    },
  );

  it.each(navigationMethods)(
    "rejects when %s is replaced without ever committing",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        replacementUrl: "https://example.test/replacement",
        skipCommandedCommit: true,
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).rejects.toThrow(
        "Navigation was interrupted by another navigation",
      );
    },
  );

  it.each([false, true])(
    "rejects an aborted goto without a loader id (history rewrite: %s)",
    async (historyRewriteBeforeCommit) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        emitResponse: false,
        omitLoaderId: true,
        navigationError: "net::ERR_ABORTED",
        replacementUrl: "https://example.test/replacement",
        skipCommandedCommit: true,
        historyRewriteBeforeCommit,
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, "goto")).rejects.toThrow("net::ERR_ABORTED");
    },
  );

  it.each(navigationMethods)(
    "rejects when %s is replaced before its commanded document commits",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = {
        replacementUrl: "https://example.test/replacement",
      };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).rejects.toThrow(
        "Navigation was interrupted by another navigation",
      );
    },
  );

  it.each(navigationMethods)(
    "does not take outgoing-document history updates for %s",
    async (method) => {
      const session = new NavigationCDPSession();
      session.navigationOptions = { historyRewriteBeforeCommit: true };
      const page = createPage(session);

      await expect(runNavigation(page, session, method)).resolves.not.toBeUndefined();
      expect(session.committedUrls).toHaveLength(1);
    },
  );
});
