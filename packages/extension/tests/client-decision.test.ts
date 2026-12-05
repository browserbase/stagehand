import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSONRPCMessage } from "@browserbasehq/stagehand-protocol/json-rpc/types";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import { DecisionChooseParamsSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type { DecisionChooseResult } from "@browserbasehq/stagehand-protocol/types";
import { wireSchema } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import fixture from "../../protocol/tests/fixtures/decision-wire.json" with { type: "json" };
import {
  Stagehand,
  type ClientDecisionModel,
  type DecisionContext,
} from "../../sdk-ts/src/index.js";
import { createBrowserFactoriesForTest } from "../../sdk-ts/src/browser/factories.js";
import type { CDPClient } from "../../sdk-ts/src/cdpClient.js";
import { ChromeRuntimeClient } from "../clients/chromeRuntimeClient.js";
import { RPCClient } from "../clients/rpcClient.js";
import {
  chooseWithClientDecision,
  requestDecision,
  DecisionModelNotConfiguredError,
} from "../clients/decisionClient.js";
import { createStagehandRuntime } from "../runtime.js";
import { Progress, runWithProgress } from "../understudy/progress.js";
import { RPCRouter } from "../rpcRouter.js";
import { createCallbackBatchController } from "../callbackBatch.js";
import * as apc from "../understudy/annotatedPageContent/query.js";
import type { CDPSessionLike } from "../understudy/cdp.js";
import { Frame } from "../understudy/frame.js";
import { Locator } from "../understudy/locator.js";
import type { Page } from "../understudy/page.js";

const input = () => wireSchema(DecisionChooseParamsSchema).parse(fixture.params);

async function connect(decisionModel?: ClientDecisionModel) {
  const messages: JSONRPCMessage[] = [];
  const workerMessages: JSONRPCMessage[] = [];
  const clientTransport = {
    webSocketDebuggerUrl: "ws://browser.example",
    onmessage: undefined as ((message: unknown) => void | Promise<void>) | undefined,
    async send(message: JSONRPCMessage) {
      messages.push(message);
      await workerTransport.receive(JSON.stringify(message));
    },
    async close() {},
    async sendCommand() {
      return {};
    },
  };
  const workerTransport = new ChromeRuntimeClient(
    {
      send(payload: string) {
        workerMessages.push(JSON.parse(payload));
        void clientTransport.onmessage?.(JSON.parse(payload));
      },
    },
    "send",
  );
  const runtime = createStagehandRuntime({
    clientDecisionChoose: (params, signal) => requestDecision(rpc, params, signal),
    browserSessionFactory: async () => ({
      connected: true,
      pages: () => [],
      activePage: async () => undefined,
      setActivePage: async () => {},
      addInitScript: async () => {},
      setExtraHTTPHeaders: async () => {},
      getDomainPolicy: () => null,
      setDomainPolicy: async () => {},
      cookies: async () => [],
      addCookies: async () => {},
      clearCookies: async () => {},
      clipboard: {
        readText: async () => "",
        writeText: async () => {},
        clear: async () => {},
        paste: async () => {},
        copy: async () => {},
        cut: async () => {},
      },
      newPage: async () => {
        throw new Error("Not used by this test");
      },
      close: async () => {},
    }),
  });
  const router = new RPCRouter(runtime);
  const rpc = new RPCClient(workerTransport, router);
  const { localBrowser } = createBrowserFactoriesForTest({
    connectCdp: async () => clientTransport as unknown as CDPClient,
  });
  const browser = await localBrowser.connect({ cdpUrl: clientTransport.webSocketDebuggerUrl });
  const stagehand = await Stagehand.create({
    browser,
    ...(decisionModel ? { decisionModel } : {}),
  });
  return {
    runtime,
    router,
    stagehand,
    messages,
    workerMessages,
    rpc,
    choose(progress?: Progress, signal?: AbortSignal) {
      return runWithProgress(progress ?? { name: "choose", timeout: 1500 }, (context) =>
        runtime.chooseDecision(input(), context, signal),
      );
    },
    async close() {
      await stagehand.close();
      await browser.close();
      rpc.close();
    },
  };
}

describe("client decision requests", () => {
  afterEach(() => vi.useRealTimers());
  it.each(fixture.results)(
    "round-trips $status through runtime & public SDK configuration",
    async (wireResult) => {
      const result = wireSchema(
        StagehandMethods.decisionChoose.result,
        StagehandMethods.decisionChoose.resultWire,
      ).parse(wireResult);
      const choose = vi.fn<ClientDecisionModel["choose"]>((request, context) => {
        expect(request).toEqual({
          input: input().input,
          instructions: input().instructions,
          choices: input().choices,
        });
        expect(request).not.toHaveProperty("timeoutMs");
        expect(context.requestId).toEqual(expect.any(Number));
        expect(context.signal.aborted).toBe(false);
        expect(context.remainingMs()).toBeGreaterThan(0);
        expect(context.remainingMs()).toBeLessThanOrEqual(1500);
        return result;
      });
      const bridge = await connect({ choose });
      try {
        expect(bridge.messages[0]).toMatchObject({
          method: "stagehand.init",
          params: { decision_model: { source: "client" } },
        });
        expect(JSON.stringify(bridge.messages[0])).not.toContain("choose");
        await expect(bridge.choose()).resolves.toEqual(result);
        expect(choose).toHaveBeenCalledOnce();
      } finally {
        await bridge.close();
      }
    },
  );

  it.each(["SDK", "callback batch"] as const)(
    "uses the registered decision callback for a prompt action through %s",
    async (entry) => {
      const choose = vi.fn<ClientDecisionModel["choose"]>(({ choices }) => ({
        status: "answered",
        id: choices[0]!.id,
      }));
      const bridge = await connect({ choose });
      try {
        const session = { id: "main-session" } as CDPSessionLike;
        const page = {
          pageId: "p",
          browserIsRemote: false,
          logger: bridge.runtime.logger,
          mainFrameId: () => "main",
          mainFrame: () => new Frame(session, "main", "p", false, bridge.runtime.logger),
          getSessionForFrame: () => session,
          registry: { frames: new Map([["main", { lastSeen: { loaderId: "loader" } }]]) },
        } as unknown as Page;
        vi.spyOn(bridge.runtime, "contextActivePage").mockResolvedValue({ pageId: "p" });
        vi.spyOn(bridge.runtime, "resolveUnderstudyPage").mockReturnValue(page);
        const capture = vi.spyOn(apc, "queryAnnotatedPageContentCandidates").mockResolvedValue({
          candidates: [{ id: "7", description: "Save button" }],
          targetsById: new Map([["7", { frameId: "main", session, backendNodeId: 42 }]]),
          tree: 'region: "Settings"\n  [7] button: "Save"',
          unresolvedCount: 0,
        });
        const action = vi.spyOn(Locator.prototype, "click").mockResolvedValue();
        if (entry === "SDK") {
          const publicPage = await bridge.stagehand.browser.context.activePage();
          await publicPage!.getByPrompt("save settings").click({ timeout: 1000 });
        } else {
          const callback = async ({ page }: import("../callbackBatch.js").CallbackStagehand) => {
            await page.getByPrompt("save settings").click({ timeout: 1000 });
          };
          await createCallbackBatchController(bridge.router).run(
            { callbackSource: callback.toString(), input: null, options: { timeout: 1500 } },
            {
              logger: bridge.runtime.logger,
              telemetryScope: Symbol("prompt-callback-test"),
              runtimeAttachments: { callback },
            },
          );
        }
        expect(capture).toHaveBeenCalledOnce();
        expect(action).toHaveBeenCalledOnce();
        expect(choose).toHaveBeenCalledOnce();
        expect(choose.mock.calls[0]![0]).toEqual({
          input: 'region: "Settings"\n  [7] button: "Save"',
          instructions: expect.stringContaining('They described the element as "save settings".'),
          choices: [{ id: "7" }, { id: "0" }],
        });
        expect(choose.mock.calls[0]![0].instructions).toContain("click action");
        expect(choose.mock.calls[0]![0].instructions).toContain('ID "0"');
        expect(
          bridge.workerMessages.filter(
            (message) => "method" in message && message.method === "decision.choose",
          ),
        ).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
        await bridge.close();
      }
    },
  );

  it("reports missing configuration without dispatching inference", async () => {
    const bridge = await connect();
    try {
      expect(bridge.messages[0]).not.toHaveProperty("params.decision_model");
      await expect(bridge.choose()).rejects.toBeInstanceOf(DecisionModelNotConfiguredError);
    } finally {
      await bridge.close();
    }
    await expect(
      runWithProgress({ name: "choose", timeout: 0 }, (progress) =>
        createStagehandRuntime().chooseDecision(input(), progress),
      ),
    ).rejects.toBeInstanceOf(DecisionModelNotConfiguredError);
  });

  it.each(["invalid answer", "provider failure"])(
    "preserves %s as an error across the connection",
    async (failure) => {
      const bridge = await connect({
        choose() {
          if (failure === "provider failure") throw new Error("provider unavailable");
          return { status: "answered", id: "unknown" };
        },
      });
      try {
        await expect(bridge.choose()).rejects.toThrow(
          failure === "provider failure" ? "provider unavailable" : "Answered ID must belong",
        );
      } finally {
        await bridge.close();
      }
    },
  );

  it("validates answers in the runtime against the original request", async () => {
    const request = vi.fn(async (params): Promise<DecisionChooseResult> => {
      params.choices[0].id = "injected";
      return { status: "answered", id: "injected" };
    });
    await expect(
      runWithProgress({ name: "choose", timeout: 0 }, (progress) =>
        chooseWithClientDecision(request, input(), progress),
      ),
    ).rejects.toThrow("Answered ID must belong");
  });
  it("shares the caller's remaining deadline & emits one cancellation", async () => {
    vi.useFakeTimers();
    const started = Promise.withResolvers<DecisionContext>();
    const late = Promise.withResolvers<DecisionChooseResult>();
    const bridge = await connect({
      choose: (_, context) => {
        started.resolve(context);
        return late.promise;
      },
    });
    const progress = new Progress("click", 100);
    try {
      await vi.advanceTimersByTimeAsync(40);
      const result = bridge.choose(progress);
      const rejected = expect(result).rejects.toMatchObject({ name: "TimeoutError" });
      const context = await started.promise;
      const request = bridge.workerMessages.find(
        (message) => "method" in message && message.method === "decision.choose",
      );
      expect(request).toMatchObject({ params: { timeout_ms: 60 } });
      await vi.advanceTimersByTimeAsync(60);
      await rejected;
      expect(context.signal.aborted).toBe(true);
      expect(
        bridge.workerMessages.filter(
          (message) => "method" in message && message.method === "decision.cancel",
        ),
      ).toEqual([
        expect.objectContaining({ params: { request_id: context.requestId, reason: "timeout" } }),
      ]);
      expect(bridge.rpc.pending.size).toBe(0);
      late.resolve({ status: "answered", id: "Billing_Save-1" });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.rpc.pending.size).toBe(0);
    } finally {
      progress.dispose();
      await bridge.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["caller", "dispose", "disconnect", "close"])(
    "stops pending inference on %s without waiting for the provider",
    async (stop) => {
      const started = Promise.withResolvers<DecisionContext>();
      const late = Promise.withResolvers<DecisionChooseResult>();
      const bridge = await connect({
        choose: (_, context) => {
          started.resolve(context);
          return late.promise;
        },
      });
      const progress = new Progress("click", 0);
      const caller = new AbortController();
      const release = bridge.runtime.acquireStagehandInstanceRequest();
      const result = bridge.choose(progress, caller.signal).finally(release);
      const rejected = expect(result).rejects.toThrow();
      const context = await started.promise;
      try {
        if (stop === "caller") caller.abort(new Error("caller cancelled"));
        else if (stop === "dispose") await bridge.runtime.disposeStagehandInstance();
        else if (stop === "disconnect") await bridge.runtime.disconnectBrowser();
        else await bridge.runtime.close();
        await rejected;
        expect(context.signal.aborted).toBe(true);
        expect(bridge.rpc.pending.size).toBe(0);
        late.reject(new Error("late provider error"));
        await Promise.resolve();
      } finally {
        progress.dispose();
        await bridge.close();
      }
    },
  );

  it("rejects an already cancelled call without dispatch & omits unlimited wire deadlines", async () => {
    const choose = vi.fn<ClientDecisionModel["choose"]>(() => ({ status: "refused" }));
    const bridge = await connect({ choose });
    const progress = new Progress("choose", 0);
    try {
      await expect(bridge.choose(progress, AbortSignal.abort())).rejects.toThrow();
      expect(choose).not.toHaveBeenCalled();
      expect(
        bridge.workerMessages.some(
          (message) => "method" in message && message.method === "decision.choose",
        ),
      ).toBe(false);
      await expect(bridge.choose(progress)).resolves.toEqual({ status: "refused" });
      const request = bridge.workerMessages.find(
        (message) => "method" in message && message.method === "decision.choose",
      );
      expect(request).not.toHaveProperty("params.timeout_ms");
    } finally {
      progress.dispose();
      await bridge.close();
    }
  });
});
