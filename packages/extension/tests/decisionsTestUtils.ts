import {
  DecisionRequestError,
  type Decide,
  type DecisionAnswer,
  type DecisionPort,
} from "../services/decisions/client.js";

type Question = { type?: string; criteria?: object | null };
type Choice = {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
};

const NEUTRAL = [
  "none_match",
  "none_of_these",
  "unset",
  "other",
  "unspecified",
  "nothing",
  "not_scroll",
  "left",
];

export function realisticAnswer<T>(question: Question, answer: T): T | Choice {
  const scripted = answer as Partial<Choice> | null;
  if (!scripted || typeof scripted !== "object" || typeof scripted.choice !== "string") {
    return answer;
  }
  const options = Object.keys(question.criteria ?? {});
  if (options.length === 0 || options.includes(scripted.choice)) return answer;
  const neutral = NEUTRAL.find((id) => options.includes(id));
  const choice = neutral ?? options[0]!;
  const confidence = neutral ? (scripted.confidence ?? 0.95) : 0.2;
  return { type: "choice", choice, confidence, probabilities: { [choice]: confidence } };
}

export type Asked = { state: any; questions: Record<string, any> };
type Script = (asked: Asked) => Record<string, unknown> | Promise<Record<string, unknown>>;
type RawAnswers = Record<string, Record<string, unknown> | undefined>;

const USAGE = { inputTokens: 10, outputTokens: 1 };

let script: Script | undefined;
let asks: Asked[] = [];

/** Installs the script that answers every ask from here on, and returns the asks it will record. */
export function scriptDecisions(next: Script): Asked[] {
  script = next;
  asks = [];
  return asks;
}

/** Removes the installed script, for afterEach. */
export function resetDecisions(): void {
  script = undefined;
  asks = [];
}

function run(state: unknown, questions: object) {
  if (!script) throw new Error("no decision script installed");
  const asked = JSON.parse(JSON.stringify({ state, questions })) as Asked;
  asks.push(asked);
  return script(asked);
}

/** The scripted decision model as the modules see it: the script's raw answers become a DecisionResponse. */
export const scriptedDecide: Decide = async (state, questions) => {
  const raw = (await run(state, questions)) as RawAnswers;
  const answers: Record<string, DecisionAnswer> = {};
  for (const key of Object.keys(questions)) {
    const answer = raw[key];
    if (answer?.type === "refusal") continue;
    if (!answer) throw new DecisionRequestError(`Decision model gave no answer for "${key}"`);
    if (typeof answer.choice !== "string") {
      answers[key] = { type: "noul", noul: answer.noul as number };
      continue;
    }
    const probabilities = (answer.probabilities ?? {}) as Record<string, number>;
    const confidence = (answer.confidence ?? probabilities[answer.choice]) as number;
    answers[key] = {
      type: "choice",
      choice: answer.choice,
      confidence,
      probabilities: { [answer.choice]: confidence, ...probabilities },
    };
  }
  return { model: "decision-model", answers, usage: { ...USAGE }, durationMs: 0 };
};

/** The same script one level down, for tests that build the drivers: it sees the request the runtime would get. */
export const scriptedPort: DecisionPort = {
  async decide(input) {
    const raw = (await run(
      input.state.map((part) => part.text).join("\n"),
      Object.fromEntries(
        Object.entries(input.questions).map(([key, question]) => [
          key,
          question.type === "boolean" ? { ...question, type: "noul" } : question,
        ]),
      ),
    )) as Record<string, Record<string, unknown>>;
    return {
      answers: Object.fromEntries(
        Object.entries(raw).map(([key, answer]) => [
          key,
          answer.type === "refusal"
            ? { type: "refusal" as const }
            : typeof answer.choice === "string"
              ? {
                  type: "choice" as const,
                  choice: answer.choice,
                  ...(answer.probabilities
                    ? { probabilities: answer.probabilities as Record<string, number> }
                    : {}),
                  ...(typeof answer.confidence === "number"
                    ? { confidence: answer.confidence }
                    : {}),
                }
              : { type: "boolean" as const, probability: answer.noul as number },
        ]),
      ),
      usage: { ...USAGE },
    };
  },
};
