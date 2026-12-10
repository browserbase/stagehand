import type {
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import type { Progress } from "../../understudy/progress.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type DecisionQuestion =
  | { type: "choice"; instructions: JsonValue; criteria: Record<string, JsonValue> }
  | { type: "noul"; instructions: JsonValue; criteria?: { true: JsonValue; false: JsonValue } };

export type DecisionChoiceAnswer = {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
};

export type DecisionNoulAnswer = { type: "noul"; noul: number };

export type DecisionAnswer = DecisionChoiceAnswer | DecisionNoulAnswer;

export type DecisionResponse = {
  model: string;
  answers: Record<string, DecisionAnswer>;
  usage: { inputTokens: number; outputTokens: number };
  durationMs: number;
};

export class DecisionRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionRequestError";
  }
}

export type DecisionPort = {
  decide(
    input: Omit<DecisionRequestParams, "remainingTimeoutMs">,
    progress: Progress,
    signal: AbortSignal,
  ): Promise<DecisionRequestResult>;
  maxQuestions?: number;
  maxChoices?: number;
};

const ASK_TIMEOUT_MS = 15_000;

export type Decide = ((
  state: JsonValue,
  questions: Record<string, DecisionQuestion>,
) => Promise<DecisionResponse>) & { maxChoices?: number };

const text = (value: JsonValue): string =>
  typeof value === "string" ? value : JSON.stringify(value);

function encode(question: DecisionQuestion) {
  if (question.type === "choice") {
    return {
      type: "choice" as const,
      instructions: text(question.instructions),
      criteria: Object.fromEntries(
        Object.entries(question.criteria).map(([id, criterion]) => [id, text(criterion) || null]),
      ),
    };
  }
  const { criteria } = question;
  return {
    type: "boolean" as const,
    instructions: criteria
      ? `${text(question.instructions)} Yes means: ${text(criteria.true)}. No means: ${text(criteria.false)}.`
      : text(question.instructions),
  };
}

export function decideThrough(port: DecisionPort, progress: Progress, source: string): Decide {
  const decide: Decide = async (state, questions) => {
    const startedAt = Date.now();
    const asked = Object.keys(questions);
    const size = port.maxQuestions ?? Math.max(1, asked.length);
    const chunks: string[][] = [];
    for (let start = 0; start < asked.length; start += size) {
      chunks.push(asked.slice(start, start + size));
    }
    const failed = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(ASK_TIMEOUT_MS), failed.signal]);
    const results = await Promise.all(
      chunks.map((chunk) =>
        port.decide(
          {
            state: [{ type: "text", text: text(state) || "{}" }],
            questions: Object.fromEntries(chunk.map((key) => [key, encode(questions[key]!)])),
            metadata: { source },
          },
          progress,
          signal,
        ),
      ),
    ).catch((error: unknown) => {
      // The other chunks of this ask are of no use once one has failed.
      failed.abort();
      throw error;
    });
    const result = {
      answers: Object.assign({}, ...results.map((part) => part.answers)) as Record<
        string,
        DecisionRequestResult["answers"][string]
      >,
      diagnostics: results[0]?.diagnostics,
      usage: {
        inputTokens: results.reduce((sum, part) => sum + (part.usage?.inputTokens ?? 0), 0),
        outputTokens: results.reduce((sum, part) => sum + (part.usage?.outputTokens ?? 0), 0),
      },
    };
    const answers: Record<string, DecisionAnswer> = {};
    for (const key of asked) {
      const question = questions[key]!;
      const answer = result.answers[key];
      // A refused question stays unanswered: reading it fails, and a caller that does not need it goes on.
      if (answer?.type === "refusal") continue;
      if (!answer) {
        throw new DecisionRequestError(`Decision model gave no answer for "${key}"`);
      }
      if (question.type === "noul" && answer.type === "boolean") {
        answers[key] = { type: "noul", noul: answer.probability };
      } else if (question.type === "choice" && answer.type === "choice") {
        const listed = answer.probabilities?.[answer.choice];
        const confidence = answer.confidence ?? listed;
        if (confidence === undefined) {
          throw new DecisionRequestError(`Decision model gave no probability for "${key}"`);
        }
        answers[key] = {
          type: "choice",
          choice: answer.choice,
          probabilities: { ...(answer.probabilities ?? { [answer.choice]: confidence }) },
          confidence,
        };
      } else {
        throw new DecisionRequestError(`Decision model answered "${key}" with the wrong type`);
      }
    }
    const diagnostics = result.diagnostics as { modelId?: unknown } | undefined;
    return {
      model: typeof diagnostics?.modelId === "string" ? diagnostics.modelId : "",
      answers,
      usage: result.usage,
      durationMs: Date.now() - startedAt,
    };
  };
  decide.maxChoices = port.maxChoices;
  return decide;
}

/** Question caps the providers document; a larger request is split over the same state. */
const MAX_QUESTIONS: Record<string, number> = { openai: 64, perplexity: 128 };

export function providerLimits(modelName: string): { maxQuestions?: number } {
  const maxQuestions = MAX_QUESTIONS[modelName.slice(0, modelName.indexOf("/"))];
  return maxQuestions === undefined ? {} : { maxQuestions };
}

export function choiceAnswer(response: DecisionResponse, key: string): DecisionChoiceAnswer {
  const answer = response.answers[key];
  if (!answer || !("choice" in answer)) {
    throw new DecisionRequestError(`Decision response is missing choice answer "${key}"`);
  }
  return answer;
}

export function noulAnswer(response: DecisionResponse, key: string): DecisionNoulAnswer {
  const answer = response.answers[key];
  if (!answer || !("noul" in answer)) {
    throw new DecisionRequestError(`Decision response is missing noul answer "${key}"`);
  }
  return answer;
}
