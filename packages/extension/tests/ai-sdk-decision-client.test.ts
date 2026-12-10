import { APICallError } from "ai";
import { Experimental_DecisionMockModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import {
  createDecisionRequestResultSchema,
  DecisionRequestParamsSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import type { DecisionRequestParams } from "@browserbasehq/stagehand-protocol/types";
import { boundFetch } from "../llm/boundFetch.js";
import {
  createAiSdkDecisionModel,
  decideWithAiSdk,
  supportedDecisionQuestionTypes,
  type AiSdkDecisionModel,
} from "../llm/aiSdkDecisionClient.js";

vi.mock("../llm/boundFetch.js", () => ({ boundFetch: vi.fn() }));

type DoDecide = AiSdkDecisionModel["doDecide"];
type ModelResult = Awaited<ReturnType<DoDecide>>;

const request: DecisionRequestParams = DecisionRequestParamsSchema.parse({
  state: [{ type: "text", text: '[1] button: "Save billing"\n[2] button: "Save profile"' }],
  questions: {
    target: {
      type: "choice",
      instructions: "Which element should receive the click?",
      criteria: { "1": null, "2": "Save button in profile settings" },
    },
    match: { type: "boolean", instructions: "Does any element match?" },
  },
  metadata: { source: "getByPrompt", operation: "click" },
});

function mockModel(doDecide: DoDecide) {
  const call = vi.fn(doDecide);
  return {
    call,
    model: new Experimental_DecisionMockModelV4({
      provider: "test-provider",
      modelId: "test-model",
      supportedQuestionTypes: ["choice", "score", "boolean"],
      doDecide: call,
    }),
  };
}

const answered = (overrides: Partial<ModelResult> = {}): ModelResult => ({
  answers: {
    target: { type: "choice", choice: "1", probabilities: { "1": 0.9, "2": 0.1 } },
    match: { type: "boolean", probability: 0.95 },
  },
  usage: { inputTokens: 120, outputTokens: 0 },
  warnings: [],
  response: { modelId: "test-model-2026" },
  ...overrides,
});

describe("AI SDK decision client", () => {
  it("sends the state & questions unchanged, with the caller's signal", async () => {
    const { model, call } = mockModel(async () => answered());
    const controller = new AbortController();
    await decideWithAiSdk(model, request, controller.signal);
    expect(call).toHaveBeenCalledOnce();
    const options = call.mock.calls[0]![0];
    expect(options.state).toEqual([{ type: "text", text: request.state[0]!.text }]);
    expect(options.questions).toEqual({
      target: {
        type: "choice",
        instructions: "Which element should receive the click?",
        criteria: { "1": null, "2": "Save button in profile settings" },
      },
      match: { type: "boolean", instructions: "Does any element match?" },
    });
    expect(options.abortSignal).toBe(controller.signal);
    // Request metadata is for callbacks to route on; a provider has no use for it.
    expect(JSON.stringify(options)).not.toContain("getByPrompt");
  });

  it("returns a result that passes Stagehand's own validation", async () => {
    const { model } = mockModel(async () =>
      answered({ providerMetadata: { "test-provider": { confidence: { target: 0.9 } } } }),
    );
    const result = await decideWithAiSdk(model, request, new AbortController().signal);
    expect(result).toEqual({
      answers: {
        target: {
          type: "choice",
          choice: "1",
          probabilities: { "1": 0.9, "2": 0.1 },
          confidence: 0.9,
        },
        match: { type: "boolean", probability: 0.95 },
      },
      usage: { inputTokens: 120, outputTokens: 0, totalTokens: 120 },
      diagnostics: { provider: "test-provider", modelId: "test-model-2026" },
    });
    expect(createDecisionRequestResultSchema(request).parse(result)).toEqual(result);
  });

  it("leaves out counts & confidence the provider did not report", async () => {
    const { model } = mockModel(async () => {
      const { usage: _, ...result } = answered();
      return {
        ...result,
        answers: { ...result.answers, target: { type: "choice", choice: "2" } },
      };
    });
    const result = await decideWithAiSdk(model, request, new AbortController().signal);
    expect(result.answers.target).toEqual({ type: "choice", choice: "2" });
    expect(result).not.toHaveProperty("usage");
    expect(createDecisionRequestResultSchema(request).parse(result)).toEqual(result);
  });

  it.each([
    ["a missing criterion", { "1": 1 }],
    ["a value above one", { "1": 1.5, "2": 0 }],
    ["a choice that is not the most likely", { "1": 0.4999996, "2": 0.5000004 }],
  ])(
    "passes on a distribution with %s for the result check to reject",
    async (_, probabilities) => {
      const { model } = mockModel(async () =>
        answered({
          answers: {
            target: { type: "choice", choice: "1", probabilities },
            match: { type: "boolean", probability: 0.95 },
          },
        }),
      );
      const result = await decideWithAiSdk(model, request, new AbortController().signal);
      expect(result.answers.target).toEqual({ type: "choice", choice: "1", probabilities });
      expect(createDecisionRequestResultSchema(request).safeParse(result).success).toBe(false);
    },
  );

  it("keeps the other answer when the model refuses one question", async () => {
    const { model, call } = mockModel(async () =>
      answered({
        answers: {
          target: { type: "refusal" },
          match: { type: "boolean", probability: 0 },
        },
      }),
    );
    const result = await decideWithAiSdk(model, request, new AbortController().signal);
    expect(result.answers).toEqual({
      target: { type: "refusal" },
      match: { type: "boolean", probability: 0 },
    });
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 0, totalTokens: 120 });
    expect(createDecisionRequestResultSchema(request).parse(result)).toEqual(result);
    expect(call).toHaveBeenCalledOnce();
  });

  it("returns a refusal for every question the model refuses", async () => {
    const { model, call } = mockModel(async () =>
      answered({ answers: { target: { type: "refusal" }, match: { type: "refusal" } } }),
    );
    const result = await decideWithAiSdk(model, request, new AbortController().signal);
    expect(result.answers).toEqual({ target: { type: "refusal" }, match: { type: "refusal" } });
    expect(call).toHaveBeenCalledOnce();
  });

  it.each([
    ["a missing answer", { target: { type: "choice", choice: "1" } }],
    [
      "an answer of the wrong type",
      { target: { type: "boolean", probability: 1 }, match: { type: "boolean", probability: 1 } },
    ],
  ] as const)("fails on %s", async (_, answers) => {
    const { model } = mockModel(async () => answered({ answers }));
    await expect(decideWithAiSdk(model, request, new AbortController().signal)).rejects.toThrow(
      "no usable answer",
    );
  });

  const failure = (options: { isRetryable: boolean; responseHeaders?: Record<string, string> }) =>
    new APICallError({
      message: "overloaded",
      url: "https://provider.test/decisions",
      requestBodyValues: {},
      statusCode: options.isRetryable ? 503 : 400,
      ...options,
    });

  async function withFakeTimers(run: () => Promise<void>) {
    vi.useFakeTimers();
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  }

  it("retries a retryable provider failure twice, waiting 2 then 4 seconds", () =>
    withFakeTimers(async () => {
      let attempts = 0;
      const { model, call } = mockModel(async () => {
        if (++attempts <= 2) throw failure({ isRetryable: true });
        return answered();
      });
      const pending = decideWithAiSdk(model, request, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(1999);
      expect(call).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(call).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3999);
      expect(call).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).answers.target).toMatchObject({ choice: "1" });
      expect(call).toHaveBeenCalledTimes(3);
    }));

  it("gives up after two retries with the provider's error", () =>
    withFakeTimers(async () => {
      const { model, call } = mockModel(async () => {
        throw failure({ isRetryable: true });
      });
      const rejected = expect(
        decideWithAiSdk(model, request, new AbortController().signal),
      ).rejects.toThrow("overloaded");
      await vi.runAllTimersAsync();
      await rejected;
      expect(call).toHaveBeenCalledTimes(3);
    }));

  it.each([
    ["retry-after-ms", { "Retry-After-Ms": "250" }, 250],
    ["retry-after", { "retry-after": "3" }, 3000],
    ["a wait too long to honor", { "retry-after": "600" }, 2000],
  ])("waits as %s asks before retrying", (_, responseHeaders, waitMs) =>
    withFakeTimers(async () => {
      let attempts = 0;
      const { model, call } = mockModel(async () => {
        if (++attempts === 1) throw failure({ isRetryable: true, responseHeaders });
        return answered();
      });
      const pending = decideWithAiSdk(model, request, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(call).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(call).toHaveBeenCalledTimes(2);
    }),
  );

  it("does not retry a failure the provider marks as final", async () => {
    const { model, call } = mockModel(async () => {
      throw failure({ isRetryable: false });
    });
    await expect(decideWithAiSdk(model, request, new AbortController().signal)).rejects.toThrow(
      "overloaded",
    );
    expect(call).toHaveBeenCalledOnce();
  });

  it("stops retrying when the caller's signal aborts", () =>
    withFakeTimers(async () => {
      const controller = new AbortController();
      const { model, call } = mockModel(async () => {
        throw failure({ isRetryable: true });
      });
      const stopped = new DOMException("Decision timed out", "TimeoutError");
      const rejected = expect(decideWithAiSdk(model, request, controller.signal)).rejects.toBe(
        stopped,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(call).toHaveBeenCalledOnce();
      controller.abort(stopped);
      await rejected;
      await vi.runAllTimersAsync();
      expect(call).toHaveBeenCalledOnce();
    }));

  it("does not call the model when the signal is already aborted", async () => {
    const { model, call } = mockModel(async () => answered());
    const stopped = new DOMException("Decision timed out", "TimeoutError");
    await expect(decideWithAiSdk(model, request, AbortSignal.abort(stopped))).rejects.toBe(stopped);
    expect(call).not.toHaveBeenCalled();
  });

  it("stops when the caller's signal aborts", async () => {
    const controller = new AbortController();
    const { model } = mockModel(
      ({ abortSignal }) =>
        new Promise<ModelResult>((_, reject) => {
          abortSignal!.addEventListener("abort", () => reject(abortSignal!.reason));
        }),
    );
    const pending = decideWithAiSdk(model, request, controller.signal);
    const stopped = new DOMException("Decision timed out", "TimeoutError");
    controller.abort(stopped);
    await expect(pending).rejects.toBe(stopped);
  });

  it("reports only the question types Stagehand can ask", () => {
    const { model } = mockModel(async () => answered());
    expect(supportedDecisionQuestionTypes(model)).toEqual(["choice", "boolean"]);
    expect(
      supportedDecisionQuestionTypes(
        new Experimental_DecisionMockModelV4({ supportedQuestionTypes: ["score", "box"] }),
      ),
    ).toEqual([]);
  });
});

describe("AI SDK decision model creation", () => {
  it.each([
    ["openai/gpt-6-luna", "gpt-6-luna"],
    ["google/gemini-decision-1", "gemini-decision-1"],
    ["anthropic/claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"],
    ["typesafe-ai/jev-latest", "jev-latest"],
    ["perplexity/pplx-decider-v1-27b", "pplx-decider-v1-27b"],
    ["cloudflare/clef", "clef"],
  ] as const)("builds a decision model for %s", (modelName, modelId) => {
    const model = createAiSdkDecisionModel({ modelName, apiKey: "test-key", accountId: "acct" });
    expect(model.modelId).toBe(modelId);
    expect(model.specificationVersion).toBe("v4");
    expect(supportedDecisionQuestionTypes(model)).toEqual(["choice", "boolean"]);
  });

  it("rejects a provider without decision models", () => {
    expect(() =>
      createAiSdkDecisionModel({ modelName: "groq/some-model" as never, apiKey: "test-key" }),
    ).toThrow();
  });

  it.each([
    ["openai/gpt-6-luna", "api.openai.com", "authorization", "Bearer test-key"],
    ["google/gemini-decision-1", "generativelanguage.googleapis.com", "x-goog-api-key", "test-key"],
    ["anthropic/claude-haiku-4-5-20251001", "api.anthropic.com", "x-api-key", "test-key"],
    ["typesafe-ai/jev-latest", "typesafe", "authorization", "Bearer test-key"],
    ["perplexity/pplx-decider-v1-27b", "api.perplexity.ai", "authorization", "Bearer test-key"],
    [
      "cloudflare/clef",
      "api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef",
      "authorization",
      "Bearer test-key",
    ],
  ] as const)(
    "calls %s through the runtime's fetch, with the configured key & headers",
    async (modelName, host, authHeader, authValue) => {
      vi.mocked(boundFetch).mockReset();
      vi.mocked(boundFetch).mockResolvedValue(new Response("{}", { status: 400 }));
      const model = createAiSdkDecisionModel({
        modelName,
        apiKey: "test-key",
        accountId: "acct",
        headers: { "X-Trace": "abc", "anthropic-dangerous-direct-browser-access": "false" },
      });
      await expect(decideWithAiSdk(model, request, new AbortController().signal)).rejects.toThrow();
      expect(boundFetch).toHaveBeenCalledOnce();
      const [url, init] = vi.mocked(boundFetch).mock.calls[0]!;
      expect(typeof url === "string" ? url : "").toContain(host);
      const headers = new Headers(init?.headers);
      expect(headers.get(authHeader)).toBe(authValue);
      expect(headers.get("x-trace")).toBe("abc");
      // Anthropic rejects browser-origin requests without this, so a user header cannot unset it.
      expect(headers.get("anthropic-dangerous-direct-browser-access")).toBe(
        modelName.startsWith("anthropic/") ? "true" : "false",
      );
      expect(typeof init?.body === "string" ? init.body : "").toContain("Save billing");
    },
  );
});
