import type { Protocol } from "devtools-protocol";
import type { LoadState } from "@browserbasehq/stagehand-protocol/types";
import type { CDPSessionLike } from "./cdp.js";
import type { NetworkManager } from "./networkManager.js";
import type { Page } from "./page.js";
import { TimeoutError } from "../errors.js";
import {
  DEFAULT_IDLE_WAIT,
  IGNORED_RESOURCE_TYPES,
  type NetworkRequestInfo,
  WaitForIdleHandle,
} from "../types/private/network.js";

export class LifecycleWatcher {
  readonly page: Page;
  readonly mainSession: CDPSessionLike;
  readonly networkManager: NetworkManager;
  readonly waitUntil: LoadState;
  readonly timeout: number;
  readonly startTime: number;
  readonly navigationCommandId: number | undefined;
  currentLoaderId: string | undefined;
  idleStartTime: number;

  cleanupCallbacks: Array<() => void> = [];
  idleHandle: WaitForIdleHandle | null = null;

  abortReject: ((error: Error) => void) | null = null;
  abortPromise: Promise<never>;
  abortError: Error | null = null;
  disposed = false;

  expectedLoaderId: string | undefined;
  commandedLoaderId: string | undefined;
  commandedLoaderCommitted = false;
  commandedHistoryNavigation = false;
  expectLoaderFromNavigationStart = false;
  expectedNavigationType: "reload" | "history" | undefined;
  commandResponsePending = true;
  rendererNavigationReason: Protocol.Page.ClientNavigationReason | undefined;
  navigationEventSequence = 0;
  readonly crossDocumentStarts = new Map<string, number>();
  readonly loaderCommits = new Map<string, number>();
  readonly allowedFollowupLoaders = new Set<string>();
  pendingFollowupNavigation = false;
  navigationStarted = false;
  sameDocumentNavigation = false;
  resolveNavigationStart!: (sameDocument: boolean) => void;
  navigationStartPromise!: Promise<boolean>;

  constructor(params: {
    page: Page;
    mainSession: CDPSessionLike;
    networkManager: NetworkManager;
    waitUntil: LoadState;
    timeout: number;
    navigationCommandId?: number;
  }) {
    this.page = params.page;
    this.mainSession = params.mainSession;
    this.networkManager = params.networkManager;
    this.waitUntil = params.waitUntil;
    this.timeout = params.timeout;
    this.startTime = Date.now();
    this.navigationCommandId = params.navigationCommandId;
    this.idleStartTime = this.startTime;

    this.abortPromise = new Promise<never>((_, reject) => {
      this.abortReject = reject;
    });
    // Interruption can arrive before the navigation command replies and wait() starts.
    void this.abortPromise.catch(() => {});
    this.resetNavigationStart();

    if (this.navigationCommandId === undefined) {
      const loaderId = this.page.registry.frames.get(this.page.mainFrameId())?.lastSeen?.loaderId;
      this.setExpectedLoaderId(loaderId);
      if (loaderId) this.idleStartTime = 0;
      this.resolveNavigationStart(false);
    }

    this.installSessionListeners();
  }

  public setExpectedLoaderId(loaderId: string | undefined): void {
    this.commandResponsePending = false;
    if (!loaderId) return;
    this.setCommandedLoaderId(loaderId);
  }

  public expectNavigationWithoutKnownLoader(navigationType: "reload" | "history"): void {
    this.commandResponsePending = false;
    this.expectedNavigationType = navigationType;
    this.expectLoaderFromNavigationStart = true;
  }

  private setCommandedLoaderId(loaderId: string): void {
    this.commandedLoaderId = loaderId;
    this.commandedLoaderCommitted = false;
    this.expectLoaderFromNavigationStart = false;
    this.expectedLoaderId = loaderId;
    this.currentLoaderId = loaderId;
    this.idleStartTime = Date.now();

    if (this.navigationStarted && this.sameDocumentNavigation) {
      this.resetNavigationStart();
    }

    const commitSequence = this.loaderCommits.get(loaderId);
    this.abortIfInterrupted(commitSequence);
    if (commitSequence !== undefined) {
      this.commandedLoaderCommitted = true;
      this.rendererNavigationReason = undefined;
      this.resolveNavigationStart(false);
    }
  }

  public async wait(): Promise<void> {
    const deadline = Date.now() + this.timeout;

    try {
      if (this.abortError) throw this.abortError;
      const sameDocument = await this.awaitNavigationStart(deadline);
      if (sameDocument) return;

      if (this.waitUntil === "domcontentloaded") {
        await this.waitForMainLoadState("domcontentloaded", deadline);
        return;
      }

      while (true) {
        await this.waitForMainLoadState("load", deadline);

        if (this.waitUntil !== "networkidle") break;

        try {
          await this.awaitWithAbort(this.waitForNetworkIdle(deadline));
          break;
        } catch (error) {
          if (this.shouldRestartAfterFollowup(error)) {
            continue;
          }
          throw error;
        }
      }
    } finally {
      this.dispose();
    }

    if (this.abortError) throw this.abortError;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.idleHandle) {
      void this.idleHandle.promise.catch(() => {});
      this.idleHandle.dispose();
      this.idleHandle = null;
    }

    for (const fn of this.cleanupCallbacks) {
      try {
        fn();
      } catch {}
    }
    this.cleanupCallbacks = [];
    this.abortReject = null;
  }

  installSessionListeners(): void {
    const onFrameRequestedNavigation = (evt: Protocol.Page.FrameRequestedNavigationEvent) => {
      if (evt?.frameId !== this.page.mainFrameId()) return;
      // Requests targeting another tab, window, or a download cannot explain this frame's next start.
      if (evt.disposition !== "currentTab") return;
      this.rendererNavigationReason = evt.reason;
    };

    const onFrameStartedNavigating = (evt: Protocol.Page.FrameStartedNavigatingEvent) => {
      if (evt?.frameId !== this.page.mainFrameId()) return;
      if (this.isSuperseded()) {
        this.triggerAbort(new Error("Navigation was superseded by a new request"));
        return;
      }

      const requestReason = this.rendererNavigationReason;
      this.rendererNavigationReason = undefined;
      const matchesCommandType =
        this.expectedNavigationType === "reload"
          ? evt.navigationType === "reload" || evt.navigationType === "reloadBypassingCache"
          : evt.navigationType === "historyDifferentDocument" ||
            evt.navigationType === "historySameDocument";

      if (evt.navigationType === "sameDocument" || evt.navigationType === "historySameDocument") {
        if (this.expectLoaderFromNavigationStart && matchesCommandType && !requestReason) {
          this.expectLoaderFromNavigationStart = false;
        }
        return;
      }
      if (this.navigationCommandId === undefined) return;

      const loaderId = evt.loaderId;
      if (!loaderId) return;
      const sequence = ++this.navigationEventSequence;
      if (!this.crossDocumentStarts.has(loaderId)) {
        this.crossDocumentStarts.set(loaderId, sequence);
      }

      if (this.expectLoaderFromNavigationStart && matchesCommandType && !this.commandedLoaderId) {
        this.commandedHistoryNavigation = evt.navigationType === "historyDifferentDocument";
        this.setCommandedLoaderId(loaderId);
      }

      if (!this.commandedLoaderId || loaderId === this.commandedLoaderId) return;
      if (!this.commandedLoaderCommitted) {
        this.abortIfInterrupted();
        return;
      }

      if (
        requestReason === "scriptInitiated" ||
        requestReason === "metaTagRefresh" ||
        requestReason === "httpHeaderRefresh"
      ) {
        this.allowedFollowupLoaders.add(loaderId);
      }
      // A link or form can produce a download without replacing the document.
      // Classify other follow-ups as interruptions only if their document commits.
    };

    const onFrameNavigated = (evt: Protocol.Page.FrameNavigatedEvent) => {
      if (!evt?.frame?.id) return;

      const mainFrameId = this.page.mainFrameId();
      if (evt.frame.id !== mainFrameId) return;

      const loaderId = evt.frame.loaderId;
      if (!loaderId) return;
      const commitSequence = ++this.navigationEventSequence;
      if (!this.loaderCommits.has(loaderId)) {
        this.loaderCommits.set(loaderId, commitSequence);
      }
      if (this.isSuperseded()) {
        this.triggerAbort(new Error("Navigation was superseded by a new request"));
        return;
      }

      if (this.navigationCommandId === undefined) {
        this.resolveNavigationStart(false);
        if (!this.expectedLoaderId) {
          this.expectedLoaderId = loaderId;
          this.currentLoaderId = loaderId;
          this.idleStartTime = Date.now();
        } else if (loaderId !== this.expectedLoaderId) {
          this.adoptNewMainLoader(loaderId);
        }
        return;
      }

      if (!this.commandedLoaderId) {
        // Events from an earlier navigation can arrive while the command is
        // starting, even if their start predates this watcher. Wait for the
        // command's reply or matching reload/history start before choosing a loader.
        if (this.commandResponsePending || this.expectLoaderFromNavigationStart) return;
        this.setCommandedLoaderId(loaderId);
      }

      if (!this.commandedLoaderId) return;

      // A cached history entry commits with its original document's loader, not
      // the provisional loader from frameStartedNavigating. Keep the commanded
      // loader for interruption checks and use the restored loader for load waits.
      const restoresCommandedHistory =
        this.commandedHistoryNavigation &&
        !this.commandedLoaderCommitted &&
        evt.type === "BackForwardCacheRestore";
      if (loaderId === this.commandedLoaderId || restoresCommandedHistory) {
        this.commandedLoaderCommitted = true;
        this.rendererNavigationReason = undefined;
        this.expectedLoaderId = loaderId;
        this.currentLoaderId = loaderId;
        this.idleStartTime = Date.now();
        this.abortIfInterrupted(commitSequence);
        this.resolveNavigationStart(false);
        return;
      }

      if (!this.commandedLoaderCommitted) return;
      if (this.abortError) return;

      const startWasObserved = this.crossDocumentStarts.has(loaderId);
      if (startWasObserved && !this.allowedFollowupLoaders.has(loaderId)) {
        this.triggerAbort(new Error("Navigation was interrupted by another navigation"));
        return;
      }
      this.allowedFollowupLoaders.delete(loaderId);
      this.adoptNewMainLoader(loaderId);
    };

    const onFrameDetached = (evt: Protocol.Page.FrameDetachedEvent) => {
      if (!evt?.frameId) return;
      const mainFrameId = this.page.mainFrameId();
      if (evt.frameId !== mainFrameId) return;
      if (evt.reason === "swap") return;
      this.triggerAbort(new Error("Main frame was detached"));
    };

    const onNavigatedWithinDocument = (evt: Protocol.Page.NavigatedWithinDocumentEvent) => {
      if (evt?.frameId !== this.page.mainFrameId()) return;
      if (this.isSuperseded()) {
        this.triggerAbort(new Error("Navigation was superseded by a new request"));
        return;
      }
      if (this.commandedLoaderId || this.expectLoaderFromNavigationStart) return;
      this.resolveNavigationStart(true);
    };

    this.mainSession.on("Page.frameRequestedNavigation", onFrameRequestedNavigation);
    this.cleanupCallbacks.push(() => {
      this.mainSession.off("Page.frameRequestedNavigation", onFrameRequestedNavigation);
    });

    this.mainSession.on("Page.frameStartedNavigating", onFrameStartedNavigating);
    this.cleanupCallbacks.push(() => {
      this.mainSession.off("Page.frameStartedNavigating", onFrameStartedNavigating);
    });

    this.mainSession.on("Page.frameNavigated", onFrameNavigated);
    this.cleanupCallbacks.push(() => {
      this.mainSession.off("Page.frameNavigated", onFrameNavigated);
    });

    this.mainSession.on("Page.frameDetached", onFrameDetached);
    this.cleanupCallbacks.push(() => {
      this.mainSession.off("Page.frameDetached", onFrameDetached);
    });

    this.mainSession.on("Page.navigatedWithinDocument", onNavigatedWithinDocument);
    this.cleanupCallbacks.push(() => {
      this.mainSession.off("Page.navigatedWithinDocument", onNavigatedWithinDocument);
    });
  }

  async awaitNavigationStart(deadline: number): Promise<boolean> {
    if (this.navigationStarted) return this.sameDocumentNavigation;

    const remaining = this.timeRemaining(deadline);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new TimeoutError("Navigation start", this.timeout));
      }, remaining);
    });

    try {
      return await this.awaitWithAbort(Promise.race([this.navigationStartPromise, timeoutPromise]));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async waitForMainLoadState(state: LoadState, deadline: number): Promise<void> {
    try {
      await this.awaitWithAbort(
        this.page.waitForMainLoadState(state, this.timeRemaining(deadline)),
      );
    } catch (error) {
      if (error instanceof TimeoutError && !this.abortError) {
        throw new TimeoutError(state, this.timeout);
      }
      throw error;
    }
  }

  timeRemaining(deadline: number): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new TimeoutError("Lifecycle wait", this.timeout);
    }
    return remaining;
  }

  async awaitWithAbort<T>(operation: Promise<T>): Promise<T> {
    try {
      return await Promise.race([operation, this.abortPromise]);
    } catch (error) {
      if (this.abortError) throw this.abortError;
      throw error;
    }
  }

  isSuperseded(): boolean {
    return (
      this.navigationCommandId !== undefined &&
      !this.page.isCurrentNavigationCommand(this.navigationCommandId)
    );
  }

  triggerAbort(error: Error): void {
    if (this.abortError) return;
    this.abortError = error;
    if (this.abortReject) {
      this.abortReject(error);
      this.abortReject = null;
    }
  }

  private resetNavigationStart(): void {
    this.navigationStarted = false;
    this.sameDocumentNavigation = false;
    this.navigationStartPromise = new Promise<boolean>((resolve) => {
      this.resolveNavigationStart = (sameDocument) => {
        if (this.navigationStarted) return;
        this.navigationStarted = true;
        this.sameDocumentNavigation = sameDocument;
        resolve(sameDocument);
      };
    });
  }

  private abortIfInterrupted(commandedCommitSequence?: number): void {
    const commandedLoaderId = this.commandedLoaderId;
    if (!commandedLoaderId) return;
    const commandedStartSequence = this.crossDocumentStarts.get(commandedLoaderId);
    // Until the commanded start is known, recorded starts cannot be classified
    // as earlier or later than the command.
    if (commandedStartSequence === undefined) return;

    for (const [loaderId, startSequence] of this.crossDocumentStarts) {
      if (loaderId === commandedLoaderId) continue;
      // A command replaces earlier navigations; only a later start can interrupt it.
      if (startSequence < commandedStartSequence) {
        continue;
      }
      if (commandedCommitSequence !== undefined && startSequence > commandedCommitSequence) {
        continue;
      }
      this.triggerAbort(new Error("Navigation was interrupted by another navigation"));
      return;
    }
  }

  waitForNetworkIdle(deadline: number): Promise<void> {
    this.pendingFollowupNavigation = false;
    const remaining = this.timeRemaining(deadline);
    const idleWindow = Math.min(DEFAULT_IDLE_WAIT, remaining);
    this.idleHandle = this.networkManager.waitForIdle({
      startTime: this.idleStartTime,
      timeout: remaining,
      totalBudgetMs: this.timeout,
      idleTimeMs: idleWindow,
      filter: this.buildIdleFilter(),
    });

    return this.idleHandle.promise.catch((error) => {
      if (this.abortError) throw this.abortError;
      throw error;
    });
  }

  shouldRestartAfterFollowup(error: unknown): boolean {
    if (!this.pendingFollowupNavigation) return false;
    if (!(error instanceof Error)) return false;
    if (error.message !== "waitForIdle disposed") return false;
    this.pendingFollowupNavigation = false;
    return true;
  }

  adoptNewMainLoader(loaderId: string): void {
    this.expectedLoaderId = loaderId;
    this.currentLoaderId = loaderId;
    this.idleStartTime = Date.now();
    if (this.waitUntil !== "networkidle") return;

    this.pendingFollowupNavigation = true;

    if (this.idleHandle) {
      const handle = this.idleHandle;
      this.idleHandle = null;
      void handle.promise.catch(() => {});
      handle.dispose();
    }
  }

  buildIdleFilter(): (info: NetworkRequestInfo) => boolean {
    const loaderId = this.currentLoaderId;
    const mainFrameId = this.page.mainFrameId();

    return (info: NetworkRequestInfo) => {
      if (IGNORED_RESOURCE_TYPES.has(info.resourceType)) return false;

      // Loaderless requests, such as Web Worker scripts, never finish on the page session.
      if (loaderId) {
        return info.loaderId === loaderId;
      }

      if (!info.loaderId && info.frameId) {
        return info.frameId === mainFrameId;
      }

      return true;
    };
  }
}
