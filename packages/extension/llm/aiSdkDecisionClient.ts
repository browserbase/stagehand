import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai";
import {
  experimental_decide,
  Experimental_DecisionRefusalError,
  type Experimental_DecisionModel,
  type Experimental_DecisionQuestion,
} from "ai";
import {
  DecisionModelProviderSchema,
  DecisionQuestionTypeSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionAnswer,
  DecisionModelConfig,
  DecisionQuestionType,
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import { boundFetch } from "./boundFetch.js";

/** A decision model instance, as opposed to an ID the AI SDK would resolve through a gateway. */
export type AiSdkDecisionModel = Extract<Experimental_DecisionModel, { doDecide: unknown }>;

type DecisionRequest = Omit<DecisionRequestParams, "remainingTimeoutMs">;

export function createAiSdkDecisionModel(config: DecisionModelConfig): AiSdkDecisionModel {
  const separator = config.modelName.indexOf("/");
  const provider = DecisionModelProviderSchema.parse(config.modelName.slice(0, separator));
  const modelId = config.modelName.slice(separator + 1);
  const connection = {
    apiKey: config.apiKey,
    headers: config.headers,
    fetch: boundFetch,
  };

  switch (provider) {
    case "openai":
      return createOpenAI(connection).decisionModel(modelId);
    case "google":
      return createGoogleGenerativeAI(connection).decisionModel(modelId);
    case "anthropic":
      // The runtime calls from a browser extension, & Anthropic rejects browser-origin
      // requests without this opt-in header.
      return createAnthropic({
        ...connection,
        headers: {
          ...connection.headers,
          "anthropic-dangerous-direct-browser-access": "true",
        },
      }).decisionModel(modelId);
    case "typesafe-ai":
      return createTypeSafeAi(connection).decisionModel(modelId);
  }
}

/** The question types Stagehand can ask that this model can answer. */
export function supportedDecisionQuestionTypes(model: AiSdkDecisionModel): DecisionQuestionType[] {
  return DecisionQuestionTypeSchema.options.filter((type) =>
    model.supportedQuestionTypes.includes(type),
  );
}

export async function decideWithAiSdk(
  model: AiSdkDecisionModel,
  request: DecisionRequest,
  signal: AbortSignal,
): Promise<DecisionRequestResult> {
  const questions: Record<string, Experimental_DecisionQuestion> = {};
  for (const [id, question] of Object.entries(request.questions))
    questions[id] =
      question.type === "choice"
        ? { type: "choice", instructions: question.instructions, criteria: question.criteria }
        : { type: "boolean", instructions: question.instructions };

  let result: Awaited<ReturnType<typeof experimental_decide>>;
  try {
    result = await experimental_decide({
      model,
      state: request.state.map((part) => ({ type: "text" as const, text: part.text })),
      questions,
      abortSignal: signal,
      // Stagehand does not retry inference; the action's own deadline bounds the call.
      maxRetries: 0,
    });
  } catch (error) {
    if (!Experimental_DecisionRefusalError.isInstance(error)) throw error;
    // The AI SDK reports a refusal for the whole call & discards the other answers.
    return {
      answers: Object.fromEntries(
        Object.keys(request.questions).map((id) => [id, { type: "refusal" as const }]),
      ),
    };
  }

  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    const answer = (result.answers as Record<string, unknown>)[id] as
      | { type: "choice"; choice: string; probabilities?: Record<string, number> }
      | { type: "boolean"; probability: number }
      | undefined;
    if (answer?.type === "choice" && question.type === "choice") {
      const confidence = providerConfidence(result.providerMetadata, id);
      answers[id] = {
        type: "choice",
        choice: answer.choice,
        ...(isCompleteDistribution(question.criteria, answer.choice, answer.probabilities)
          ? { probabilities: answer.probabilities }
          : {}),
        ...(confidence === undefined ? {} : { confidence }),
      };
    } else if (answer?.type === "boolean" && question.type === "boolean") {
      answers[id] = { type: "boolean", probability: answer.probability };
    } else {
      throw new Error(`Decision model returned no usable answer for question "${id}"`);
    }
  }

  const usage = Object.fromEntries(
    (["inputTokens", "outputTokens", "totalTokens"] as const).flatMap((field) => {
      const count = result.usage[field];
      return Number.isSafeInteger(count) && count! >= 0 ? [[field, count!]] : [];
    }),
  );
  return {
    answers,
    ...(Object.keys(usage).length ? { usage } : {}),
    diagnostics: { provider: model.provider, modelId: result.response.modelId },
  };
}

/**
 * A provider's distribution is passed on only when it would satisfy Stagehand's own checks.
 * A quirk in one provider's optional output should not fail the user's action.
 */
function isCompleteDistribution(
  criteria: Readonly<Record<string, unknown>>,
  choice: string,
  probabilities: Record<string, number> | undefined,
): probabilities is Record<string, number> {
  if (!probabilities) return false;
  const ids = Object.keys(criteria);
  const scores = Object.entries(probabilities);
  return (
    scores.length === ids.length &&
    ids.every((id) => Object.hasOwn(probabilities, id)) &&
    scores.every(([, value]) => typeof value === "number" && value >= 0 && value <= 1) &&
    Object.hasOwn(probabilities, choice) &&
    scores.every(([, value]) => value <= probabilities[choice]!)
  );
}

/** Providers report confidence under their own metadata key, as a map from question ID. */
function providerConfidence(metadata: unknown, questionId: string): number | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  for (const provider of Object.values(metadata)) {
    const confidence = (provider as { confidence?: unknown } | null)?.confidence;
    if (typeof confidence !== "object" || confidence === null) continue;
    const value = (confidence as Record<string, unknown>)[questionId];
    if (typeof value === "number" && value >= 0 && value <= 1) return value;
  }
  return undefined;
}
