import { APICallError } from "ai";
import type { AiSdkDecisionModel } from "./aiSdkDecisionClient.js";

type DecideOptions = Parameters<AiSdkDecisionModel["doDecide"]>[0];
type DecideResult = Awaited<ReturnType<AiSdkDecisionModel["doDecide"]>>;
type Question = DecideOptions["questions"][string];
type WireQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } };
type WireAnswer = {
  choice?: unknown;
  probabilities?: unknown;
  confidence?: unknown;
  noul?: unknown;
};

export type CloudflareDecisionSettings = {
  apiKey?: string;
  accountId?: string;
  headers?: Record<string, string>;
  fetch: typeof globalThis.fetch;
};

const PROVIDER = "cloudflare";
// Workers AI documents this alphabet for question and option ids, and 64 questions a request.
const PLAIN_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_QUESTIONS = 64;

const text = (value: unknown): string =>
  typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);

/**
 * Cloudflare Clef on Workers AI. No AI SDK package offers it as a decision model, so this is the
 * model itself: Workers AI takes the System One body (`{ state, questions }`, yes/no as `noul`).
 */
export function createCloudflareDecisionModel(
  settings: CloudflareDecisionSettings,
  modelId: string,
): AiSdkDecisionModel {
  const slug = modelId.startsWith("@") ? modelId : `@cf/cloudflare/${modelId}`;

  async function request(
    state: string,
    questions: Record<string, WireQuestion>,
    signal: AbortSignal | undefined,
  ): Promise<{ answers: Record<string, WireAnswer>; usage: Record<string, unknown> }> {
    if (!settings.accountId) throw new Error("A Cloudflare decision model needs accountId");
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(settings.accountId)}/ai/run/${slug}`;
    const body = { model: slug.slice(slug.lastIndexOf("/") + 1), state, questions };
    const response = await settings.fetch(url, {
      method: "POST",
      headers: {
        ...settings.headers,
        "content-type": "application/json",
        authorization: `Bearer ${settings.apiKey ?? ""}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    const responseBody = await response.text();
    if (!response.ok) {
      throw new APICallError({
        message: `Cloudflare decision request failed (${response.status})`,
        url,
        requestBodyValues: {},
        statusCode: response.status,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        isRetryable: response.status === 429 || response.status >= 500,
      });
    }
    let payload: { result?: unknown } | null = null;
    try {
      payload = JSON.parse(responseBody) as { result?: unknown };
    } catch {
      // Reported below with the other malformed payloads.
    }
    const result = (payload?.result ?? payload) as {
      answers?: Record<string, WireAnswer>;
      usage?: Record<string, unknown>;
    } | null;
    if (!result?.answers || typeof result.answers !== "object") {
      throw new Error("Cloudflare response was not a decision payload");
    }
    return { answers: result.answers, usage: result.usage ?? {} };
  }

  return {
    specificationVersion: "v4",
    provider: PROVIDER,
    modelId,
    supportedQuestionTypes: ["choice", "boolean"],
    async doDecide(options: DecideOptions): Promise<DecideResult> {
      const state = options.state
        .map((part) =>
          part.type === "text" ? part.text : part.type === "json" ? JSON.stringify(part.value) : "",
        )
        .join("\n");

      const keyOf = new Map<string, string>();
      const optionOf = new Map<string, Map<string, string>>();
      const wire: Record<string, WireQuestion> = {};
      const asked = options.questions;
      Object.entries(asked).forEach(([key, question]: [string, Question], index) => {
        let wireKey = PLAIN_ID.test(key) ? key : `q${index}`;
        while (wireKey !== key && wireKey in asked) wireKey = `_${wireKey}`;
        keyOf.set(wireKey, key);
        if (question.type === "boolean") {
          const { criteria } = question;
          wire[wireKey] = {
            type: "noul",
            instructions: text(question.instructions),
            ...(criteria
              ? { criteria: { true: text(criteria.true), false: text(criteria.false) } }
              : {}),
          };
          return;
        }
        if (question.type !== "choice") {
          throw new Error(`Cloudflare decision models do not answer "${question.type}" questions`);
        }
        const ids = Object.keys(question.criteria);
        const aliased = ids.some((id) => !PLAIN_ID.test(id));
        const options = new Map<string, string>();
        const criteria: Record<string, string> = {};
        ids.forEach((id, position) => {
          const wireId = aliased ? `o${position}` : id;
          const description = text(question.criteria[id]);
          options.set(wireId, id);
          criteria[wireId] = aliased
            ? description
              ? `${id}: ${description}`
              : id
            : description || id;
        });
        optionOf.set(wireKey, options);
        wire[wireKey] = { type: "choice", instructions: text(question.instructions), criteria };
      });

      const wireKeys = Object.keys(wire);
      const chunks: string[][] = [];
      for (let start = 0; start < wireKeys.length; start += MAX_QUESTIONS) {
        chunks.push(wireKeys.slice(start, start + MAX_QUESTIONS));
      }
      const parts = await Promise.all(
        chunks.map((chunk) =>
          request(
            state,
            Object.fromEntries(chunk.map((key) => [key, wire[key]!])),
            options.abortSignal,
          ),
        ),
      );

      const answers: DecideResult["answers"] = {};
      const confidence: Record<string, number> = {};
      const count = (name: string): number =>
        parts.reduce((sum, part) => {
          const value = part.usage[name];
          return sum + (typeof value === "number" ? value : 0);
        }, 0);
      for (const part of parts) {
        for (const [wireKey, answer] of Object.entries(part.answers)) {
          const key = keyOf.get(wireKey);
          if (key === undefined || !answer || typeof answer !== "object") continue;
          const options = optionOf.get(wireKey);
          if (!options) {
            if (typeof answer.noul === "number") {
              answers[key] = { type: "boolean", probability: answer.noul };
            }
            continue;
          }
          const choice = typeof answer.choice === "string" ? options.get(answer.choice) : undefined;
          if (choice === undefined) continue;
          const probabilities: Record<string, number> = {};
          if (answer.probabilities && typeof answer.probabilities === "object") {
            for (const [wireId, value] of Object.entries(answer.probabilities)) {
              const id = options.get(wireId);
              if (id !== undefined && typeof value === "number") probabilities[id] = value;
            }
          }
          answers[key] = {
            type: "choice",
            choice,
            ...(Object.keys(probabilities).length > 0 ? { probabilities } : {}),
          };
          if (typeof answer.confidence === "number") confidence[key] = answer.confidence;
        }
      }

      return {
        answers,
        usage: { inputTokens: count("input_tokens"), outputTokens: count("output_tokens") },
        warnings: [],
        providerMetadata: { [PROVIDER]: { confidence } },
        response: { modelId },
      };
    },
  };
}
