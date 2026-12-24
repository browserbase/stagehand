import { describe, expect, it, vi } from "vitest";
import { StagehandRpcRequestSchema } from "@browserbasehq/stagehand-protocol/schema-registry";
import type { PageEventNotification } from "@browserbasehq/stagehand-protocol/types";
import { RPCRouter } from "../rpcRouter.js";
import type { StagehandLogger } from "../logger.js";
import { createStagehandRuntime } from "../runtime.js";
import type { CDPSessionLike, CdpConnection } from "../understudy/cdp.js";
import { Page } from "../understudy/page.js";
import { NavigationResponseTracker } from "../understudy/navigationResponseTracker.js";
import type { Request } from "../understudy/request.js";
import type { Response } from "../understudy/response.js";

class Session implements CDPSessionLike {
  readonly handlers = new Map<string, Set<(value: unknown) => void>>();
  readonly sendCall = vi.fn(async (_method: string, _params?: object): Promise<unknown> => ({}));
  async send<R = unknown>(method: string, params?: object): Promise<R> {
    return (await this.sendCall(method, params)) as R;
  }
  constructor(readonly id: string) {}
  on<T>(event: string, handler: (value: T) => void) {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler as (value: unknown) => void);
    this.handlers.set(event, handlers);
  }
  off<T>(event: string, handler: (value: T) => void) {
    this.handlers.get(event)?.delete(handler as (value: unknown) => void);
  }
  emit(event: string, value: unknown) {
    for (const listener of this.handlers.get(event) ?? []) listener(value);
  }
  listenerCount(): number {
    return [...this.handlers.values()].reduce((total, handlers) => total + handlers.size, 0);
  }
  async close() {}
}

const text = (bytes: Uint8Array | null) =>
  bytes === null ? null : new TextDecoder().decode(bytes);

function setup() {
  const session = new Session("main");
  const page = new Page(
    { targetIdForSession: (id?: string | null) => `${id}-target` } as unknown as CdpConnection,
    session as unknown as CDPSessionLike,
    "page",
    "main-frame",
    { error: vi.fn() } as unknown as StagehandLogger,
  );
  return { page, session };
}

type RequestOverrides = {
  requestId?: string;
  loaderId?: string;
  frameId?: string;
  type?: string;
  request?: Record<string, unknown>;
  redirectResponse?: Record<string, unknown>;
};

function request(session: Session, overrides: RequestOverrides = {}) {
  session.emit("Network.requestWillBeSent", {
    requestId: "request",
    loaderId: "loader",
    frameId: "frame",
    type: "Fetch",
    ...overrides,
    request: {
      url: "https://example.test/api",
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Trace": "abc" },
      postData: '{"query":"x"}',
      ...overrides.request,
    },
  });
}

function headers(session: Session, requestId = "request", type = "Fetch") {
  session.emit("Network.responseReceived", {
    requestId,
    loaderId: "loader",
    frameId: "frame",
    type,
    response: {
      url: "https://example.test/api",
      status: 200,
      statusText: "OK",
      headers: {},
      fromServiceWorker: false,
    },
  });
}

function trackedRequestCount(page: Page): number {
  return page.networkManager["inFlightRequests"].size;
}

describe("page request events", () => {
  it("delivers one internal Request per request without per-request listeners", async () => {
    const { page, session } = setup();
    const received: Request[] = [];
    request(session, { requestId: "before" });
    const unsubscribe = await page.subscribeRequest((delivered) => received.push(delivered));
    const listenersAfterSubscribe = session.listenerCount();

    request(session, { request: { urlFragment: "#section" } });
    for (let index = 0; index < 20; index += 1) request(session, { requestId: `bulk-${index}` });

    expect(received).toHaveLength(21);
    expect(session.listenerCount()).toBe(listenersAfterSubscribe);
    const [first] = received;
    expect(first!.page).toBe(page);
    expect(first!.session).toBe(session);
    expect(first!.requestId).toBe("request");
    expect(first!.metadata()).toStrictEqual({
      url: "https://example.test/api#section",
      method: "POST",
      headers: { "content-type": "application/json", "x-trace": "abc" },
      hasPostData: true,
      resourceType: "fetch",
      isNavigationRequest: false,
      frameId: "frame",
    });
    expect(text(await first!.postData())).toBe('{"query":"x"}');
    expect(session.sendCall).not.toHaveBeenCalledWith(
      "Network.getRequestPostData",
      expect.anything(),
    );

    unsubscribe();
    request(session, { requestId: "after" });
    expect(received).toHaveLength(21);
    page.dispose();
  });

  it("keeps prototype-named headers as plain headers", async () => {
    const { page, session } = setup();
    const received: Request[] = [];
    await page.subscribeRequest((delivered) => received.push(delivered));
    request(session, {
      request: {
        headers: JSON.parse('{"constructor":"x","__proto__":"y","Accept":"a","accept":"b"}'),
      },
    });

    const headers = received[0]!.headers();
    expect(Object.entries(headers).sort()).toStrictEqual([
      ["__proto__", "y"],
      ["accept", "a, b"],
      ["constructor", "x"],
    ]);
    expect(JSON.parse(JSON.stringify(received[0]!.metadata().headers))).toStrictEqual(
      JSON.parse('{"constructor":"x","__proto__":"y","accept":"a, b"}'),
    );
    page.dispose();
  });

  it("marks navigation requests and decodes post data entries exactly", async () => {
    const { page, session } = setup();
    const received: Request[] = [];
    await page.subscribeRequest((delivered) => received.push(delivered));
    request(session, {
      requestId: "loader",
      loaderId: "loader",
      type: "Document",
      request: { method: "GET", postData: undefined, headers: {} },
    });
    request(session, {
      requestId: "upload",
      type: undefined,
      request: {
        postData: "lossy",
        postDataEntries: [{ bytes: btoa("a=1&") }, { bytes: btoa("\u00ff") }],
      },
    });

    expect(received[0]!.metadata()).toMatchObject({
      resourceType: "document",
      isNavigationRequest: true,
      hasPostData: false,
    });
    await expect(received[0]!.postData()).resolves.toBeNull();
    expect(received[1]!.metadata()).toMatchObject({ resourceType: "other", hasPostData: true });
    expect([...(await received[1]!.postData())!]).toStrictEqual([
      ..."a=1&".split("").map((char) => char.charCodeAt(0)),
      0xff,
    ]);
    expect(session.sendCall).not.toHaveBeenCalledWith(
      "Network.getRequestPostData",
      expect.anything(),
    );
    page.dispose();
  });

  it("fetches bodies Chrome did not inline once, on the issuing session", async () => {
    const { page, session } = setup();
    session.sendCall.mockImplementation(async (method: string) =>
      method === "Network.getRequestPostData"
        ? { postData: btoa("large body"), base64Encoded: true }
        : {},
    );
    const received: Request[] = [];
    await page.subscribeRequest((delivered) => received.push(delivered));
    request(session, {
      requestId: "large",
      request: { postData: undefined, hasPostData: true },
    });

    const [large] = received;
    expect(large!.metadata().hasPostData).toBe(true);
    const [first, second] = await Promise.all([large!.postData(), large!.postData()]);
    expect(text(first)).toBe("large body");
    expect(second).toBe(first);
    expect(
      session.sendCall.mock.calls.filter(([method]) => method === "Network.getRequestPostData"),
    ).toStrictEqual([["Network.getRequestPostData", { requestId: "large" }]]);
    page.dispose();
  });

  it("isolates listener failures from other observers", async () => {
    const { page, session } = setup();
    const received: Request[] = [];
    await page.subscribeRequest(() => {
      throw new Error("listener failed");
    });
    await page.subscribeRequest((delivered) => received.push(delivered));
    expect(() => request(session)).not.toThrow();
    expect(received).toHaveLength(1);
    page.dispose();
  });

  it("emits every redirect hop and attaches the final hop to the response", async () => {
    const { page, session } = setup();
    const requests: Request[] = [];
    const responses: Response[] = [];
    await page.subscribeRequest((delivered) => requests.push(delivered));
    await page.subscribeResponse((response) => responses.push(response));

    request(session, { request: { url: "https://example.test/start" } });
    request(session, {
      request: { url: "https://example.test/api", method: "GET", postData: undefined },
      redirectResponse: { url: "https://example.test/start", status: 302, headers: {} },
    });
    headers(session);

    expect(requests.map((hop) => `${hop.method()} ${hop.url()}`)).toStrictEqual([
      "POST https://example.test/start",
      "GET https://example.test/api",
    ]);
    expect(responses).toHaveLength(1);
    expect(responses[0]!.request).toBe(requests[1]);
    expect(responses[0]!.request?.metadata()).toMatchObject({
      url: "https://example.test/api",
      method: "GET",
      hasPostData: false,
    });
    page.dispose();
  });

  it("reports no request instead of guessing when the request was never observed", async () => {
    const { page, session } = setup();
    const responses: Response[] = [];
    await page.subscribeResponse((response) => responses.push(response));
    headers(session, "unseen", "XHR");
    expect(responses[0]!.request).toBeNull();
    page.dispose();
  });

  it("releases request metadata on headers, completion, replacement, detach, and overflow", async () => {
    const { page, session } = setup();
    request(session, { requestId: "answered" });
    headers(session, "answered");
    request(session, { requestId: "finished" });
    session.emit("Network.loadingFinished", { requestId: "finished" });
    request(session, { requestId: "failed" });
    session.emit("Network.loadingFailed", { requestId: "failed", errorText: "net::ERR_FAILED" });
    expect(trackedRequestCount(page)).toBe(0);

    request(session, { requestId: "abandoned", loaderId: "old-loader" });
    session.emit("Page.frameNavigated", {
      frame: { id: "frame", loaderId: "new-loader", url: "https://example.test/" },
    });
    expect(trackedRequestCount(page)).toBe(0);

    const child = new Session("child");
    page.adoptOopifSession(child as unknown as CDPSessionLike, "child-frame");
    request(child, { requestId: "child-request", frameId: "child-frame" });
    expect(trackedRequestCount(page)).toBe(1);
    page.networkManager.untrackSession("child");
    expect(trackedRequestCount(page)).toBe(0);

    for (let index = 0; index < 5_010; index += 1) request(session, { requestId: `hung-${index}` });
    expect(trackedRequestCount(page)).toBe(5_000);
    page.dispose();
    expect(trackedRequestCount(page)).toBe(0);
  });

  it("correlates OOPIF documents with the parent request only when unambiguous", async () => {
    const { page, session } = setup();
    const responses: Response[] = [];
    await page.subscribeResponse((response) => responses.push(response));
    const child = new Session("child");
    page.adoptOopifSession(child as unknown as CDPSessionLike, "child-frame");

    request(session, {
      requestId: "doc",
      loaderId: "doc",
      frameId: "child-frame",
      type: "Document",
      request: { url: "https://child.test/", method: "GET", postData: undefined },
    });
    child.emit("Network.responseReceived", {
      requestId: "doc",
      loaderId: "doc",
      frameId: "child-frame",
      type: "Document",
      response: { url: "https://child.test/", status: 200, statusText: "OK", headers: {} },
    });
    expect(responses[0]!.request?.metadata()).toMatchObject({
      url: "https://child.test/",
      isNavigationRequest: true,
    });

    request(session, {
      requestId: "shared",
      frameId: "child-frame",
      request: { url: "https://parent.test/api" },
    });
    child.emit("Network.responseReceived", {
      requestId: "shared",
      loaderId: "shared",
      frameId: "child-frame",
      type: "Document",
      response: { url: "https://child.test/next", status: 200, statusText: "OK", headers: {} },
    });
    expect(responses[1]!.request).toBeNull();

    const sibling = new Session("sibling");
    page.adoptOopifSession(sibling as unknown as CDPSessionLike, "sibling-frame");
    for (const parent of [session, sibling]) {
      request(parent, {
        requestId: "ambiguous",
        loaderId: "ambiguous",
        frameId: "child-frame",
        type: "Document",
        request: { url: "https://child.test/ambiguous", method: "GET", postData: undefined },
      });
    }
    child.emit("Network.responseReceived", {
      requestId: "ambiguous",
      loaderId: "ambiguous",
      frameId: "child-frame",
      type: "Document",
      response: { url: "https://child.test/ambiguous", status: 200, statusText: "OK", headers: {} },
    });
    expect(responses[2]!.request).toBeNull();
    page.dispose();
  });

  it("routes OOPIF requests over RPC through page-scoped request handles", async () => {
    const { page, session } = setup();
    const notifications: PageEventNotification[] = [];
    const runtime = createStagehandRuntime({ emitPageEvent: (event) => notifications.push(event) });
    runtime.registerPage(page);
    const router = new RPCRouter(runtime);
    const call = (method: string, params: object) =>
      router.handle(StagehandRpcRequestSchema.parse({ jsonrpc: "2.0", id: 1, method, params }));
    const child = new Session("child");
    page.adoptOopifSession(child as unknown as CDPSessionLike, "child-frame");

    await call("page.on", { page_id: "page", event: "request", subscription_id: "one" });
    await call("page.on", { page_id: "page", event: "request", subscription_id: "two" });
    request(session);
    request(child, { frameId: "child-frame" });

    expect(notifications.map((notification) => notification.event)).toStrictEqual([
      "request",
      "request",
      "request",
      "request",
    ]);
    const childNotifications = notifications.filter(
      (notification) => notification.sessionId === "child",
    );
    expect(childNotifications[0]).toMatchObject({
      pageId: "page",
      targetId: "child-target",
      request: { frameId: "child-frame", method: "POST", hasPostData: true },
    });
    const [childOne, childTwo] = childNotifications;
    if (childOne?.event !== "request" || childTwo?.event !== "request") {
      throw new Error("Expected request notifications");
    }
    expect(childTwo.request.requestId).toBe(childOne.request.requestId);
    expect(runtime.requestHandles.size).toBe(2);
    expect(runtime.responseHandles.size).toBe(0);
    await expect(
      call("request.post_data", { request_id: childOne.request.requestId }),
    ).resolves.toStrictEqual({ postData: btoa('{"query":"x"}') });

    await call("page.off", { subscription_id: "one" });
    await call("page.off", { subscription_id: "two" });
    request(session, { requestId: "after" });
    expect(notifications).toHaveLength(4);
    await call("page.close", { page_id: "page" }).catch(() => undefined);
    expect(runtime.requestHandles.size).toBe(0);
  });

  it("includes the issuing request in navigation response descriptors", async () => {
    const session = new Session("main");
    const tracker = new NavigationResponseTracker({
      page: {
        isCurrentNavigationCommand: () => true,
        mainFrameId: () => "frame",
      } as unknown as Page,
      session: session as unknown as CDPSessionLike,
      navigationCommandId: 1,
    });
    request(session, {
      requestId: "loader",
      loaderId: "loader",
      type: "Document",
      request: { url: "https://example.test/", method: "GET", postData: undefined },
    });
    headers(session, "loader", "Document");
    tracker.setExpectedLoaderId("loader");

    const response = await tracker.response();
    expect(response?.request?.metadata()).toMatchObject({
      url: "https://example.test/",
      method: "GET",
      isNavigationRequest: true,
      resourceType: "document",
    });
    session.emit("Network.loadingFinished", { requestId: "loader" });
    tracker.dispose();
    expect(session.listenerCount()).toBe(0);
  });
});
