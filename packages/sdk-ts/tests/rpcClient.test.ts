import { RPCResponseTimeoutError } from "../src/rpcErrors.js";
import type {
  DecisionResult,
  DecisionContext,
  DecisionQuestion,
  DecisionChoiceQuestion,
  DecisionBooleanQuestion,
  DecisionAnswer,
  DecisionChoiceAnswer,
  DecisionBooleanAnswer,
  DecisionRefusalAnswer,
  DecisionStatePart,
  DecisionTextStatePart,
} from "../src/index.js";
import { registerDecisionCancellation, registerDecisionHandler } from "../src/decisionRpc.js";
import wireFixture from "../../protocol/tests/fixtures/decision-wire.json" with { type: "json" };
import { nodeBrowserApiPlatform } from "../src/nodeBrowserApiPlatform.js";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod/v4";
import {
  JSONRPCErrorCodes,
  type RPCMethod,
} from "@browserbasehq/stagehand-protocol/json-rpc/schemas";
import type { JSONRPCMessage } from "@browserbasehq/stagehand-protocol/json-rpc/types";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import {
  MAX_CALLBACK_BATCH_TIMEOUT_MS,
  STAGEHAND_PROTOCOL_VERSION,
} from "@browserbasehq/stagehand-protocol/schemas";
import {
  RPCClient,
  RPCClientOptionsSchema,
  rpcResponseTimeoutMs,
  type CDPTransport,
  type RPCRequestContext,
} from "../src/rpcClient.js";

const decisionFixture = {
  params: {
    state: wireFixture.params.state,
    questions: {
      target: {
        type: "choice",
        instructions: wireFixture.params.questions["Target_ID-1"]!.instructions,
        criteria: wireFixture.params.questions["Target_ID-1"]!.criteria,
      },
    },
    remaining_timeout_ms: wireFixture.params.remaining_timeout_ms,
  },
};

it("exports the concrete decision types alongside their unions", () => {
  expectTypeOf<DecisionQuestion>().toEqualTypeOf<
    DecisionChoiceQuestion | DecisionBooleanQuestion
  >();
  expectTypeOf<DecisionAnswer>().toEqualTypeOf<
    DecisionChoiceAnswer | DecisionBooleanAnswer | DecisionRefusalAnswer
  >();
  expectTypeOf<DecisionStatePart>().toEqualTypeOf<DecisionTextStatePart>();
  expectTypeOf<DecisionChoiceQuestion["criteria"][string]>().toEqualTypeOf<string | null>();
  expectTypeOf<
    NonNullable<DecisionChoiceAnswer["probabilities"]>[string]
  >().toEqualTypeOf<number>();
});

const UppercaseMethod = {
  name: "test.uppercase",
  params: z.object({ value: z.string() }).strict(),
  result: z.object({ value: z.string() }).strict(),
} as const satisfies RPCMethod;

class FakeCDPTransport implements CDPTransport {
  readonly webSocketDebuggerUrl = "ws://127.0.0.1:9222/devtools/browser/test";
  readonly serviceWorker = {
    targetId: "worker-target",
    url: "chrome-extension://stagehand/service-worker.js",
    title: "Stagehand",
    extensionId: "stagehand",
  };
  onmessage?: (message: unknown) => void | Promise<void>;
  onclose?: (reason?: Error) => void;
  onerror?: (error: Error) => void;
  readonly sent: JSONRPCMessage[] = [];

  constructor(readonly result: unknown) {}

  async send(message: JSONRPCMessage): Promise<void> {
    this.sent.push(message);
    if (!("id" in message) || !("method" in message)) return;
    await this.onmessage?.({ jsonrpc: "2.0", id: message.id, result: this.result });
  }

  close(): void {}
}

class ManualCDPTransport implements CDPTransport {
  readonly serviceWorker = {
    targetId: "worker-target",
    url: "chrome-extension://stagehand/service-worker.js",
    title: "Stagehand",
    extensionId: "stagehand",
  };
  onmessage?: (message: unknown) => void | Promise<void>;
  onclose?: (reason?: Error) => void;
  onerror?: (error: Error) => void;
  readonly sent: JSONRPCMessage[] = [];
  closeCalls = 0;

  async send(message: JSONRPCMessage): Promise<void> {
    this.sent.push(message);
  }

  async receive(message: JSONRPCMessage): Promise<void> {
    await this.onmessage?.(message);
  }

  close(): void {
    this.closeCalls += 1;
  }
}

describe.each(wireFixture.criteriaSets)(
  "decision RPC registration with $name criteria",
  ({ criteria }) => {
    const request = z.record(z.string(), z.json()).parse({
      ...decisionFixture.params,
      questions: { target: { ...decisionFixture.params.questions.target, criteria } },
    });
    it.each(["Billing_Save-1", "Profile_Save-2", "injected"])(
      "validates choice %s against the original request",
      async (id) => {
        const transport = new ManualCDPTransport();
        const client = new RPCClient(transport);
        const cancel = vi.fn();
        const removeCancellation = registerDecisionCancellation(client, cancel);
        const removeHandler = registerDecisionHandler(client, async (params, context) => {
          expect(context.requestId).toBe(42);
          expect(params.state).toEqual(decisionFixture.params.state);
          expect(params.questions.target!.instructions).toBe(
            decisionFixture.params.questions.target!.instructions,
          );
          const question = params.questions.target!;
          if (question.type !== "choice") throw new Error("Expected choice question");
          expect(question.criteria).toEqual(criteria);
          question.criteria = { ...question.criteria, injected: null };
          return {
            answers: { target: { type: "choice", choice: id } },
            diagnostics: { providerRequestID: "preserved" },
          };
        });
        try {
          await transport.receive({
            jsonrpc: "2.0",
            id: 42,
            method: "decision.request",
            params: request,
          });
          if (id === "injected") expect(transport.sent[0]).toHaveProperty("error");
          else
            expect(transport.sent[0]).toEqual({
              jsonrpc: "2.0",
              id: 42,
              result: {
                answers: { target: { type: "choice", choice: id } },
                diagnostics: { providerRequestID: "preserved" },
              },
            });
          await transport.receive({
            jsonrpc: "2.0",
            method: "decision.cancel",
            params: { request_id: 42, reason: "timeout" },
          });
          expect(cancel).toHaveBeenCalledExactlyOnceWith({ requestId: 42, reason: "timeout" });
          expect(transport.sent).toHaveLength(1);
          removeCancellation();
          removeHandler();
          await transport.receive({
            jsonrpc: "2.0",
            method: "decision.cancel",
            params: { request_id: 42, reason: "cancelled" },
          });
          expect(cancel).toHaveBeenCalledOnce();
          await transport.receive({
            jsonrpc: "2.0",
            id: 43,
            method: "decision.request",
            params: request,
          });
          expect(transport.sent[1]).toMatchObject({
            id: 43,
            error: { code: JSONRPCErrorCodes.methodNotFound },
          });
        } finally {
          client.close();
        }
      },
    );
  },
);

describe("decision callback lifecycle", () => {
  it("delivers source-only metadata and rejects unknown score IDs returned by the callback", async () => {
    const transport = new ManualCDPTransport();
    const client = new RPCClient(transport);
    const remove = registerDecisionHandler(client, (request) => {
      expect(request.metadata).toEqual({ source: "waitForReady" });
      return {
        answers: {
          target: { type: "choice", choice: "Billing_Save-1", probabilities: { unknown: 0.5 } },
        },
      };
    });
    try {
      await transport.receive({
        jsonrpc: "2.0",
        id: 42,
        method: "decision.request",
        params: z
          .record(z.string(), z.json())
          .parse({ ...decisionFixture.params, metadata: { source: "waitForReady" } }),
      });
      expect(transport.sent[0]).toMatchObject({
        id: 42,
        error: {
          // One readable line, not a serialized list of validation issues.
          message: expect.stringMatching(
            /^Invalid decision result: answers\.target\.probabilities\.unknown: Probability ID must belong[^\n{[]*$/,
          ),
        },
      });
    } finally {
      remove();
      client.close();
    }
  });

  afterEach(() => vi.useRealTimers());

  function setup(timeoutMs?: number) {
    const transport = new ManualCDPTransport();
    const client = new RPCClient(transport);
    const { remaining_timeout_ms: _timeout, ...params } = decisionFixture.params;
    const send = (id: number) =>
      transport.receive({
        jsonrpc: "2.0",
        id,
        method: "decision.request",
        params: z.record(z.string(), z.json()).parse({
          ...params,
          ...(timeoutMs === undefined ? {} : { remaining_timeout_ms: timeoutMs }),
        }),
      });
    const cancel = (id: number, reason: "cancelled" | "timeout" = "cancelled") =>
      transport.receive({
        jsonrpc: "2.0",
        method: "decision.cancel",
        params: { request_id: id, reason },
      });
    return { transport, client, send, cancel };
  }

  it.each(["resolve", "reject"])("times out without waiting for a late %s", async (late) => {
    vi.useFakeTimers();
    const { transport, client, send, cancel } = setup(50);
    const work = Promise.withResolvers<DecisionResult>();
    const started = Promise.withResolvers<DecisionContext>();
    const remove = registerDecisionHandler(client, (_, context) => {
      started.resolve(context);
      return work.promise;
    });
    const received = send(0);
    const context = await started.promise;
    await vi.advanceTimersByTimeAsync(50);
    await received;
    expect(context.signal.aborted).toBe(true);
    expect(context.remainingMs()).toBe(0);
    expect(transport.sent).toEqual([
      expect.objectContaining({
        id: 0,
        error: expect.objectContaining({
          message: "Decision timed out after its 50ms budget",
          data: { name: "TimeoutError" },
        }),
      }),
    ]);
    if (late === "resolve")
      work.resolve({
        answers: { target: { type: "choice", choice: "Billing_Save-1" } },
      });
    else work.reject(new Error("late provider failure"));
    await vi.advanceTimersByTimeAsync(0);
    await cancel(0);
    expect(transport.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    remove();
    client.close();
  });

  it.each(["cancelled", "timeout"] as const)(
    "cancels only the addressed request (%s)",
    async (reason) => {
      vi.useFakeTimers();
      const { transport, client, send, cancel } = setup();
      const started = [
        Promise.withResolvers<DecisionContext>(),
        Promise.withResolvers<DecisionContext>(),
      ];
      const work = [
        Promise.withResolvers<DecisionResult>(),
        Promise.withResolvers<DecisionResult>(),
      ];
      const remove = registerDecisionHandler(client, (_, context) => {
        started[context.requestId]!.resolve(context);
        return work[context.requestId]!.promise;
      });
      const requests = [send(0), send(1)];
      const contexts = await Promise.all(started.map((entry) => entry.promise));
      await cancel(999);
      expect(contexts[0]!.signal.aborted).toBe(false);
      await cancel(0, reason);
      await requests[0];
      expect(contexts[0]!.signal.aborted).toBe(true);
      expect(contexts[1]!.signal.aborted).toBe(false);
      expect(contexts[1]!.remainingMs()).toBe(Infinity);
      work[1]!.resolve({ answers: { target: { type: "refusal" } } });
      await requests[1];
      await cancel(1);
      expect(contexts[1]!.signal.aborted).toBe(false);
      expect(transport.sent).toHaveLength(2);
      expect(transport.sent[0]).toMatchObject({
        id: 0,
        error: {
          // These requests arrived without a budget, so the message cannot name one.
          message: reason === "timeout" ? "Decision timed out" : "Decision cancelled",
          data: { name: reason === "timeout" ? "TimeoutError" : "AbortError" },
        },
      });
      expect(transport.sent[1]).toMatchObject({
        id: 1,
        result: { answers: { target: { type: "refusal" } } },
      });
      work[0]!.resolve({ answers: { target: { type: "refusal" } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.sent).toHaveLength(2);
      remove();
      client.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["remove", "disconnect"])("settles ignored callbacks on %s", async (stop) => {
    vi.useFakeTimers();
    const { transport, client, send } = setup(100);
    const started = Promise.withResolvers<DecisionContext>();
    const work = Promise.withResolvers<DecisionResult>();
    const remove = registerDecisionHandler(client, (_, context) => {
      started.resolve(context);
      return work.promise;
    });
    const received = send(1);
    const context = await started.promise;
    if (stop === "remove") remove();
    else transport.onclose?.(new Error("disconnected"));
    await received;
    expect(context.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(transport.sent).toHaveLength(stop === "remove" ? 1 : 0);
    work.reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(0);
    remove();
    client.close();
  });

  it("does not invoke an expired callback & caps long deadline timers", async () => {
    vi.useFakeTimers();
    const expired = setup(0);
    const choose = vi.fn(() => ({ answers: { target: { type: "refusal" as const } } }));
    registerDecisionHandler(expired.client, choose);
    await expired.send(1);
    expect(choose).not.toHaveBeenCalled();
    expect(expired.transport.sent[0]).toMatchObject({
      error: { message: "Decision timed out after its 0ms budget", data: { name: "TimeoutError" } },
    });
    expired.client.close();
    const long = setup(2_147_483_648);
    const started = Promise.withResolvers<void>();
    const remove = registerDecisionHandler(long.client, () => {
      started.resolve();
      return new Promise(() => {});
    });
    const request = long.send(2);
    await started.promise;
    await vi.advanceTimersByTimeAsync(1);
    expect(long.transport.sent).toHaveLength(0);
    remove();
    await request;
    long.client.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("RPCClientOptionsSchema", () => {
  it("accepts the preloaded-extension option", () => {
    const signal = new AbortController().signal;

    expect(
      RPCClientOptionsSchema.parse({
        cdpUrl: "ws://browser.example",
        preloadedExtension: true,
        signal,
      }),
    ).toStrictEqual({
      cdpUrl: "ws://browser.example",
      preloadedExtension: true,
      signal,
    });
  });

  it("rejects an installed-extension discovery policy", () => {
    expect(() =>
      RPCClientOptionsSchema.parse({
        cdpUrl: "ws://browser.example",
        discoverExtension: "require",
        signal: new AbortController().signal,
      }),
    ).toThrow();
  });
});

describe("RPCClient", () => {
  it("supplies Node capabilities to the browser API", () => {
    const client = new RPCClient(new FakeCDPTransport({}));

    expect(client.platform).toBe(nodeBrowserApiPlatform);
  });

  it("keeps callback batches in the ordinary pending RPC path", async () => {
    const source = "async () => undefined";
    const cdp = new FakeCDPTransport({});
    const client = new RPCClient(cdp);

    await expect(
      client.send(StagehandMethods.stagehandCallbackBatch, {
        callbackSource: source,
        options: { timeout: 2_000 },
      }),
    ).resolves.toEqual({});
    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "stagehand.callback_batch",
      params: {
        callback_source: source,
        options: { timeout: 2_000 },
      },
    });
  });

  it("accepts page methods without SDK wrapper methods", async () => {
    const cdp = new FakeCDPTransport({ matched: true });
    const client = new RPCClient(cdp);

    const request = client.send(StagehandMethods.pageWaitForSelector, {
      pageId: "page-1",
      selector: "button.submit",
      options: { state: "visible", timeout: 1_000, pierceShadow: true },
    });

    expectTypeOf(request).toEqualTypeOf<Promise<{ matched: boolean }>>();
    await expect(request).resolves.toStrictEqual({ matched: true });
    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "page.wait_for_selector",
      params: {
        page_id: "page-1",
        selector: "button.submit",
        options: { state: "visible", timeout: 1_000, pierce_shadow: true },
      },
    });
  });

  it("accepts context methods without SDK wrapper methods", async () => {
    const cdp = new FakeCDPTransport([
      {
        name: "session",
        value: "abc123",
        domain: "example.com",
        path: "/",
        expires: -1,
        http_only: true,
        secure: true,
        same_site: "Lax",
      },
    ]);
    const client = new RPCClient(cdp);

    const request = client.send(StagehandMethods.contextCookies, {
      urls: ["https://example.com/account"],
    });

    expectTypeOf(request).toEqualTypeOf<
      Promise<
        Array<{
          name: string;
          value: string;
          domain: string;
          path: string;
          expires: number;
          httpOnly: boolean;
          secure: boolean;
          sameSite: "Strict" | "Lax" | "None";
        }>
      >
    >();
    await expect(request).resolves.toStrictEqual([
      {
        name: "session",
        value: "abc123",
        domain: "example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ]);
    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "context.cookies",
      params: { urls: ["https://example.com/account"] },
    });
  });

  it("registers the pending request before CDP can return its response", async () => {
    const cdp = new FakeCDPTransport({
      page: {
        page_id: "page-1",
        url: "https://example.com",
      },
      response: null,
    });
    const client = new RPCClient(cdp);

    await expect(
      client.send(StagehandMethods.pageGoto, {
        pageId: "page-1",
        url: "https://example.com",
      }),
    ).resolves.toStrictEqual({
      page: {
        pageId: "page-1",
        url: "https://example.com",
      },
      response: null,
    });

    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "page.goto",
      params: {
        page_id: "page-1",
        url: "https://example.com",
      },
    });
  });

  it("rejects invalid method params before sending them over CDP", async () => {
    const cdp = new FakeCDPTransport({ ok: true, runtime: "service_worker" });
    const client = new RPCClient(cdp);

    await expect(
      client.send(StagehandMethods.contextPages, { extra: true } as never),
    ).rejects.toThrow();

    expect(cdp.sent).toStrictEqual([]);
  });

  it("lets the worker request client work while the original SDK request is still pending", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    client.onRequest(UppercaseMethod, async ({ value }) => ({ value: value.toUpperCase() }));

    const originalRequest = client.send(StagehandMethods.contextPages, {});
    await cdp.receive({
      jsonrpc: "2.0",
      id: 42,
      method: UppercaseMethod.name,
      params: { value: "nested request" },
    });

    expect(cdp.sent[1]).toStrictEqual({
      jsonrpc: "2.0",
      id: 42,
      result: { value: "NESTED REQUEST" },
    });

    await cdp.receive({
      jsonrpc: "2.0",
      id: 1,
      result: [],
    });
    await expect(originalRequest).resolves.toStrictEqual([]);
  });

  it("validates incoming request parameters before invoking the SDK handler", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    let calls = 0;
    client.onRequest(UppercaseMethod, async ({ value }) => {
      calls += 1;
      return { value: value.toUpperCase() };
    });

    await cdp.receive({
      jsonrpc: "2.0",
      id: 2,
      method: UppercaseMethod.name,
      params: { value: 42 },
    } as never);

    expect(calls).toBe(0);
    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: JSONRPCErrorCodes.invalidParams,
        message: "Invalid params",
      },
    });
  });

  it("validates an SDK handler result before returning it to the worker", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    client.onRequest(UppercaseMethod, async () => ({ value: 42 }) as never);

    await cdp.receive({
      jsonrpc: "2.0",
      id: 3,
      method: UppercaseMethod.name,
      params: { value: "valid" },
    });

    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 3,
      error: {
        code: JSONRPCErrorCodes.internalError,
        message: "Internal error",
      },
    });
  });

  it("returns method not found when no SDK handler is registered", async () => {
    const cdp = new ManualCDPTransport();
    new RPCClient(cdp);

    await cdp.receive({
      jsonrpc: "2.0",
      id: 4,
      method: UppercaseMethod.name,
      params: { value: "unhandled" },
    });

    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 4,
      error: {
        code: JSONRPCErrorCodes.methodNotFound,
        message: "Method not found",
      },
    });
  });

  it("returns a JSON-RPC error when an SDK handler throws", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    client.onRequest(UppercaseMethod, async () => {
      throw new Error("Client handler failed");
    });

    await cdp.receive({
      jsonrpc: "2.0",
      id: 5,
      method: UppercaseMethod.name,
      params: { value: "failure" },
    });

    expect(cdp.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 5,
      error: {
        code: JSONRPCErrorCodes.internalError,
        message: "Client handler failed",
        data: { name: "Error" },
      },
    });
  });

  it("rejects a failed request with a plain Error that preserves the JSON-RPC failure", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    const request = client.send(StagehandMethods.contextPages, {});
    const rpcError = {
      code: JSONRPCErrorCodes.internalError,
      message: "Worker failed",
      data: { name: "Error" },
    };

    await cdp.receive({ jsonrpc: "2.0", id: 1, error: rpcError });

    await expect(request).rejects.toMatchObject({
      constructor: Error,
      message: "Worker failed",
      cause: rpcError,
    });
  });

  it.each([
    {
      method: StagehandMethods.contextPages.name,
      send: (client: RPCClient) => client.send(StagehandMethods.contextPages, {}),
      timeoutMs: 10_000,
    },
    {
      method: StagehandMethods.pagePDF.name,
      send: (client: RPCClient) => client.send(StagehandMethods.pagePDF, { pageId: "page-1" }),
      timeoutMs: 40_000,
    },
    {
      method: StagehandMethods.pagePDF.name,
      send: (client: RPCClient) =>
        client.send(StagehandMethods.pagePDF, { pageId: "page-1", options: { timeout: 250 } }),
      timeoutMs: 10_250,
    },
  ])(
    "reports the computed $timeoutMs ms deadline for $method",
    async ({ method, send, timeoutMs }) => {
      vi.useFakeTimers();
      const cdp = new ManualCDPTransport();
      const client = new RPCClient(cdp);

      try {
        const request = send(client);
        const rejection = expect(request).rejects.toBeInstanceOf(Error);
        await vi.advanceTimersByTimeAsync(timeoutMs - 1);

        expect(client.pending.size).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await rejection;
        await expect(request).rejects.toMatchObject({
          constructor: RPCResponseTimeoutError,
          name: "RPCResponseTimeoutError",
          message: `RPC response timed out after ${timeoutMs}ms: ${method}`,
          cause: { method, timeoutMs },
        });
        expect(client.pending.size).toBe(0);
      } finally {
        client.close();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [StagehandMethods.pageGoto.name, 25_000],
    [StagehandMethods.pageReload.name, 25_000],
    [StagehandMethods.pageGoBack.name, 25_000],
    [StagehandMethods.pageGoForward.name, 25_000],
    [StagehandMethods.pageWaitForLoadState.name, 25_000],
    [StagehandMethods.pageWaitForSelector.name, 40_000],
    [StagehandMethods.pagePDF.name, 40_000],
    [StagehandMethods.pageSnapshot.name, 30_000],
    [StagehandMethods.pageWebMCPTools.name, 11_000],
  ])("uses the operation default plus transport grace for %s", (method, timeout) => {
    expect(rpcResponseTimeoutMs(method, {})).toBe(timeout);
  });

  it.each([
    "page.pdf",
    "page.snapshot",
    "page.screenshot",
    "page.wait_for_selector",
    "page.wait_for_function",
  ])("honors explicit %s deadlines and allows disabling them", (method) => {
    expect(rpcResponseTimeoutMs(method, { options: { timeout: 250 } })).toBe(10_250);
    expect(rpcResponseTimeoutMs(method, { options: { timeout: 45_000 } })).toBe(55_000);
    expect(rpcResponseTimeoutMs(method, { options: { timeout: 2_147_473_647 } })).toBe(
      2_147_483_647,
    );
    expect(rpcResponseTimeoutMs(method, { options: { timeout: 0 } })).toBeUndefined();
  });

  it("leaves function waits without a response deadline by default", () => {
    expect(rpcResponseTimeoutMs(StagehandMethods.pageWaitForFunction.name, {})).toBeUndefined();
    expect(
      rpcResponseTimeoutMs(StagehandMethods.pageWaitForFunction.name, { options: {} }),
    ).toBeUndefined();
  });

  it.each(Object.values(StagehandMethods).filter(({ name }) => name.startsWith("locator.")))(
    "uses the effective locator timeout plus delivery grace for $name",
    ({ name }) => {
      expect(rpcResponseTimeoutMs(name, {})).toBe(30_000);
      expect(rpcResponseTimeoutMs(name, { options: {} })).toBe(30_000);
      expect(rpcResponseTimeoutMs(name, { options: { timeout: 50 } })).toBe(10_050);
      expect(rpcResponseTimeoutMs(name, { options: { timeout: 0 } })).toBeUndefined();
    },
  );

  it("preserves a locator timeout's name, message, and error envelope", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    const pending = client.send(StagehandMethods.locatorCount, {
      pageId: "page-1",
      selector: "button",
    });
    const error = {
      code: JSONRPCErrorCodes.internalError,
      message: "locator.count timed out after 20000ms while resolving frame",
      data: { name: "TimeoutError" },
    };
    const rejected = expect(pending).rejects.toMatchObject({
      name: "TimeoutError",
      message: error.message,
      cause: error,
    });
    await cdp.receive({ jsonrpc: "2.0", id: 1, error });
    await rejected;
    expect(client.pending.size).toBe(0);
    client.close();
  });

  it.each([undefined, 50, 0, 2_147_483_648])(
    "waits for a locator response with timeout %s",
    async (timeout) => {
      vi.useFakeTimers();
      const cdp = new ManualCDPTransport();
      const client = new RPCClient(cdp);
      try {
        const pending = client.send(StagehandMethods.locatorCount, {
          pageId: "page-1",
          selector: "button",
          ...(timeout === undefined ? {} : { options: { timeout } }),
        });
        if (timeout === 0) {
          await vi.advanceTimersByTimeAsync(60_000);
          expect(client.pending.size).toBe(1);
          await cdp.receive({ jsonrpc: "2.0", id: 1, result: 2 });
          await expect(pending).resolves.toBe(2);
        } else {
          const rejected = expect(pending).rejects.toThrow(
            `RPC response timed out after ${(timeout ?? 20_000) + 10_000}ms: locator.count`,
          );
          await vi.advanceTimersByTimeAsync((timeout ?? 20_000) + 10_000 - 1);
          expect(client.pending.size).toBe(1);
          await vi.advanceTimersByTimeAsync(1);
          await rejected;
        }
        expect(client.pending.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        client.close();
        vi.useRealTimers();
      }
    },
  );

  it("waits for a screenshot response with timeout 0", async () => {
    vi.useFakeTimers();
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    try {
      const pending = client.send(StagehandMethods.pageScreenshot, {
        pageId: "page-1",
        options: { timeout: 0 },
      });
      void pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.pending.size).toBe(1);
      await cdp.receive({ jsonrpc: "2.0", id: 1, result: { data: "AQ==" } });
      await expect(pending).resolves.toEqual({ data: "AQ==" });
      expect(client.pending.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it.each([undefined, 50, 0, 2_147_483_648])(
    "waits for a selector response with timeout %s",
    async (timeout) => {
      vi.useFakeTimers();
      const cdp = new ManualCDPTransport();
      const client = new RPCClient(cdp);
      try {
        const pending = client.send(StagehandMethods.pageWaitForSelector, {
          pageId: "page-1",
          selector: "button",
          ...(timeout === undefined ? {} : { options: { timeout } }),
        });
        void pending.catch(() => {});
        if (timeout === 0) {
          await vi.advanceTimersByTimeAsync(60_000);
          expect(client.pending.size).toBe(1);
          await cdp.receive({ jsonrpc: "2.0", id: 1, result: { matched: true } });
          await expect(pending).resolves.toEqual({ matched: true });
        } else {
          const rejected = expect(pending).rejects.toThrow(
            `RPC response timed out after ${(timeout ?? 30_000) + 10_000}ms: page.wait_for_selector`,
          );
          await vi.advanceTimersByTimeAsync((timeout ?? 30_000) + 10_000 - 1);
          expect(client.pending.size).toBe(1);
          await vi.advanceTimersByTimeAsync(1);
          await rejected;
        }
        expect(client.pending.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        client.close();
        vi.useRealTimers();
      }
    },
  );

  it("does not impose response deadlines on operations that were unbounded in v3", () => {
    const methods = [
      StagehandMethods.stagehandInit.name,
      StagehandMethods.stagehandClose.name,
      StagehandMethods.stagehandAct.name,
      StagehandMethods.stagehandExtract.name,
      StagehandMethods.stagehandObserve.name,
      StagehandMethods.contextNewPage.name,
      StagehandMethods.contextAddInitScript.name,
      StagehandMethods.contextSetExtraHTTPHeaders.name,
      StagehandMethods.contextGetDomainPolicy.name,
      StagehandMethods.contextSetDomainPolicy.name,
      StagehandMethods.contextCookies.name,
      StagehandMethods.contextAddCookies.name,
      StagehandMethods.contextClearCookies.name,
      StagehandMethods.contextClipboardReadText.name,
      StagehandMethods.contextClipboardWriteText.name,
      StagehandMethods.contextClipboardClear.name,
      StagehandMethods.contextClipboardPaste.name,
      StagehandMethods.contextClipboardCopy.name,
      StagehandMethods.contextClipboardCut.name,
      StagehandMethods.pageClose.name,
      StagehandMethods.pageEvaluate.name,
      StagehandMethods.pageScreenshot.name,
      StagehandMethods.pageWebMCPInvocationResult.name,
    ];

    for (const method of methods) {
      expect(rpcResponseTimeoutMs(method, {}), method).toBeUndefined();
    }
  });

  it.each([
    {
      name: "an Act operation timeout",
      method: StagehandMethods.stagehandAct,
      params: {
        pageId: "page-1",
        instruction: "click the button",
        options: { timeout: 30_000 },
      },
    },
    {
      name: "a callback batch timeout",
      method: StagehandMethods.stagehandCallbackBatch,
      params: {
        callbackSource: "async () => undefined",
        options: { timeout: 30_000 },
      },
    },
    {
      name: "page.waitForTimeout",
      method: StagehandMethods.pageWaitForTimeout,
      params: { pageId: "page-1", ms: 30_000 },
    },
    {
      name: "a WebMCP result timeout",
      method: StagehandMethods.pageWebMCPInvocationResult,
      params: {
        pageId: "page-1",
        invocationId: "invocation-1",
        options: { timeout: 30_000 },
      },
    },
  ])("derives the JSON-RPC deadline from $name", async ({ method, params }) => {
    vi.useFakeTimers();
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);

    try {
      const request = client.send(method, params);
      const rejection = expect(request).rejects.toThrow(
        `RPC response timed out after 40000ms: ${method.name}`,
      );
      await vi.advanceTimersByTimeAsync(39_999);

      expect(client.pending.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(client.pending.size).toBe(0);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("keeps the maximum callback batch deadline within Chromium's timer limit", () => {
    expect(
      rpcResponseTimeoutMs(StagehandMethods.stagehandCallbackBatch.name, {
        options: { timeout: MAX_CALLBACK_BATCH_TIMEOUT_MS },
      }),
    ).toBe(2_147_483_647);
  });

  it("rejects initialization RPCs that have no lifecycle signal", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);

    try {
      await expect(
        client.send(StagehandMethods.stagehandInit, {
          protocolVersion: STAGEHAND_PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "1.0.0" },
          browserCdpUrl: "ws://cdp.test",
        }),
      ).rejects.toThrow("stagehand.init requires an initialization lifecycle signal");
      expect(cdp.sent).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  it("lets initialization RPCs inherit the outer lifecycle deadline", async () => {
    vi.useFakeTimers();
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    const controller = new AbortController();

    try {
      const request = client.sendStagehandInit(
        {
          protocolVersion: STAGEHAND_PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "1.0.0" },
          browserCdpUrl: "ws://cdp.test",
        },
        controller.signal,
      );
      const rejection = expect(request).rejects.toThrow("initialization deadline expired");
      await vi.advanceTimersByTimeAsync(60_000);

      expect(client.pending.size).toBe(1);
      controller.abort(new Error("initialization deadline expired"));
      await rejection;
      expect(client.pending.size).toBe(0);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("rejects pending requests when the client closes", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    const request = client.send(StagehandMethods.contextPages, {});
    const reason = new Error("transport closed");

    client.close(reason);

    await expect(request).rejects.toBe(reason);
    expect(client.pending.size).toBe(0);
  });

  it("removes incoming SDK request handlers when the RPC client closes", async () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);
    let calls = 0;
    client.onRequest(UppercaseMethod, async ({ value }) => {
      calls += 1;
      return { value };
    });

    client.close();
    await client.receive({
      jsonrpc: "2.0",
      id: 6,
      method: UppercaseMethod.name,
      params: { value: "closed" },
    });

    expect(calls).toBe(0);
    expect(cdp.sent).toStrictEqual([]);
  });

  it.each(["resolve", "reject"])(
    "provides incoming context and ignores a late %s after close",
    async (outcome) => {
      const cdp = new ManualCDPTransport();
      const client = new RPCClient(cdp);
      let receivedContext: RPCRequestContext | undefined;
      let resolve!: (result: { value: string }) => void;
      let reject!: (error: Error) => void;
      client.onRequest(UppercaseMethod, (_params, requestContext) => {
        receivedContext = requestContext;
        return new Promise((done, fail) => {
          resolve = done;
          reject = fail;
        });
      });
      const pending = cdp.receive({
        jsonrpc: "2.0",
        id: 91,
        method: UppercaseMethod.name,
        params: { value: "pending" },
      });
      expect(receivedContext?.requestId).toBe(91);
      expect(receivedContext?.signal.aborted).toBe(false);
      const reason = new Error("connection closed");
      client.close(reason);
      expect(receivedContext?.signal.reason).toBe(reason);
      if (outcome === "resolve") resolve({ value: "finished" });
      else reject(new Error("late failure"));
      await pending;
      expect(cdp.sent).toEqual([]);
    },
  );

  it("can close without taking ownership of the CDP transport", () => {
    const cdp = new ManualCDPTransport();
    const client = new RPCClient(cdp);

    client.close(new Error("detached"), { closeTransport: false });

    expect(client.closed).toBe(true);
    expect(cdp.closeCalls).toBe(0);
  });
});
