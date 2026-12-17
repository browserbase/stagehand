import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSONRPCMessage } from "@browserbasehq/stagehand-protocol/json-rpc/types";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import { DecisionRequestParamsSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionQuestion,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import { wireSchema } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import wireFixture from "../../protocol/tests/fixtures/decision-wire.json" with { type: "json" };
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
  decideWithClientDecision,
  requestDecision,
  DecisionModelConfigurationError,
  DecisionModelNotConfiguredError,
} from "../clients/decisionClient.js";
import { createStagehandRuntime } from "../runtime.js";
import { Progress, runWithProgress } from "../understudy/progress.js";
import { RPCRouter } from "../rpcRouter.js";
import { createCallbackBatchController } from "../callbackBatch.js";
import { inProcessCallbackExecutor } from "./helpers/inProcessCallbackExecutor.js";
import * as apc from "../understudy/annotatedPageContent/query.js";
import type { CDPSessionLike } from "../understudy/cdp.js";
import { Frame } from "../understudy/frame.js";
import { Locator } from "../understudy/locator.js";
import type { Page } from "../understudy/page.js";

const fixture = {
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
  results: wireFixture.results.map((result) => ({
    ...result,
    answers: { target: result.answers["Target_ID-1"] },
  })),
};

const input = () =>
  wireSchema(DecisionRequestParamsSchema, StagehandMethods.decisionRequest.paramsWire).parse(
    fixture.params,
  );

const choiceQuestion = (count: number): DecisionQuestion => ({
  type: "choice",
  instructions: "Pick a target",
  criteria: Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index), null])),
});
const booleanQuestion: DecisionQuestion = {
  type: "boolean",
  instructions: "Does a target match?",
};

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
    clientDecisionRequest: (params, signal) => requestDecision(rpc, params, signal),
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
    decide(progress?: Progress, signal?: AbortSignal, params = input()) {
      return runWithProgress(progress ?? { name: "decide", timeout: 1500 }, (context) =>
        runtime.decide(params, context, signal),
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
    "round-trips %j through runtime & public SDK configuration",
    async (wireResult) => {
      const result = wireSchema(
        StagehandMethods.decisionRequest.result,
        StagehandMethods.decisionRequest.resultWire,
      ).parse(wireResult);
      const decide = vi.fn<ClientDecisionModel["decide"]>((request, context) => {
        expect(request).toEqual({
          state: input().state,
          questions: input().questions,
        });
        expect(request).not.toHaveProperty("remainingTimeoutMs");
        expect(context.requestId).toEqual(expect.any(Number));
        expect(context.signal.aborted).toBe(false);
        expect(context.remainingMs()).toBeGreaterThan(0);
        expect(context.remainingMs()).toBeLessThanOrEqual(1500);
        return result;
      });
      const bridge = await connect({ decide });
      try {
        expect(bridge.messages[0]).toMatchObject({
          method: "stagehand.init",
          params: { decision_model: { source: "client", supports: ["choice", "boolean"] } },
        });
        expect(JSON.stringify(bridge.messages[0])).not.toContain("decide");
        await expect(bridge.decide()).resolves.toEqual(result);
        expect(decide).toHaveBeenCalledOnce();
      } finally {
        await bridge.close();
      }
    },
  );

  it("passes mixed questions, reordered answers, capabilities, and limits across the connection", async () => {
    const params = wireSchema(
      DecisionRequestParamsSchema,
      StagehandMethods.decisionRequest.paramsWire,
    ).parse(wireFixture.params);
    const method = StagehandMethods.decisionRequest;
    const result = wireSchema(method.result, method.resultWire).parse(wireFixture.results[0]);
    result.answers = Object.fromEntries(Object.entries(result.answers).reverse());
    const decide = vi.fn<ClientDecisionModel["decide"]>(() => result);
    const bridge = await connect({
      decide,
      supports: ["boolean", "choice"],
      limits: { maxChoices: 255, maxQuestions: 400 },
    });
    try {
      expect(bridge.messages[0]).toMatchObject({
        params: {
          decision_model: {
            source: "client",
            supports: ["boolean", "choice"],
            limits: { max_choices: 255, max_questions: 400 },
          },
        },
      });
      await expect(bridge.decide(undefined, undefined, params)).resolves.toEqual(result);
      const { remainingTimeoutMs: _, ...expected } = params;
      expect(decide.mock.calls[0]![0]).toEqual(expected);
      expect(
        bridge.workerMessages.find(
          (message) => "method" in message && message.method === "decision.request",
        ),
      ).toMatchObject({
        params: {
          state: wireFixture.params.state,
          questions: wireFixture.params.questions,
          metadata: wireFixture.params.metadata,
        },
      });
    } finally {
      await bridge.close();
    }
  });

  it.each<{
    name: string;
    config: Omit<ClientDecisionModel, "decide">;
    questions: Record<string, DecisionQuestion>;
  }>([
    {
      name: "default supports and omitted limits",
      config: {},
      questions: { target: choiceQuestion(256), match: booleanQuestion },
    },
    {
      name: "explicit choice-only support",
      config: { supports: ["choice"] },
      questions: { target: choiceQuestion(2) },
    },
    {
      name: "explicit boolean-only support",
      config: { supports: ["boolean"], limits: { maxChoices: 1 } },
      questions: { match: booleanQuestion },
    },
    {
      name: "exact limits with maxChoices applied to each question separately",
      config: { limits: { maxChoices: 2, maxQuestions: 3 } },
      questions: { first: choiceQuestion(2), second: choiceQuestion(2), match: booleanQuestion },
    },
    {
      name: "omitted maxChoices with maxQuestions set",
      config: { limits: { maxQuestions: 1 } },
      questions: { target: choiceQuestion(256) },
    },
    {
      name: "omitted maxQuestions with maxChoices set",
      config: { limits: { maxChoices: 1 } },
      questions: { first: choiceQuestion(1), second: choiceQuestion(1), match: booleanQuestion },
    },
  ])("dispatches requests within $name", async ({ config, questions }) => {
    const result: DecisionRequestResult = {
      answers: Object.fromEntries(
        Object.keys(questions).map((id) => [id, { type: "refusal" as const }]),
      ),
    };
    const decide = vi.fn<ClientDecisionModel["decide"]>(() => result);
    const bridge = await connect({ ...config, decide });
    try {
      await expect(bridge.decide(undefined, undefined, { ...input(), questions })).resolves.toEqual(
        result,
      );
      expect(decide).toHaveBeenCalledOnce();
    } finally {
      await bridge.close();
    }
  });

  it.each<{
    name: string;
    config: Omit<ClientDecisionModel, "decide">;
    questions: Record<string, DecisionQuestion>;
    message: string;
  }>([
    {
      name: "an unsupported boolean question after a supported choice question",
      config: { supports: ["choice"] },
      questions: { target: choiceQuestion(2), match: booleanQuestion },
      message:
        'Decision question "match" requires type "boolean", which is not in the configured decision model supports list: choice',
    },
    {
      name: "an unsupported choice question",
      config: { supports: ["boolean"] },
      questions: { target: choiceQuestion(2) },
      message:
        'Decision question "target" requires type "choice", which is not in the configured decision model supports list: boolean',
    },
    {
      name: "too many questions including boolean questions",
      config: { limits: { maxQuestions: 1 } },
      questions: { target: choiceQuestion(2), match: booleanQuestion },
      message:
        "Decision request has 2 questions, exceeding the configured decision model maxQuestions limit of 1",
    },
    {
      name: "too many choices in a later question",
      config: { limits: { maxChoices: 2 } },
      questions: { first: choiceQuestion(2), match: booleanQuestion, last: choiceQuestion(3) },
      message:
        'Decision question "last" has 3 choices, exceeding the configured decision model maxChoices limit of 2',
    },
  ])("rejects $name before dispatch", async ({ config, questions, message }) => {
    const decide = vi.fn<ClientDecisionModel["decide"]>(() => ({ answers: {} }));
    const bridge = await connect({ ...config, decide });
    try {
      await expect(bridge.decide(undefined, undefined, { ...input(), questions })).rejects.toEqual(
        new DecisionModelConfigurationError(message),
      );
      expect(decide).not.toHaveBeenCalled();
      expect(
        bridge.workerMessages.filter(
          (message) => "method" in message && message.method === "decision.request",
        ),
      ).toHaveLength(0);
    } finally {
      await bridge.close();
    }
  });

  it.each(
    (["SDK", "callback batch"] as const).flatMap((entry) =>
      (
        [
          { name: "default supports", config: { limits: { maxChoices: 2, maxQuestions: 2 } } },
          {
            name: "choice-only support",
            config: { supports: ["choice"] },
            error: 'requires type "boolean"',
          },
          {
            name: "one-question limit",
            config: { limits: { maxQuestions: 1 } },
            error: "maxQuestions limit of 1",
          },
        ] satisfies { name: string; config: Omit<ClientDecisionModel, "decide">; error?: string }[]
      ).map(({ name, config, error }) => ({
        entry,
        name,
        config,
        error,
      })),
    ),
  )("runs a prompt action through $entry with $name", async ({ entry, config, error }) => {
    const decide = vi.fn<ClientDecisionModel["decide"]>(({ questions }) => ({
      answers: {
        target: {
          type: "choice",
          choice:
            questions.target!.type === "choice"
              ? Object.keys(questions.target!.criteria)[0]!
              : "invalid",
        },
        match: { type: "boolean", probability: 1 },
      },
    }));
    const bridge = await connect({ ...config, decide });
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
        candidates: [
          { id: "7", description: "Save button" },
          { id: "8", description: "Cancel button" },
        ],
        targetsById: new Map([
          ["7", { frameId: "main", session, backendNodeId: 42 }],
          ["8", { frameId: "main", session, backendNodeId: 43 }],
        ]),
        tree: 'region: "Settings"\n  [7] button: "Save"\n  [8] button: "Cancel"',
      });
      const action = vi.spyOn(Locator.prototype, "click").mockResolvedValue();
      const run = async () => {
        if (entry === "SDK") {
          const publicPage = await bridge.stagehand.browser.context.activePage();
          await publicPage!.getByPrompt("save settings").click({ timeout: 1000 });
        } else {
          const callback = async ({ page }: import("../callbackBatch.js").CallbackStagehand) => {
            await page.getByPrompt("save settings").click({ timeout: 1000 });
          };
          await createCallbackBatchController(bridge.router, inProcessCallbackExecutor).run(
            { callbackSource: callback.toString(), input: null, options: { timeout: 1500 } },
            {
              logger: bridge.runtime.logger,
              telemetryScope: Symbol("prompt-callback-test"),
              runtimeAttachments: { callback },
            },
          );
        }
      };
      if (error) {
        await expect(run()).rejects.toThrow(error);
        expect(capture).not.toHaveBeenCalled();
        expect(decide).not.toHaveBeenCalled();
        expect(action).not.toHaveBeenCalled();
        expect(
          bridge.workerMessages.filter(
            (message) => "method" in message && message.method === "decision.request",
          ),
        ).toHaveLength(0);
        return;
      }
      await run();
      expect(capture).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
      expect(decide).toHaveBeenCalledOnce();
      expect(decide.mock.calls[0]![0]).toEqual({
        state: [
          {
            type: "text",
            text: 'region: "Settings"\n  [7] button: "Save"\n  [8] button: "Cancel"',
          },
        ],
        questions: {
          target: {
            type: "choice",
            instructions: expect.stringContaining('They described the element as "save settings".'),
            criteria: { "7": null, "8": null },
          },
          match: {
            type: "boolean",
            instructions: expect.stringContaining(
              "Is that element one of the elements marked with an [ID]?",
            ),
          },
        },
        metadata: { source: "getByPrompt", operation: "click" },
      });
      expect(decide.mock.calls[0]![0].questions.target!.instructions).toContain("click action");
      expect(
        bridge.workerMessages.filter(
          (message) => "method" in message && message.method === "decision.request",
        ),
      ).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await bridge.close();
    }
  });

  it("reports missing configuration without dispatching inference", async () => {
    const bridge = await connect();
    try {
      expect(bridge.messages[0]).not.toHaveProperty("params.decision_model");
      await expect(bridge.decide()).rejects.toBeInstanceOf(DecisionModelNotConfiguredError);
    } finally {
      await bridge.close();
    }
    await expect(
      runWithProgress({ name: "decide", timeout: 0 }, (progress) =>
        createStagehandRuntime().decide(input(), progress),
      ),
    ).rejects.toBeInstanceOf(DecisionModelNotConfiguredError);
  });

  it.each(["invalid answer", "provider failure"])(
    "preserves %s as an error across the connection",
    async (failure) => {
      const bridge = await connect({
        decide() {
          if (failure === "provider failure") throw new Error("provider unavailable");
          return { answers: { target: { type: "choice", choice: "unknown" } } };
        },
      });
      try {
        await expect(bridge.decide()).rejects.toThrow(
          failure === "provider failure" ? "provider unavailable" : "Answered choice must belong",
        );
      } finally {
        await bridge.close();
      }
    },
  );

  it("validates answers in the runtime against the original request", async () => {
    const request = vi.fn(async (params): Promise<DecisionRequestResult> => {
      params.questions.target.criteria = { injected: null };
      return { answers: { target: { type: "choice", choice: "injected" } } };
    });
    await expect(
      runWithProgress({ name: "decide", timeout: 0 }, (progress) =>
        decideWithClientDecision(request, input(), progress),
      ),
    ).rejects.toThrow("Answered choice must belong");
  });
  it("shares the caller's remaining deadline & emits one cancellation", async () => {
    vi.useFakeTimers();
    const started = Promise.withResolvers<DecisionContext>();
    const late = Promise.withResolvers<DecisionRequestResult>();
    const bridge = await connect({
      decide: (_, context) => {
        started.resolve(context);
        return late.promise;
      },
    });
    const progress = new Progress("click", 100);
    try {
      await vi.advanceTimersByTimeAsync(40);
      const result = bridge.decide(progress);
      const rejected = expect(result).rejects.toMatchObject({ name: "TimeoutError" });
      const context = await started.promise;
      const request = bridge.workerMessages.find(
        (message) => "method" in message && message.method === "decision.request",
      );
      expect(request).toMatchObject({ params: { remaining_timeout_ms: 60 } });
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
      late.resolve({
        answers: { target: { type: "choice", choice: "Billing_Save-1" } },
      });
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
      const late = Promise.withResolvers<DecisionRequestResult>();
      const bridge = await connect({
        decide: (_, context) => {
          started.resolve(context);
          return late.promise;
        },
      });
      const progress = new Progress("click", 0);
      const caller = new AbortController();
      const release = bridge.runtime.acquireStagehandInstanceRequest();
      const result = bridge.decide(progress, caller.signal).finally(release);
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
        expect(
          bridge.workerMessages.filter(
            (message) => "method" in message && message.method === "decision.cancel",
          ),
        ).toEqual([
          expect.objectContaining({
            params: { request_id: context.requestId, reason: "cancelled" },
          }),
        ]);
        late.reject(new Error("late provider error"));
        await Promise.resolve();
      } finally {
        progress.dispose();
        await bridge.close();
      }
    },
  );

  it.each(["replaced", "reconnected"])(
    "accepts decisions again after the browser connection is %s",
    async (change) => {
      const result: DecisionRequestResult = { answers: { target: { type: "refusal" } } };
      const bridge = await connect({ decide: () => result });
      try {
        if (change === "reconnected") await bridge.runtime.disconnectBrowser();
        await bridge.runtime.replaceBrowserConnection({ cdpUrl: "ws://browser.example" });
        await expect(bridge.decide()).resolves.toEqual(result);
      } finally {
        await bridge.close();
      }
    },
  );

  it("does not start a decision for a prompt action that began before a reconnect", async () => {
    const decide = vi.fn<ClientDecisionModel["decide"]>(() => ({
      answers: {
        target: { type: "choice", choice: "7" },
        match: { type: "boolean", probability: 1 },
      },
    }));
    const bridge = await connect({ decide });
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
      vi.spyOn(apc, "queryAnnotatedPageContentCandidates").mockImplementation(async () => {
        // The connection is replaced while this action is still capturing the page.
        await bridge.runtime.replaceBrowserConnection({ cdpUrl: "ws://browser.example" });
        return {
          candidates: [{ id: "7", description: "Save button" }],
          targetsById: new Map([["7", { frameId: "main", session, backendNodeId: 42 }]]),
          tree: '[7] button: "Save"',
        };
      });
      const action = vi.spyOn(Locator.prototype, "click").mockResolvedValue();
      const publicPage = await bridge.stagehand.browser.context.activePage();
      await expect(publicPage!.getByPrompt("save").click({ timeout: 1000 })).rejects.toThrow(
        "Browser connection replaced",
      );
      expect(decide).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await bridge.close();
    }
  });

  it.each(["dispose", "close"])(
    "does not start a decision for a request still in flight during %s",
    async (stop) => {
      const decide = vi.fn<ClientDecisionModel["decide"]>(() => ({
        answers: { target: { type: "refusal" } },
      }));
      const bridge = await connect({ decide });
      // A request that began before shutdown, such as one still capturing the page.
      const release = bridge.runtime.acquireStagehandInstanceRequest();
      const stopping =
        stop === "dispose" ? bridge.runtime.disposeStagehandInstance() : bridge.runtime.close();
      try {
        // Closing also clears the instance at once, so the request finds no decision model.
        await expect(bridge.decide()).rejects.toThrow(
          stop === "dispose" ? "Stagehand instance disposed" : "decision model was not configured",
        );
        expect(decide).not.toHaveBeenCalled();
      } finally {
        release();
        await stopping;
        await bridge.close();
      }
    },
  );

  it("rejects an already cancelled call without dispatch & omits unlimited wire deadlines", async () => {
    const decide = vi.fn<ClientDecisionModel["decide"]>(() => ({
      answers: { target: { type: "refusal" } },
    }));
    const bridge = await connect({ decide });
    const progress = new Progress("decide", 0);
    try {
      await expect(bridge.decide(progress, AbortSignal.abort())).rejects.toThrow();
      expect(decide).not.toHaveBeenCalled();
      expect(
        bridge.workerMessages.some(
          (message) => "method" in message && message.method === "decision.request",
        ),
      ).toBe(false);
      await expect(bridge.decide(progress)).resolves.toEqual({
        answers: { target: { type: "refusal" } },
      });
      const request = bridge.workerMessages.find(
        (message) => "method" in message && message.method === "decision.request",
      );
      expect(request).not.toHaveProperty("params.remaining_timeout_ms");
    } finally {
      progress.dispose();
      await bridge.close();
    }
  });
});
