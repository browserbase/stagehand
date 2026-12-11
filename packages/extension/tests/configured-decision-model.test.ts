import { Experimental_DecisionMockModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STAGEHAND_PROTOCOL_VERSION } from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionModelConfig,
  DecisionRequestParams,
  StagehandRpcRequest,
} from "@browserbasehq/stagehand-protocol/types";
import * as aiSdkDecisions from "../llm/aiSdkDecisionClient.js";
import type { AiSdkDecisionModel } from "../llm/aiSdkDecisionClient.js";
import { createStagehandRuntime } from "../runtime.js";
import { RPCRouter } from "../rpcRouter.js";
import * as apc from "../understudy/annotatedPageContent/query.js";
import type { CDPSessionLike } from "../understudy/cdp.js";
import { Frame } from "../understudy/frame.js";
import { Locator } from "../understudy/locator.js";
import type { Page } from "../understudy/page.js";
import { runWithProgress } from "../understudy/progress.js";

type DoDecide = AiSdkDecisionModel["doDecide"];
type ModelResult = Awaited<ReturnType<DoDecide>>;

const config: DecisionModelConfig = { modelName: "openai/gpt-6-luna", apiKey: "test-key" };

const answered = (answers: ModelResult["answers"]): ModelResult => ({ answers, warnings: [] });
const selected = answered({
  target: { type: "choice", choice: "2" },
  match: { type: "boolean", probability: 0.9 },
});

const request: Omit<DecisionRequestParams, "remainingTimeoutMs"> = {
  state: [{ type: "text", text: "tree" }],
  questions: {
    target: { type: "choice", instructions: "Which element?", criteria: { "1": null, "2": null } },
    match: { type: "boolean", instructions: "Does any element match?" },
  },
};

function setup(
  doDecide: DoDecide = async () => selected,
  supportedQuestionTypes: AiSdkDecisionModel["supportedQuestionTypes"] = ["choice", "boolean"],
) {
  const clientDecisionRequest = vi.fn(async () => {
    throw new Error("the client callback must not be used for a configured model");
  });
  const runtime = createStagehandRuntime({ clientDecisionRequest });
  runtime.state.setState({
    status: "initialized",
    initParams: {
      protocolVersion: STAGEHAND_PROTOCOL_VERSION,
      clientInfo: { name: "test", version: "1" },
      logLevel: "off",
      decisionModel: config,
    },
  });
  const model = vi.fn(doDecide);
  const create = vi
    .spyOn(aiSdkDecisions, "createAiSdkDecisionModel")
    .mockImplementation(
      () => new Experimental_DecisionMockModelV4({ supportedQuestionTypes, doDecide: model }),
    );

  const session: CDPSessionLike = {
    id: "session",
    send: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    close: vi.fn(),
  };
  const page = {
    pageId: "p",
    browserIsRemote: false,
    logger: runtime.logger,
    mainFrameId: () => "main",
    mainFrame: () => new Frame(session, "main", "p", false, runtime.logger),
    getSessionForFrame: () => session,
    registry: { frames: new Map([["main", { lastSeen: { loaderId: "loader" } }]]) },
  } as unknown as Page;
  vi.spyOn(runtime, "resolveUnderstudyPage").mockReturnValue(page);
  const query = vi.spyOn(apc, "queryAnnotatedPageContentCandidates").mockResolvedValue({
    candidates: [
      { id: "1", description: 'button: "Save profile"' },
      { id: "2", description: 'button: "Save billing"' },
    ],
    targetsById: new Map([
      ["1", { frameId: "main", session, backendNodeId: 41 }],
      ["2", { frameId: "main", session, backendNodeId: 42 }],
    ]),
    tree: '[1] button: "Save profile"\n[2] button: "Save billing"',
  });
  const click = vi.spyOn(Locator.prototype, "click").mockResolvedValue();
  const router = new RPCRouter(runtime);
  const dispatch = (options?: { timeout: number }) =>
    router.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "locator.click",
      params: {
        page_id: "p",
        prompt: { value: "save billing settings" },
        ...(options ? { options } : {}),
      },
    } as StagehandRpcRequest);
  return { runtime, model, create, clientDecisionRequest, query, click, dispatch };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a decision model the runtime calls itself", () => {
  it("answers a prompt action without the client callback", async () => {
    const { dispatch, model, create, clientDecisionRequest, click } = setup();
    expect(await dispatch()).toEqual({ clicked: true });
    expect(create).toHaveBeenCalledExactlyOnceWith(config);
    expect(model).toHaveBeenCalledOnce();
    const options = model.mock.calls[0]![0];
    expect(options.state).toEqual([
      { type: "text", text: '[1] button: "Save profile"\n[2] button: "Save billing"' },
    ]);
    expect(options.questions).toMatchObject({
      target: { type: "choice", criteria: { "1": null, "2": null } },
      match: { type: "boolean" },
    });
    expect(click).toHaveBeenCalledOnce();
    expect(clientDecisionRequest).not.toHaveBeenCalled();
  });

  it("builds the model once for an initialization", async () => {
    const { dispatch, model, create } = setup();
    await dispatch();
    await dispatch();
    expect(model).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
  });

  it("reports no match from the model's match probability", async () => {
    const { dispatch, click } = setup(async () =>
      answered({
        target: { type: "choice", choice: "2" },
        match: { type: "boolean", probability: 0.25 },
      }),
    );
    await expect(dispatch()).rejects.toMatchObject({
      name: "PromptLocatorNoMatchError",
      message: "No element matched the prompt: the decision model gave a match probability of 0.25",
    });
    expect(click).not.toHaveBeenCalled();
  });

  it("fails as refused when the model refuses a question", async () => {
    const { dispatch, click } = setup(async () =>
      answered({
        target: { type: "refusal" },
        match: { type: "boolean", probability: 1 },
      }),
    );
    await expect(dispatch()).rejects.toMatchObject({ name: "PromptLocatorRefusedError" });
    expect(click).not.toHaveBeenCalled();
  });

  it("reports no match when the model refuses the target & finds no match", async () => {
    const { dispatch, click, model } = setup(async () =>
      answered({
        target: { type: "refusal" },
        match: { type: "boolean", probability: 0 },
      }),
    );
    await expect(dispatch()).rejects.toMatchObject({
      name: "PromptLocatorNoMatchError",
      message: "No element matched the prompt: the decision model gave a match probability of 0",
    });
    expect(model).toHaveBeenCalledOnce();
    expect(click).not.toHaveBeenCalled();
  });

  it("rejects a malformed provider distribution without acting", async () => {
    const { dispatch, click } = setup(async () =>
      answered({
        target: { type: "choice", choice: "2", probabilities: { "2": 1 } },
        match: { type: "boolean", probability: 1 },
      }),
    );
    await expect(dispatch()).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });

  it("rejects an answer outside the supplied criteria without acting", async () => {
    const { dispatch, click } = setup(async () =>
      answered({
        target: { type: "choice", choice: "99" },
        match: { type: "boolean", probability: 1 },
      }),
    );
    await expect(dispatch()).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });

  it("checks the model's question types before capturing the page", async () => {
    const { dispatch, model, query, runtime } = setup(async () => selected, ["choice", "score"]);
    await expect(dispatch()).rejects.toMatchObject({
      name: "DecisionModelConfigurationError",
      message:
        'Decision question "match" requires type "boolean", which is not in the configured decision model supports list: choice',
    });
    expect(query).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    await expect(
      runWithProgress({ name: "decide", timeout: 1000 }, (progress) =>
        runtime.decide(request, progress),
      ),
    ).rejects.toMatchObject({ name: "DecisionModelConfigurationError" });
    expect(model).not.toHaveBeenCalled();
  });

  it("stops the model call at the action's deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const started = Promise.withResolvers<AbortSignal>();
    const { runtime, model } = setup(({ abortSignal }) => {
      started.resolve(abortSignal!);
      return new Promise<ModelResult>(() => {});
    });
    const pending = runWithProgress({ name: "click", timeout: 100 }, (progress) =>
      runtime.decide(request, progress),
    );
    const rejected = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    const signal = await started.promise;
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(signal.aborted).toBe(true);
    expect(model).toHaveBeenCalledOnce();
  });

  it("stops the model call when the instance is disposed, & ignores a late answer", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<ModelResult>();
    const { runtime } = setup(({ abortSignal }) => {
      started.resolve(abortSignal!);
      return late.promise;
    });
    const release = runtime.acquireStagehandInstanceRequest();
    const pending = runWithProgress({ name: "click", timeout: 0 }, (progress) =>
      runtime.decide(request, progress),
    ).finally(release);
    const rejected = expect(pending).rejects.toThrow("Stagehand instance disposed");
    const signal = await started.promise;
    await runtime.disposeStagehandInstance();
    await rejected;
    expect(signal.aborted).toBe(true);
    late.resolve(selected);
    await Promise.resolve();
  });

  describe("provider limits", () => {
    const choices = (count: number): Omit<DecisionRequestParams, "remainingTimeoutMs"> => ({
      state: [{ type: "text", text: "tree" }],
      questions: {
        target: {
          type: "choice",
          instructions: "Which element?",
          criteria: Object.fromEntries(
            Array.from({ length: count }, (_, index) => [String(index + 1), null]),
          ),
        },
      },
    });
    const decide = (
      runtime: ReturnType<typeof setup>["runtime"],
      input: Omit<DecisionRequestParams, "remainingTimeoutMs">,
    ) =>
      runWithProgress({ name: "decide", timeout: 1000 }, (progress) =>
        runtime.decide(input, progress),
      );
    const picked = async () => answered({ target: { type: "choice", choice: "1" } });

    it("rejects more choices than the provider allows, before calling the model", async () => {
      const { runtime, model } = setup(picked);
      await expect(decide(runtime, choices(256))).rejects.toMatchObject({
        name: "DecisionModelConfigurationError",
        message:
          'Decision question "target" has 256 choices, exceeding the configured decision model maxChoices limit of 255',
      });
      expect(model).not.toHaveBeenCalled();
    });

    it("sends as many choices as the provider allows", async () => {
      const { runtime, model } = setup(picked);
      await expect(decide(runtime, choices(255))).resolves.toMatchObject({
        answers: { target: { choice: "1" } },
      });
      expect(model).toHaveBeenCalledOnce();
    });

    it("rejects more questions than the provider allows", async () => {
      const { runtime, model } = setup(picked);
      const questions = Object.fromEntries(
        Array.from({ length: 401 }, (_, index) => [
          `q${index}`,
          { type: "boolean" as const, instructions: "Does it match?" },
        ]),
      );
      await expect(decide(runtime, { ...request, questions })).rejects.toMatchObject({
        name: "DecisionModelConfigurationError",
        message:
          "Decision request has 401 questions, exceeding the configured decision model maxQuestions limit of 400",
      });
      expect(model).not.toHaveBeenCalled();
    });

    it.each([
      ["no limits", undefined, 300, true],
      ["its own limit", { maxChoices: 300 }, 300, true],
      ["its own limit", { maxChoices: 40 }, 41, false],
    ] as const)(
      "leaves a callback that declared %s to its declaration (%j, %i choices)",
      async (_, limits, count, accepted) => {
        const { runtime, clientDecisionRequest } = setup();
        runtime.state.setState({
          status: "initialized",
          initParams: {
            protocolVersion: STAGEHAND_PROTOCOL_VERSION,
            clientInfo: { name: "test", version: "1" },
            logLevel: "off",
            decisionModel: {
              source: "client",
              supports: ["choice", "boolean"],
              ...(limits ? { limits } : {}),
            },
          },
        });
        clientDecisionRequest.mockResolvedValue({
          answers: { target: { type: "choice", choice: "1" } },
        } as never);
        const pending = decide(runtime, choices(count));
        if (accepted) await expect(pending).resolves.toMatchObject({ answers: {} });
        else
          await expect(pending).rejects.toMatchObject({ name: "DecisionModelConfigurationError" });
        expect(clientDecisionRequest).toHaveBeenCalledTimes(accepted ? 1 : 0);
      },
    );
  });

  it("still uses the client callback when one is configured", async () => {
    const { runtime, create, clientDecisionRequest } = setup();
    runtime.state.setState({
      status: "initialized",
      initParams: {
        protocolVersion: STAGEHAND_PROTOCOL_VERSION,
        clientInfo: { name: "test", version: "1" },
        logLevel: "off",
        decisionModel: { source: "client", supports: ["choice", "boolean"] },
      },
    });
    clientDecisionRequest.mockResolvedValue({
      answers: {
        target: { type: "choice", choice: "1" },
        match: { type: "boolean", probability: 1 },
      },
    } as never);
    await expect(
      runWithProgress({ name: "decide", timeout: 1000 }, (progress) =>
        runtime.decide(request, progress),
      ),
    ).resolves.toMatchObject({ answers: { target: { choice: "1" } } });
    expect(clientDecisionRequest).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });
});
