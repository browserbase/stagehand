import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createPerplexity } from "@ai-sdk/perplexity";
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai";
import { APICallError, type Experimental_DecisionModel } from "ai";
import {
  DecisionModelProviderSchema,
  DecisionQuestionTypeSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionAnswer,
  DecisionModelConfig,
  DecisionModelProvider,
  DecisionQuestionType,
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import { boundFetch } from "./boundFetch.js";
import { createCloudflareDecisionModel } from "./cloudflareDecisionModel.js";

/** A decision model instance, as opposed to an ID the AI SDK would resolve through a gateway. */
export type AiSdkDecisionModel = Extract<Experimental_DecisionModel, { doDecide: unknown }>;

type DecisionRequest = Omit<DecisionRequestParams, "remainingTimeoutMs">;

export function decisionModelProvider(config: DecisionModelConfig): DecisionModelProvider {
  return DecisionModelProviderSchema.parse(
    config.modelName.slice(0, config.modelName.indexOf("/")),
  );
}

export function createAiSdkDecisionModel(config: DecisionModelConfig): AiSdkDecisionModel {
  const provider = decisionModelProvider(config);
  const modelId = config.modelName.slice(config.modelName.indexOf("/") + 1);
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
    case "perplexity":
      return createPerplexity(connection).decisionModel(modelId);
    case "cloudflare":
      return createCloudflareDecisionModel({ ...connection, accountId: config.accountId }, modelId);
  }
}

export function supportedDecisionQuestionTypes(model: AiSdkDecisionModel): DecisionQuestionType[] {
  return DecisionQuestionTypeSchema.options.filter((type) =>
    model.supportedQuestionTypes.includes(type),
  );
}

type DecideOptions = Parameters<AiSdkDecisionModel["doDecide"]>[0];
type Questions = {
  -readonly [Id in keyof DecideOptions["questions"]]: DecideOptions["questions"][Id];
};

/**
 * Calls the model's `doDecide`, not `experimental_decide`: the wrapper throws when any question
 * is refused & discards the other answers, & a prompt with no match needs the one that remains.
 */
export async function decideWithAiSdk(
  model: AiSdkDecisionModel,
  request: DecisionRequest,
  signal: AbortSignal,
): Promise<DecisionRequestResult> {
  const questions: Questions = {};
  for (const [id, question] of Object.entries(request.questions))
    questions[id] =
      question.type === "choice"
        ? { type: "choice", instructions: question.instructions, criteria: question.criteria }
        : { type: "boolean", instructions: question.instructions };

  const result = await retryProviderCall(
    () =>
      model.doDecide({
        state: request.state.map((part) => ({ type: "text" as const, text: part.text })),
        questions,
        abortSignal: signal,
      }),
    signal,
  );

  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    const answer = result.answers[id];
    if (answer?.type === "refusal") {
      answers[id] = { type: "refusal" };
    } else if (answer?.type === "choice" && question.type === "choice") {
      const confidence = providerConfidence(result.providerMetadata, id);
      answers[id] = {
        type: "choice",
        choice: answer.choice,
        ...(answer.probabilities ? { probabilities: answer.probabilities } : {}),
        ...(confidence === undefined ? {} : { confidence }),
      };
    } else if (answer?.type === "boolean" && question.type === "boolean") {
      answers[id] = { type: "boolean", probability: answer.probability };
    } else {
      throw new Error(`Decision model returned no usable answer for question "${id}"`);
    }
  }

  const { inputTokens, outputTokens } = result.usage ?? {};
  const usage = Object.fromEntries(
    Object.entries({
      inputTokens,
      outputTokens,
      totalTokens:
        inputTokens === undefined || outputTokens === undefined
          ? undefined
          : inputTokens + outputTokens,
    }).filter(([, count]) => Number.isSafeInteger(count) && count! >= 0),
  );
  return {
    answers,
    ...(Object.keys(usage).length ? { usage } : {}),
    diagnostics: { provider: model.provider, modelId: result.response?.modelId ?? model.modelId },
  };
}

// The AI SDK's own defaults, which language model calls get from its wrappers.
const MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY_MS = 2000;
const RETRY_BACKOFF_FACTOR = 2;
const MAX_RETRY_AFTER_MS = 60_000;

async function retryProviderCall<Result>(
  call: () => PromiseLike<Result>,
  signal: AbortSignal,
): Promise<Result> {
  let backoffMs = INITIAL_RETRY_DELAY_MS;
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await call();
    } catch (error) {
      const retryable = APICallError.isInstance(error) && error.isRetryable;
      if (!retryable || attempt >= MAX_RETRIES || signal.aborted) throw error;
      await waitUnlessAborted(retryDelayMs(error.responseHeaders, backoffMs), signal);
      backoffMs *= RETRY_BACKOFF_FACTOR;
    }
  }
}

/** A provider's `retry-after-ms` or `retry-after` header is used when it asks for a short wait. */
function retryDelayMs(headers: Record<string, string> | undefined, backoffMs: number): number {
  const header = (name: string) =>
    Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
  let requestedMs = Number.parseFloat(header("retry-after-ms") ?? "");
  if (Number.isNaN(requestedMs)) {
    const retryAfter = header("retry-after");
    if (retryAfter) {
      const seconds = Number.parseFloat(retryAfter);
      requestedMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
    }
  }
  return requestedMs >= 0 && (requestedMs < MAX_RETRY_AFTER_MS || requestedMs < backoffMs)
    ? requestedMs
    : backoffMs;
}

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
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
