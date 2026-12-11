import type {
  DecisionModelLimits,
  DecisionModelProvider,
} from "@browserbasehq/stagehand-protocol/types";

/**
 * What one decision request may hold. Internal to the extension: only `maxChoices` &
 * `maxQuestions` can be declared by a user, & only for a `decide` callback.
 */
export type DecisionRequestLimits = {
  /** The most choices in one question. */
  maxChoices: number;
  /** The most questions in one request, when the model has such a limit. */
  maxQuestions?: number;
  /** How much shared state Stagehand aims to put in one request, in characters. */
  targetStateChars: number;
  /** How much shared state the model accepts in one request, in characters. */
  maxStateChars: number;
};

/**
 * Stagehand cannot count a provider's tokens. Page trees are dense with IDs & punctuation, so a
 * token is taken to be 3 characters when turning a provider's limit into a ceiling.
 */
const CHARS_PER_TOKEN = 3;

/**
 * About 6,000 tokens: enough for the context near a request's candidates, & far below what any
 * provider accepts. It is the same for every model, so a request does not depend on the provider.
 */
export const DECISION_STATE_TARGET_CHARS = 24_000;

/** The tightest documented limit, TypeSafe's 32k tokens for the state & any one question. */
const CONSERVATIVE_STATE_CEILING_CHARS = 30_000 * CHARS_PER_TOKEN;

/** Every documented provider allows 255 choices in a question. */
const MAX_CHOICES = 255;

/**
 * From each provider's documentation. OpenAI & Anthropic do not state an input size, so they
 * take the conservative ceiling. Anthropic's decision model is a language model answering a JSON
 * schema, & documents no limits of its own.
 */
const providerLimits: Record<
  DecisionModelProvider,
  Omit<DecisionRequestLimits, "targetStateChars">
> = {
  openai: {
    maxChoices: MAX_CHOICES,
    maxQuestions: 400,
    maxStateChars: CONSERVATIVE_STATE_CEILING_CHARS,
  },
  // 262,144 tokens across the state & all questions.
  google: { maxChoices: MAX_CHOICES, maxQuestions: 1000, maxStateChars: 250_000 * CHARS_PER_TOKEN },
  anthropic: { maxChoices: MAX_CHOICES, maxStateChars: CONSERVATIVE_STATE_CEILING_CHARS },
  "typesafe-ai": { maxChoices: MAX_CHOICES, maxStateChars: CONSERVATIVE_STATE_CEILING_CHARS },
};

/** The limits for a model Stagehand calls itself. */
export function decisionLimitsForProvider(provider: DecisionModelProvider): DecisionRequestLimits {
  return { ...providerLimits[provider], targetStateChars: DECISION_STATE_TARGET_CHARS };
}

/** The limits for a `decide` callback: what it declared, & conservative values for the rest. */
export function decisionLimitsForCallback(declared?: DecisionModelLimits): DecisionRequestLimits {
  return {
    maxChoices: declared?.maxChoices ?? MAX_CHOICES,
    ...(declared?.maxQuestions === undefined ? {} : { maxQuestions: declared.maxQuestions }),
    targetStateChars: DECISION_STATE_TARGET_CHARS,
    maxStateChars: CONSERVATIVE_STATE_CEILING_CHARS,
  };
}
