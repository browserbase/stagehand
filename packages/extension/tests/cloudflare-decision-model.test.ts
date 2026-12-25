import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import { createCloudflareDecisionModel } from "../llm/cloudflareDecisionModel.js";

function model(respond: (body: Record<string, any>) => Response) {
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
    respond(JSON.parse(init!.body as string) as Record<string, any>),
  );
  return {
    fetch,
    model: createCloudflareDecisionModel({ apiKey: "token", accountId: "acct", fetch }, "clef"),
  };
}

const ok = (result: unknown) => new Response(JSON.stringify({ result, success: true }));

describe("Cloudflare decision model", () => {
  it("sends the System One body and maps answers back, yes/no included", async () => {
    const { fetch, model: clef } = model(() =>
      ok({
        answers: {
          target: { choice: "a", probabilities: { a: 0.8, b: 0.2 }, confidence: 0.7 },
          match: { noul: 0.9 },
        },
        usage: { input_tokens: 40, output_tokens: 2 },
      }),
    );

    const result = await clef.doDecide({
      state: [{ type: "text", text: "page" }],
      questions: {
        target: { type: "choice", instructions: "Which?", criteria: { a: "Save", b: null } },
        match: { type: "boolean", instructions: "Any?" },
      },
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef",
    );
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer token");
    expect(JSON.parse(init!.body as string)).toEqual({
      model: "clef",
      state: "page",
      questions: {
        target: { type: "choice", instructions: "Which?", criteria: { a: "Save", b: "b" } },
        match: { type: "noul", instructions: "Any?" },
      },
    });
    expect(result.answers).toEqual({
      target: { type: "choice", choice: "a", probabilities: { a: 0.8, b: 0.2 } },
      match: { type: "boolean", probability: 0.9 },
    });
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 2 });
    expect(result.providerMetadata).toEqual({ cloudflare: { confidence: { target: 0.7 } } });
  });

  it("aliases ids outside the documented alphabet and answers under the caller's ids", async () => {
    const { fetch, model: clef } = model((body) => {
      expect(body.questions).toEqual({
        q0: {
          type: "choice",
          instructions: "Which?",
          criteria: { o0: "0-12: Save", o1: "has space" },
        },
      });
      return ok({ answers: { q0: { choice: "o1", probabilities: { o0: 0.1, o1: 0.9 } } } });
    });

    const result = await clef.doDecide({
      state: [{ type: "text", text: "page" }],
      questions: {
        "which one?": {
          type: "choice",
          instructions: "Which?",
          criteria: { "0-12": "Save", "has space": null },
        },
      },
    });

    expect(fetch).toHaveBeenCalledOnce();
    expect(result.answers).toEqual({
      "which one?": {
        type: "choice",
        choice: "has space",
        probabilities: { "0-12": 0.1, "has space": 0.9 },
      },
    });
  });

  it("picks an alias no caller id already uses", async () => {
    const { model: clef } = model((body) => {
      expect(Object.keys(body.questions as object)).toEqual(["q1", "_q1"]);
      return ok({ answers: { q1: { noul: 0.2 }, _q1: { noul: 0.9 } } });
    });

    const result = await clef.doDecide({
      state: [{ type: "text", text: "page" }],
      questions: {
        q1: { type: "boolean", instructions: "First?" },
        "bad id": { type: "boolean", instructions: "Second?" },
      },
    });

    expect(result.answers).toEqual({
      q1: { type: "boolean", probability: 0.2 },
      "bad id": { type: "boolean", probability: 0.9 },
    });
  });

  it("splits more than 64 questions over the same state", async () => {
    const { fetch, model: clef } = model((body) =>
      ok({
        answers: Object.fromEntries(
          Object.keys(body.questions as object).map((key) => [key, { noul: 1 }]),
        ),
        usage: { input_tokens: 10 },
      }),
    );
    const questions = Object.fromEntries(
      Array.from({ length: 70 }, (_, index) => [
        `q_${index}`,
        { type: "boolean" as const, instructions: "?" },
      ]),
    );

    const result = await clef.doDecide({ state: [{ type: "text", text: "page" }], questions });

    const batches = fetch.mock.calls.map(
      ([, init]) => Object.keys(JSON.parse(init!.body as string).questions as object).length,
    );
    expect(batches).toEqual([64, 6]);
    expect(Object.keys(result.answers)).toHaveLength(70);
    expect(result.usage?.inputTokens).toBe(20);
  });

  it.each([429, 500])("reports a %i as retryable", async (status) => {
    const failing = model(() => new Response("{}", { status }));
    const failure = await failing.model
      .doDecide({
        state: [{ type: "text", text: "page" }],
        questions: { match: { type: "boolean", instructions: "Any?" } },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(APICallError.isInstance(failure) && failure.isRetryable).toBe(true);
  });

  it("reports a bad request as final", async () => {
    const rejected = model(() => new Response("{}", { status: 400 }));
    await expect(
      rejected.model.doDecide({
        state: [{ type: "text", text: "page" }],
        questions: { match: { type: "boolean", instructions: "Any?" } },
      }),
    ).rejects.toMatchObject({ isRetryable: false });
  });
});
