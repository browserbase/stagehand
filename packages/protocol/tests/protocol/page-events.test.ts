import { describe, expect, it } from "vitest";
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import {
  PageCDPEventNotificationSchema,
  PageCDPEventSchema,
  PageEventNameSchema,
  PageEventNotificationSchema,
  PageSubscriptionEventNameSchema,
  PageOnParamsSchema,
} from "../../schemas.js";
import {
  StagehandMethods,
  StagehandNotifications,
  StagehandRpcNotificationSchema,
} from "../../schema-registry.js";

describe("console page events", () => {
  it("only accepts the public console event name", () => {
    expect(PageEventNameSchema.parse("console")).toBe("console");
    expect(() => PageEventNameSchema.parse("Runtime.consoleAPICalled")).toThrow();
    expect(() => PageEventNameSchema.parse("Network.responseReceived")).toThrow();
  });

  it("validates the canonical console event envelope", () => {
    expect(
      PageCDPEventSchema.parse({
        pageId: "page-1",
        method: "Runtime.consoleAPICalled",
        params: { type: "log", args: [] },
        sessionId: "session-1",
        targetId: "target-1",
      }),
    ).toStrictEqual({
      pageId: "page-1",
      method: "Runtime.consoleAPICalled",
      params: { type: "log", args: [] },
      sessionId: "session-1",
      targetId: "target-1",
    });
    expect(() =>
      PageCDPEventSchema.parse({
        pageId: "page-1",
        method: "Network.responseReceived",
        params: {},
        sessionId: "session-1",
        targetId: "target-1",
      }),
    ).toThrow();
  });

  it("registers subscription methods and the console event notification", () => {
    expect(StagehandMethods.pageOn.name).toBe("page.on");
    expect(StagehandMethods.pageOff.name).toBe("page.off");
    expect(StagehandNotifications.pageCDPEvent.name).toBe("page.cdp_event");

    expect(
      PageCDPEventNotificationSchema.parse({
        subscriptionId: "subscription-1",
        event: {
          pageId: "page-1",
          method: "Runtime.consoleAPICalled",
          params: {},
          sessionId: "session-1",
          targetId: "target-1",
        },
      }),
    ).toMatchObject({ subscriptionId: "subscription-1" });
  });

  it("converts envelope casing without touching console parameter keys", () => {
    const apiValue = {
      subscriptionId: "subscription-1",
      event: {
        pageId: "page-1",
        method: "Runtime.consoleAPICalled" as const,
        params: { executionContextId: 7, stackTrace: { callFrames: [] } },
        sessionId: "session-1",
        targetId: "target-1",
      },
    };
    const wireValue = encodeWireValue(apiValue, StagehandNotifications.pageCDPEvent.paramsWire);

    expect(wireValue).toStrictEqual({
      subscription_id: "subscription-1",
      event: {
        page_id: "page-1",
        method: "Runtime.consoleAPICalled",
        params: { executionContextId: 7, stackTrace: { callFrames: [] } },
        session_id: "session-1",
        target_id: "target-1",
      },
    });
    expect(
      wireSchema(
        StagehandNotifications.pageCDPEvent.params,
        StagehandNotifications.pageCDPEvent.paramsWire,
      ).parse(wireValue),
    ).toStrictEqual(apiValue);
  });
});

describe("typed page events", () => {
  const routing = {
    subscriptionId: "subscription-1",
    pageId: "page-1",
    sessionId: "child-session",
    targetId: "child-target",
  };
  const identity = { name: "search", frameId: "child-frame" };
  const inputSchema = {
    type: "object",
    properties: {
      queryText: { type: "string" },
      nested_input: { properties: { userID: { type: "string" } } },
    },
    required: ["queryText"],
  };
  const outputSchema = {
    type: "object",
    properties: {
      resultCount: { type: "number" },
      nested_output: { properties: { pageURL: { type: "string" } } },
    },
  };
  const descriptor = {
    ...identity,
    description: "Search the page",
    inputSchema,
    outputSchema,
    annotations: { readOnly: true, untrustedContent: true },
    backendNodeId: 42,
  };

  it("expands internal registration without widening the legacy public event name", () => {
    for (const event of ["console", "toolsadded", "toolsremoved"]) {
      expect(PageSubscriptionEventNameSchema.parse(event)).toBe(event);
      expect(
        PageOnParamsSchema.parse({
          pageId: routing.pageId,
          subscriptionId: routing.subscriptionId,
          event,
        }).event,
      ).toBe(event);
    }
    for (const event of ["toolsadded", "toolsremoved"]) {
      expect(PageEventNameSchema.safeParse(event).success).toBe(false);
    }
    expect(PageSubscriptionEventNameSchema.safeParse("WebMCP.toolsAdded").success).toBe(false);
  });

  it("validates each discriminator against its concrete payload", () => {
    const added = { ...routing, event: "toolsadded", tools: [descriptor] };
    const removed = { ...routing, event: "toolsremoved", tools: [identity] };
    expect(PageEventNotificationSchema.parse(added)).toStrictEqual(added);
    expect(PageEventNotificationSchema.parse(removed)).toStrictEqual(removed);
    for (const invalid of [
      { ...added, event: "toolsremoved" },
      { ...removed, event: "toolsadded" },
      { ...added, event: "console" },
      { ...added, tools: null },
      { ...added, pageId: "" },
    ]) {
      expect(PageEventNotificationSchema.safeParse(invalid).success).toBe(false);
    }
    for (const event of ["toolsadded", "toolsremoved"]) {
      const parsed = PageEventNotificationSchema.parse({ ...routing, event, tools: [] });
      if (parsed.event === "response" || parsed.event === "request") {
        throw new Error("Expected a tool event");
      }
      expect(parsed.tools).toEqual([]);
    }
  });

  it("round-trips normalized fields while preserving arbitrary schema keys", () => {
    const definition = StagehandNotifications.pageEvent;
    expect(definition.name).toBe("page.event");
    const value = { ...routing, event: "toolsadded", tools: [descriptor] };
    const encoded = encodeWireValue(value, definition.paramsWire);
    expect(encoded).toStrictEqual({
      subscription_id: routing.subscriptionId,
      page_id: routing.pageId,
      session_id: routing.sessionId,
      target_id: routing.targetId,
      event: "toolsadded",
      tools: [
        {
          name: identity.name,
          frame_id: identity.frameId,
          description: descriptor.description,
          input_schema: inputSchema,
          output_schema: outputSchema,
          annotations: { read_only: true, untrusted_content: true },
          backend_node_id: 42,
        },
      ],
    });
    expect(wireSchema(definition.params, definition.paramsWire).parse(encoded)).toStrictEqual(
      value,
    );
    expect(
      StagehandRpcNotificationSchema.parse({
        jsonrpc: "2.0",
        method: definition.name,
        params: encoded,
      }),
    ).toStrictEqual({
      jsonrpc: "2.0",
      method: definition.name,
      params: value,
    });
    const removed = { ...routing, event: "toolsremoved", tools: [identity] };
    expect(
      wireSchema(definition.params, definition.paramsWire).parse(
        encodeWireValue(removed, definition.paramsWire),
      ),
    ).toStrictEqual(removed);
  });
});

const request = {
  url: "https://example.test/api",
  method: "POST",
  headers: { "x-trace-id": "abc", customHeader: "preserved" },
  postData: '{"queryText":"x"}',
  resourceType: "fetch",
  isNavigationRequest: false,
  frameId: "frame-1",
};

it("roundtrips response notifications without rewriting HTTP header names", () => {
  const event = {
    event: "response" as const,
    subscriptionId: "s",
    pageId: "p",
    sessionId: "child",
    targetId: "child",
    response: {
      responseId: "r",
      url: "https://example.test/api",
      status: 200,
      statusText: "OK",
      headers: { "X-Request-ID": "abc", customHeader: "preserved" },
      fromServiceWorker: false,
      request,
    },
  };
  expect(PageSubscriptionEventNameSchema.parse("response")).toBe("response");
  const wire = encodeWireValue(event, StagehandNotifications.pageEvent.paramsWire);
  expect(
    wireSchema(PageEventNotificationSchema, StagehandNotifications.pageEvent.paramsWire).parse(
      wire,
    ),
  ).toEqual(event);
  expect(() =>
    PageEventNotificationSchema.parse({ ...event, response: { status: 200 } }),
  ).toThrow();
  const { request: _request, ...withoutRequest } = event.response;
  expect(PageEventNotificationSchema.parse({ ...event, response: withoutRequest })).toEqual({
    ...event,
    response: withoutRequest,
  });
});

it("roundtrips request notifications without rewriting header names or post data", () => {
  const event = {
    event: "request" as const,
    subscriptionId: "s",
    pageId: "p",
    sessionId: "child",
    targetId: "child",
    request,
  };
  expect(PageSubscriptionEventNameSchema.parse("request")).toBe("request");
  expect(
    PageOnParamsSchema.parse({ pageId: "p", subscriptionId: "s", event: "request" }).event,
  ).toBe("request");
  const wire = encodeWireValue(event, StagehandNotifications.pageEvent.paramsWire);
  expect(wire).toMatchObject({
    request: {
      post_data: request.postData,
      resource_type: "fetch",
      is_navigation_request: false,
      frame_id: "frame-1",
      headers: request.headers,
    },
  });
  expect(
    wireSchema(PageEventNotificationSchema, StagehandNotifications.pageEvent.paramsWire).parse(
      wire,
    ),
  ).toEqual(event);
  expect(
    PageEventNotificationSchema.parse({ ...event, request: { ...request, frameId: null } }),
  ).toMatchObject({ request: { frameId: null } });
  for (const invalid of [
    { ...event, request: { ...request, method: undefined } },
    { ...event, request: { ...request, extra: true } },
    { ...event, event: "response" },
  ]) {
    expect(PageEventNotificationSchema.safeParse(invalid).success).toBe(false);
  }
});
