import type { Protocol } from "devtools-protocol";
import type { CDPSessionLike } from "./cdp.js";
import { TimeoutError } from "../errors.js";
import { SessionNetworkCapture } from "./sessionNetworkCapture.js";
import type { Page } from "./page.js";
import type { RequestDescriptor } from "@browserbasehq/stagehand-protocol/types";
import { Response } from "./response.js";
import { requestDescriptorFromEvent, requestDescriptorFromResponse } from "./request.js";
import {
  DEFAULT_IDLE_WAIT,
  IGNORED_RESOURCE_TYPES,
  type DocumentIdentity,
  type PendingDocumentCompletion,
  type TrackedRequestEvent,
  type TrackedSession,
  NetworkObserver,
  NetworkRequestInfo,
  WaitForIdleHandle,
  WaitForIdleOptions,
} from "../types/private/network.js";

// Bounds request metadata kept for requests that never receive headers.
const MAX_TRACKED_REQUEST_EVENTS = 5_000;

export class NetworkManager {
  private readonly pendingResponses = new Map<Response, Protocol.Network.ResourceType>();

  private readonly pendingDocumentCompletions = new Map<string, PendingDocumentCompletion>();

  // In-flight requestWillBeSent events, kept until headers arrive so the
  // response can report its request. Redirect hops replace the earlier hop.
  private readonly requestEvents = new Map<string, TrackedRequestEvent>();

  constructor(private readonly page: Page) {}

  readonly sessions = new Map<string, TrackedSession>();

  readonly observers = new Set<NetworkObserver>();

  readonly requests = new Map<string, NetworkRequestInfo>();

  readonly documentRequestsByFrame = new Map<string, string>();

  public trackSession(
    session: CDPSessionLike,
    pendingCapture?: SessionNetworkCapture,
    childMainFrameId?: string,
  ): void {
    if (pendingCapture && pendingCapture.session !== session) {
      throw new Error("Network capture belongs to a different session");
    }
    const sid = this.sessionKey(session);
    const existing = this.sessions.get(sid);
    if (existing) {
      if (pendingCapture && existing.capture !== pendingCapture) {
        throw new Error("Network session already has a different capture");
      }
      if (childMainFrameId) existing.childMainFrameId = childMainFrameId;
      return;
    }

    const unfinishedRequests = new Map<string, NetworkRequestInfo>();
    const onRequest = (evt: Protocol.Network.RequestWillBeSentEvent, receivedAt: number) => {
      if (!evt || !evt.requestId) return;

      const info: NetworkRequestInfo = {
        sessionId: sid,
        requestId: evt.requestId,
        requestKey: this.requestKey(sid, evt.requestId),
        frameId: evt.frameId ?? undefined,
        loaderId: evt.loaderId ?? undefined,
        url: evt.request?.url,
        timestamp: receivedAt,
        resourceType: evt.type,
        documentRequest: evt.type === "Document",
      };

      unfinishedRequests.set(evt.requestId, info);
      this.requests.set(info.requestKey, info);
      if (info.documentRequest && info.frameId) {
        this.documentRequestsByFrame.set(info.frameId, info.requestKey);
      }

      this.trackRequestEvent(info.requestKey, { sessionId: sid, event: evt });
      this.emitRequest(evt, session);
      this.emitStart(info);
      const completion = info.documentRequest ? this.findDocumentCompletion(info) : undefined;
      if (completion) {
        unfinishedRequests.delete(info.requestId);
        this.takeIdleRequest(session, info.requestId, receivedAt);
        if (completion.error) this.emitFailure(info);
        else this.emitFinish(info);
      }
    };

    const completeRequest = (requestId: string, receivedAt: number, error: Error | null) => {
      this.finishResponse(session, requestId, error);
      unfinishedRequests.delete(requestId);
      const info = this.takeIdleRequest(session, requestId, receivedAt);
      this.sessions.get(info.sessionId)?.unfinishedRequests.delete(requestId);
      this.requestEvents.delete(this.requestKey(sid, requestId));
      this.requestEvents.delete(info.requestKey);
      if (error) this.emitFailure(info);
      else this.emitFinish(info);
    };

    const onResponse = (evt: Protocol.Network.ResponseReceivedEvent, receivedAt: number) => {
      if (!evt?.requestId) return;
      this.emitResponse(evt, session);
      this.requestEvents.delete(this.requestKey(sid, evt.requestId));
      const url = evt.response?.url ?? "";
      if (url.startsWith("data:")) {
        unfinishedRequests.delete(evt.requestId);
        this.emitFinish(this.takeIdleRequest(session, evt.requestId, receivedAt));
      }
    };

    const onFrameStopped = (evt: Protocol.Page.FrameStoppedLoadingEvent, receivedAt: number) => {
      if (!evt?.frameId) return;
      const key = this.documentRequestsByFrame.get(evt.frameId);
      if (!key) return;
      const stored = this.requests.get(key);
      if (!stored) {
        this.documentRequestsByFrame.delete(evt.frameId);
        return;
      }
      this.removeIdleRequest(stored);
      this.emitFinish({ ...stored, timestamp: receivedAt });
    };

    const onFrameNavigated = (evt: Protocol.Page.FrameNavigatedEvent) => {
      if (!evt?.frame) return;
      const { id, loaderId } = evt.frame;
      // Chrome sends no loadingFinished/loadingFailed for requests of the replaced document.
      for (const [key, { event }] of this.requestEvents) {
        if (event.frameId === id && event.loaderId && event.loaderId !== loaderId) {
          this.requestEvents.delete(key);
        }
      }
      for (const info of this.requests.values()) {
        if (info.frameId !== id || !info.loaderId || info.loaderId === loaderId) continue;
        const owner = this.sessions.get(info.sessionId);
        owner?.unfinishedRequests.delete(info.requestId);
        if (owner) this.failReplacedResponses(owner.session, info.requestId);
        this.removeIdleRequest(info);
        this.emitFailure(info);
      }
    };

    const capture = pendingCapture ?? new SessionNetworkCapture(session);
    this.sessions.set(sid, {
      session,
      capture,
      childMainFrameId,
      unfinishedRequests,
      detach: () => capture.dispose(),
    });
    try {
      capture.attach({
        "Network.requestWillBeSent": onRequest,
        "Network.loadingFinished": (event, receivedAt) => {
          if (event?.requestId) completeRequest(event.requestId, receivedAt, null);
        },
        "Network.loadingFailed": (event, receivedAt) => {
          if (!event?.requestId) return;
          const error = new Error(event.errorText || "Navigation request failed");
          completeRequest(event.requestId, receivedAt, error);
        },
        "Network.requestServedFromCache": (event, receivedAt) => {
          if (event?.requestId) {
            this.emitFinish(this.takeIdleRequest(session, event.requestId, receivedAt));
          }
        },
        "Network.responseReceived": onResponse,
        "Page.frameStoppedLoading": onFrameStopped,
        "Page.frameNavigated": onFrameNavigated,
      });
    } catch (error) {
      this.untrackSession(sid);
      throw error;
    }

    if (!pendingCapture) {
      void session.send("Network.enable").catch(() => {});
      void session.send("Page.enable").catch(() => {});
    }
  }

  public untrackSession(rawSessionId: string | undefined): void {
    const sid = rawSessionId ?? "__main__";
    const entry = this.sessions.get(sid);
    if (!entry) return;
    entry.detach();
    this.disposeResponsesForSession(entry.session, entry.childMainFrameId);
    this.sessions.delete(sid);
    for (const [key, completion] of this.pendingDocumentCompletions) {
      if (completion.session === entry.session) this.pendingDocumentCompletions.delete(key);
    }
    for (const [key, tracked] of this.requestEvents) {
      if (tracked.sessionId === sid) this.requestEvents.delete(key);
    }

    for (const info of this.requests.values()) {
      if (
        info.sessionId !== sid &&
        !(entry.childMainFrameId && info.documentRequest && info.frameId === entry.childMainFrameId)
      )
        continue;
      this.removeIdleRequest(info);
    }
  }

  public addObserver(observer: NetworkObserver): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  public waitForIdle(options: WaitForIdleOptions): WaitForIdleHandle {
    const startTime = options.startTime ?? Date.now();
    const idleTimeMs = options.idleTimeMs ?? DEFAULT_IDLE_WAIT;
    const timeout = options.timeout;
    const remainingBudgetMs = Number.isFinite(timeout) ? timeout : undefined;
    const originalBudgetMs = Number.isFinite(options.totalBudgetMs ?? NaN)
      ? (options.totalBudgetMs as number)
      : remainingBudgetMs;

    const filter =
      options.filter ??
      ((info: NetworkRequestInfo) => {
        return !IGNORED_RESOURCE_TYPES.has(info.resourceType);
      });

    const tracked = new Set<string>();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    let resolveFn: (() => void) | null = null;
    let rejectFn: ((error: Error) => void) | null = null;

    const cleanup = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      removeObserver();
      tracked.clear();
      if (error) {
        rejectFn?.(error);
      } else {
        resolveFn?.();
      }
    };

    const maybeIdle = () => {
      if (settled) return;
      if (tracked.size === 0) {
        if (!idleTimer) {
          idleTimer = setTimeout(() => {
            cleanup();
          }, idleTimeMs);
        }
      } else if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const observer: NetworkObserver = {
      onRequestStarted: (info) => {
        if (settled) return;
        if (info.timestamp < startTime) return;
        if (!filter(info)) return;
        tracked.add(info.requestKey);
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      },
      onRequestFinished: (info) => {
        if (settled) return;
        if (!tracked.delete(info.requestKey)) return;
        maybeIdle();
      },
      onRequestFailed: (info) => {
        if (settled) return;
        if (!tracked.delete(info.requestKey)) return;
        maybeIdle();
      },
    };

    const removeObserver = this.addObserver(observer);

    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    for (const info of this.requests.values()) {
      if (info.timestamp < startTime || !filter(info)) continue;
      tracked.add(info.requestKey);
    }

    maybeIdle();

    if (Number.isFinite(timeout)) {
      timeoutTimer = setTimeout(
        () => cleanup(new TimeoutError("networkidle", originalBudgetMs ?? Date.now() - startTime)),
        Math.max(0, timeout),
      );
    }

    return {
      promise,
      dispose: () => cleanup(new Error("waitForIdle disposed")),
    };
  }

  public dispose(): void {
    for (const { detach } of this.sessions.values()) {
      detach();
    }
    for (const response of this.pendingResponses.keys()) response.dispose();
    this.pendingResponses.clear();
    this.pendingDocumentCompletions.clear();
    this.requestEvents.clear();
    this.sessions.clear();
    this.observers.clear();
    this.requests.clear();
    this.documentRequestsByFrame.clear();
  }

  public subscribeResponse(listener: (response: Response) => void): () => void {
    return this.addObserver({ onResponse: listener });
  }

  public subscribeRequest(
    listener: (request: RequestDescriptor, session: CDPSessionLike) => void,
  ): () => void {
    return this.addObserver({ onRequest: listener });
  }

  private trackRequestEvent(key: string, tracked: TrackedRequestEvent): void {
    this.requestEvents.delete(key);
    this.requestEvents.set(key, tracked);
    if (this.requestEvents.size <= MAX_TRACKED_REQUEST_EVENTS) return;
    const oldest = this.requestEvents.keys().next().value;
    if (oldest !== undefined) this.requestEvents.delete(oldest);
  }

  private emitRequest(event: Protocol.Network.RequestWillBeSentEvent, session: CDPSessionLike) {
    const observers = [...this.observers].filter(
      (observer) => typeof observer.onRequest === "function",
    );
    if (!observers.length) return;
    const request = requestDescriptorFromEvent(event);
    for (const observer of observers) {
      try {
        observer.onRequest?.(request, session);
      } catch {}
    }
  }

  private responseRequest(
    event: Protocol.Network.ResponseReceivedEvent,
    session: CDPSessionLike,
  ): RequestDescriptor {
    const sid = this.sessionKey(session);
    let tracked = this.requestEvents.get(this.requestKey(sid, event.requestId));
    const childMainFrameId = this.sessions.get(sid)?.childMainFrameId;
    if (!tracked && childMainFrameId && event.type === "Document") {
      // An OOPIF document can be issued on the parent session.
      const candidates = [...this.requestEvents.values()].filter(
        ({ event: request }) =>
          request.type === "Document" &&
          request.requestId === event.requestId &&
          request.loaderId === event.requestId &&
          request.frameId === childMainFrameId,
      );
      if (candidates.length === 1) tracked = candidates[0];
    }
    return tracked
      ? requestDescriptorFromEvent(tracked.event)
      : requestDescriptorFromResponse(event);
  }

  private emitResponse(
    event: Protocol.Network.ResponseReceivedEvent,
    session: CDPSessionLike,
  ): void {
    const completion = event.type === "Document" ? this.findDocumentCompletion(event) : undefined;
    if (completion) {
      this.pendingDocumentCompletions.delete(
        this.requestKey(this.sessionKey(completion.session), event.requestId),
      );
    }
    if (![...this.observers].some((observer) => typeof observer.onResponse === "function")) return;
    const response = new Response({
      page: this.page,
      session,
      requestId: event.requestId,
      frameId: event.frameId,
      loaderId: event.loaderId,
      response: event.response,
      fromServiceWorker: Boolean(event.response.fromServiceWorker),
      request: this.responseRequest(event, session),
    });
    this.pendingResponses.set(response, event.type);
    void response.finished().then(() => this.pendingResponses.delete(response));
    if (completion) {
      response.updateSession(completion.session);
      response.markFinished(completion.error);
    }
    for (const observer of this.observers) {
      observer.onResponse?.(response);
    }
  }

  private takeIdleRequest(
    session: CDPSessionLike,
    requestId: string,
    receivedAt: number,
  ): NetworkRequestInfo {
    const sid = this.sessionKey(session);
    let info = this.requests.get(this.requestKey(sid, requestId));
    if (!info) {
      const frameId = this.sessions.get(sid)?.childMainFrameId;
      const key = frameId ? this.documentRequestsByFrame.get(frameId) : undefined;
      const document = key ? this.requests.get(key) : undefined;
      if (
        document?.documentRequest &&
        document.requestId === requestId &&
        document.loaderId === requestId
      ) {
        info = document;
      }
    }
    if (info) {
      this.removeIdleRequest(info);
      return info;
    }
    return {
      sessionId: sid,
      requestId,
      requestKey: this.requestKey(sid, requestId),
      timestamp: receivedAt,
      documentRequest: false,
    };
  }

  private failReplacedResponses(session: CDPSessionLike, requestId: string): void {
    for (const response of this.pendingResponses.keys()) {
      if (response.finishedSettled) continue;
      if (response.session !== session || response.requestId !== requestId) continue;
      response.markFinished(new Error("Request was abandoned by a replaced document"));
    }
  }

  private removeIdleRequest(info: NetworkRequestInfo): void {
    this.requests.delete(info.requestKey);
    if (info.frameId && this.documentRequestsByFrame.get(info.frameId) === info.requestKey) {
      this.documentRequestsByFrame.delete(info.frameId);
    }
  }

  // A document can receive headers on its parent session and finish in its new
  // iframe session, without another requestWillBeSent. Ordinary requests remain
  // session-scoped; only a document matching the child root and loader can move.
  private finishResponse(session: CDPSessionLike, requestId: string, error: Error | null): void {
    const pending = [...this.pendingResponses.keys()].filter(
      (response) => !response.finishedSettled && response.requestId === requestId,
    );
    const localResponses = pending.filter((response) => response.session === session);
    if (localResponses.length) {
      for (const response of localResponses) response.markFinished(error);
      return;
    }

    const sid = this.sessionKey(session);
    const trackedSession = this.sessions.get(sid);
    if (trackedSession?.unfinishedRequests.has(requestId)) return;
    const frameId = trackedSession?.childMainFrameId;
    if (!frameId) return;

    for (const entry of this.sessions.values()) {
      const info = entry.unfinishedRequests.get(requestId);
      if (info?.documentRequest && info.loaderId === requestId && info.frameId === frameId) {
        entry.unfinishedRequests.delete(requestId);
      }
    }
    const documents = pending.filter(
      (response) =>
        this.pendingResponses.get(response) === "Document" &&
        response.loaderId === requestId &&
        response.frameId === frameId,
    );
    const [document] = documents;
    if (documents.length === 1 && document) {
      document.updateSession(session);
      document.markFinished(error);
    } else if (!pending.length) {
      this.pendingDocumentCompletions.set(this.requestKey(sid, requestId), {
        session,
        frameId,
        requestId,
        error,
      });
    }
  }

  private findDocumentCompletion(request: DocumentIdentity): PendingDocumentCompletion | undefined {
    const { requestId, loaderId, frameId } = request;
    if (loaderId !== requestId || !frameId) return undefined;
    const matches = [...this.pendingDocumentCompletions.values()].filter(
      (completion) => completion.requestId === requestId && completion.frameId === frameId,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private disposeResponsesForSession(session: CDPSessionLike, childMainFrameId?: string): void {
    for (const [response, type] of this.pendingResponses) {
      if (
        response.session !== session &&
        !(childMainFrameId && type === "Document" && response.frameId === childMainFrameId)
      )
        continue;
      response.dispose(new Error("Response session was detached"));
      this.pendingResponses.delete(response);
    }
  }

  emitStart(info: NetworkRequestInfo): void {
    for (const obs of this.observers) {
      obs.onRequestStarted?.(info);
    }
  }

  emitFinish(info: NetworkRequestInfo): void {
    for (const obs of this.observers) {
      obs.onRequestFinished?.(info);
    }
  }

  emitFailure(info: NetworkRequestInfo): void {
    for (const obs of this.observers) {
      obs.onRequestFailed?.(info);
    }
  }

  sessionKey(session: CDPSessionLike): string {
    return session.id ?? "__main__";
  }

  requestKey(sessionId: string, requestId: string): string {
    return `${sessionId}:${requestId}`;
  }
}
