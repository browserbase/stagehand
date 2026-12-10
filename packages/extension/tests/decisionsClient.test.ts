import { describe, expect, it, vi } from "vitest";
import type {
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import {
  choiceAnswer,
  decideThrough,
  providerLimits,
  type DecisionPort,
  type DecisionQuestion,
} from "../services/decisions/client.js";
import type { Progress } from "../understudy/progress.js";

type Request = Omit<DecisionRequestParams, "remainingTimeoutMs">;

const progress = {} as Progress;

function port(
  answer: (request: Request) => DecisionRequestResult["answers"],
  limits: { maxQuestions?: number; maxChoices?: number } = {},
) {
  const decide = vi.fn(
    async (request: Request, _progress: Progress, _signal: AbortSignal) =>
      ({
        answers: answer(request),
        usage: { inputTokens: 7, outputTokens: 1 },
        diagnostics: { modelId: "jev-latest" },
      }) satisfies DecisionRequestResult,
  );
  return { port: { decide, ...limits } satisfies DecisionPort, decide };
}

const PICK: Record<string, DecisionQuestion> = {
  best: {
    type: "choice",
    instructions: { question: "Which element?", note: "Pick one" },
    criteria: { "0-3": { role: "button", name: "Save" }, "0-4": "Cancel", none_match: "" },
  },
  visible: {
    type: "noul",
    instructions: "Is the dialog open?",
    criteria: { true: "a dialog is shown", false: "no dialog" },
  },
};

describe("decideThrough", () => {
  it("sends the state as text and the questions in the protocol's shape", async () => {
    const { port: model, decide } = port(() => ({
      best: { type: "choice", choice: "0-3", probabilities: { "0-3": 0.9, "0-4": 0.1 } },
      visible: { type: "boolean", probability: 0.8 },
    }));

    const response = await decideThrough(
      model,
      progress,
      "test",
    )({ instruction: "click Save" }, PICK);

    const [request, , signal] = decide.mock.calls[0]!;
    expect(request).toEqual({
      state: [{ type: "text", text: '{"instruction":"click Save"}' }],
      questions: {
        best: {
          type: "choice",
          instructions: '{"question":"Which element?","note":"Pick one"}',
          criteria: { "0-3": '{"role":"button","name":"Save"}', "0-4": "Cancel", none_match: null },
        },
        visible: {
          type: "boolean",
          instructions: "Is the dialog open? Yes means: a dialog is shown. No means: no dialog.",
        },
      },
      metadata: { source: "test" },
    });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(response).toMatchObject({
      model: "jev-latest",
      usage: { inputTokens: 7, outputTokens: 1 },
      answers: {
        best: { choice: "0-3", confidence: 0.9, probabilities: { "0-3": 0.9, "0-4": 0.1 } },
        visible: { type: "noul", noul: 0.8 },
      },
    });
  });

  it("prefers the provider's confidence and accepts an answer with no distribution", async () => {
    const { port: model } = port(() => ({
      best: { type: "choice", choice: "0-4", confidence: 0.6 },
    }));
    const response = await decideThrough(model, progress, "test")({}, { best: PICK.best! });
    expect(response.answers.best).toEqual({
      type: "choice",
      choice: "0-4",
      confidence: 0.6,
      probabilities: { "0-4": 0.6 },
    });
  });

  it("splits a request over the model's declared question limit and sums usage", async () => {
    const { port: model, decide } = port(
      (request) =>
        Object.fromEntries(
          Object.keys(request.questions).map((key) => [key, { type: "boolean", probability: 1 }]),
        ),
      { maxQuestions: 2 },
    );
    const questions = Object.fromEntries(
      ["a", "b", "c"].map((key) => [key, { type: "noul" as const, instructions: key }]),
    );

    const response = await decideThrough(model, progress, "test")({}, questions);

    expect(decide.mock.calls.map(([request]) => Object.keys(request.questions))).toEqual([
      ["a", "b"],
      ["c"],
    ]);
    expect(Object.keys(response.answers)).toEqual(["a", "b", "c"]);
    expect(response.usage.inputTokens).toBe(14);
  });

  it("leaves a refused question unanswered, so only reading it fails", async () => {
    const { port: model } = port(() => ({
      best: { type: "refusal" },
      visible: { type: "boolean", probability: 0.1 },
    }));
    const response = await decideThrough(model, progress, "test")({}, PICK);
    expect(response.answers).toEqual({ visible: { type: "noul", noul: 0.1 } });
    expect(() => choiceAnswer(response, "best")).toThrow('missing choice answer "best"');
  });

  it.each([
    [
      "a choice with no probability",
      { best: { type: "choice", choice: "0-3" } } as const,
      'gave no probability for "best"',
    ],
    [
      "the wrong answer type",
      { best: { type: "boolean", probability: 1 } } as const,
      'answered "best" with the wrong type',
    ],
    ["a missing answer", {} as const, 'gave no answer for "best"'],
  ])("fails the ask on %s", async (_name, answers, message) => {
    const { port: model } = port(() => answers);
    await expect(decideThrough(model, progress, "test")({}, { best: PICK.best! })).rejects.toThrow(
      message,
    );
  });

  it("splits at the question caps OpenAI and Perplexity document", () => {
    expect(providerLimits("openai/gpt-6-luna")).toEqual({ maxQuestions: 64 });
    expect(providerLimits("perplexity/pplx-decider-v1-27b")).toEqual({ maxQuestions: 128 });
    expect(providerLimits("typesafe-ai/jev-latest")).toEqual({});
  });

  it("stops the other chunks of an ask once one has failed", async () => {
    const signals: AbortSignal[] = [];
    const model: DecisionPort = {
      maxQuestions: 1,
      decide: async (request, _progress, signal) => {
        signals.push(signal);
        if ("a" in request.questions) throw new Error("decision request failed (500)");
        return new Promise(() => {});
      },
    };
    const questions = Object.fromEntries(
      ["a", "b"].map((key) => [key, { type: "noul" as const, instructions: key }]),
    );

    await expect(decideThrough(model, progress, "test")({}, questions)).rejects.toThrow("500");
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("carries the declared choice limit for the pick to size its shards", () => {
    const { port: model } = port(() => ({}), { maxChoices: 50 });
    expect(decideThrough(model, progress, "test").maxChoices).toBe(50);
  });
});
