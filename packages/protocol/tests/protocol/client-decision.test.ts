import { describe, expect, it } from "vitest";
import fixture from "../fixtures/decision-wire.json" with { type: "json" };
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import {
  StagehandMethods,
  StagehandNotifications,
  StagehandRpcNotificationSchema,
  StagehandRpcRequestSchema,
} from "../../schema-registry.js";
import {
  createDecisionChooseResultSchema,
  createDecisionRequestResultSchema,
  DecisionRequestParamsSchema,
  ClientDecisionModelReferenceSchema,
  DecisionRequestResultSchema,
  DecisionChooseParamsSchema,
  DecisionChooseResultSchema,
  StagehandInitParamsSchema,
  STAGEHAND_PROTOCOL_VERSION,
} from "../../schemas.js";

const parseRequest = () => wireSchema(DecisionChooseParamsSchema).parse(fixture.params);

describe("client decision protocol", () => {
  it.each([{ name: "described", choices: fixture.params.choices }, ...fixture.choiceSets])(
    "round-trips $name choices without changing evidence or IDs",
    ({ choices }) => {
      const params = { ...fixture.params, choices };
      const request = StagehandRpcRequestSchema.parse({
        jsonrpc: "2.0",
        id: 0,
        method: StagehandMethods.decisionChoose.name,
        params,
      });
      expect(request.params).toEqual(wireSchema(DecisionChooseParamsSchema).parse(params));
      expect(encodeWireValue(request.params)).toEqual(params);
    },
  );

  it.each(fixture.results)("round-trips $status with opaque diagnostics", (wireResult) => {
    const method = StagehandMethods.decisionChoose;
    const result = wireSchema(method.result, method.resultWire).parse(wireResult);
    expect(encodeWireValue(result, method.resultWire)).toEqual(wireResult);
    expect(result.usage).toEqual("usage" in wireResult ? { inputTokens: 12 } : undefined);
  });

  it("does not impose provider choice limits", () => {
    const choices = Array.from({ length: 300 }, (_, id) => ({
      id: String(id),
      description: "Save",
    }));
    expect(DecisionChooseParamsSchema.parse({ ...parseRequest(), choices }).choices).toHaveLength(
      300,
    );
  });

  it.each([
    { input: "" },
    { instructions: "" },
    { choices: [] },
    { choices: [{ id: "", description: "Save" }] },
    { choices: [{ id: "1", description: "" }] },
    { choices: [{ id: "1", description: null }] },
    { choices: [{ id: "1", description: 42 }] },
    { choices: [{ id: "1" }, { id: "1", description: "Duplicate" }] },
    { choices: [fixture.params.choices[0], fixture.params.choices[0]] },
    { input: null },
    { timeoutMs: -1 },
    { timeoutMs: null },
    { action: "click" },
    { prompt: "Save" },
    { candidates: fixture.params.choices },
  ])("rejects invalid or obsolete request fields: %j", (fields) => {
    expect(DecisionChooseParamsSchema.safeParse({ ...parseRequest(), ...fields }).success).toBe(
      false,
    );
  });

  it("allows an unlimited request without a wire timeout", () => {
    const { timeoutMs: _, ...request } = parseRequest();
    expect(DecisionChooseParamsSchema.parse(request)).toEqual(request);
  });

  it("checks selected IDs against the original choices even if application code mutates them", () => {
    const params = parseRequest();
    const validate = createDecisionChooseResultSchema(params);
    params.choices[0]!.id = "injected";
    expect(validate.parse(fixture.results[1])).toEqual({ status: "answered", id: "None_Match-3" });
    expect(validate.parse({ status: "refused" })).toEqual({ status: "refused" });
    expect(validate.parse({ status: "answered", id: "Billing_Save-1" })).toEqual({
      status: "answered",
      id: "Billing_Save-1",
    });
    expect(validate.safeParse({ status: "answered", id: "injected" }).success).toBe(false);
    expect(validate.safeParse({ status: "answered", id: "none" }).success).toBe(false);
  });

  it.each([
    { status: "answered" },
    { status: "answered", id: "" },
    { status: "answered", id: ["Billing_Save-1"] },
    { status: "selected", id: "Billing_Save-1" },
    { status: "no_match" },
    { status: "no_match", id: "Billing_Save-1" },
    { status: "refused", id: "Billing_Save-1" },
    { status: "refused", usage: { inputTokens: -1 } },
    { status: "refused", usage: { outputTokens: 1.5 } },
    { status: "refused", usage: { inputTokens: null } },
    { status: "refused", usage: null },
    { status: "refused", diagnostics: null },
    { status: "answered", value: true },
  ])("rejects invalid outcomes: %j", (result) => {
    expect(DecisionChooseResultSchema.safeParse(result).success).toBe(false);
  });

  it.each(fixture.cancellations)("registers one-way cancellation for $request_id", (params) => {
    const notification = StagehandRpcNotificationSchema.parse({
      jsonrpc: "2.0",
      method: StagehandNotifications.decisionCancel.name,
      params,
    });
    expect(encodeWireValue(notification.params)).toEqual(params);
    expect(
      StagehandRpcRequestSchema.safeParse({
        jsonrpc: "2.0",
        id: 1,
        method: "decision.cancel",
        params,
      }).success,
    ).toBe(false);
  });

  it("advertises decision capability independently from generation & preserves old initialization", () => {
    const base = {
      protocolVersion: STAGEHAND_PROTOCOL_VERSION,
      clientInfo: { name: "test", version: "1.0.0" },
    };
    expect(StagehandInitParamsSchema.parse(base).decisionModel).toBeUndefined();
    const params = StagehandInitParamsSchema.parse({
      ...base,
      decisionModel: { source: "client", supports: ["choice", "boolean"] },
    });
    expect(encodeWireValue(params)).toMatchObject({
      decision_model: { source: "client", supports: ["choice", "boolean"] },
    });
    expect(params.model).toBeUndefined();
    expect(
      StagehandInitParamsSchema.parse({ ...params, model: { source: "client" } }).model,
    ).toEqual({ source: "client" });
    expect(
      StagehandInitParamsSchema.safeParse({
        ...base,
        decisionModel: { source: "client", supports: ["choice", "boolean"], apiKey: "secret" },
      }).success,
    ).toBe(false);
  });
});

const parseGenericRequest = () =>
  wireSchema(DecisionRequestParamsSchema).parse(fixture.request.params);
const parseGenericResult = () => {
  const method = StagehandMethods.decisionRequest;
  return wireSchema(method.result, method.resultWire).parse(fixture.request.results[0]);
};

describe("generic client decision protocol", () => {
  it("registers decision.request alongside decision.choose and preserves evidence and IDs", () => {
    const request = StagehandRpcRequestSchema.parse({
      jsonrpc: "2.0",
      id: 1,
      method: StagehandMethods.decisionRequest.name,
      params: fixture.request.params,
    });
    expect(request.params).toEqual(parseGenericRequest());
    expect(encodeWireValue(request.params)).toEqual(fixture.request.params);
    expect(StagehandMethods.decisionChoose.name).toBe("decision.choose");
  });

  it.each(fixture.request.results)(
    "round-trips answers with opaque diagnostics: %j",
    (wireResult) => {
      const method = StagehandMethods.decisionRequest;
      const result = wireSchema(method.result, method.resultWire).parse(wireResult);
      expect(encodeWireValue(result, method.resultWire)).toEqual(wireResult);
      expect(createDecisionRequestResultSchema(parseGenericRequest()).parse(result)).toEqual(
        result,
      );
    },
  );

  it("allows omitted metadata and timeout, and has no provider-specific batch or choice cap", () => {
    const question = {
      id: "target",
      type: "choice",
      instructions: "Pick an element",
      criteria: Array.from({ length: 300 }, (_, id) => ({ id: String(id) })),
    };
    const request = {
      state: [{ type: "text", text: "Page tree" }],
      questions: Array.from({ length: 500 }, (_, id) => ({ ...question, id: String(id) })),
    };
    expect(DecisionRequestParamsSchema.parse(request)).toEqual(request);
  });

  it.each([
    { state: [] },
    { state: [{ type: "text", text: "" }] },
    { state: [{ type: "image", text: "image" }] },
    { state: [{ type: "text", text: "Page tree", extra: true }] },
    { questions: [] },
    { questions: [fixture.request.params.questions[0], fixture.request.params.questions[0]] },
    { questions: [{ id: "", type: "boolean", instructions: "Match?" }] },
    { questions: [{ id: "match", type: "boolean", instructions: "" }] },
    { questions: [{ id: "match", type: "score", instructions: "Match?" }] },
    {
      questions: [
        { id: "match", type: "boolean", instructions: "Match?", criteria: [{ id: "1" }] },
      ],
    },
    { questions: [{ id: "target", type: "choice", instructions: "Pick", criteria: [] }] },
    { questions: [{ id: "target", type: "choice", instructions: "Pick", criteria: [{ id: "" }] }] },
    {
      questions: [
        {
          id: "target",
          type: "choice",
          instructions: "Pick",
          criteria: [{ id: "1", description: null }],
        },
      ],
    },
    {
      questions: [
        {
          id: "target",
          type: "choice",
          instructions: "Pick",
          criteria: [{ id: "1" }, { id: "1" }],
        },
      ],
    },
    { metadata: null },
    { metadata: { source: "", operation: "click" } },
    { metadata: { source: "getByPrompt", operation: "" } },
    { metadata: { source: "getByPrompt", operation: "click", extra: true } },
    { timeoutMs: -1 },
    { timeoutMs: null },
    { input: "old input" },
    { choices: [{ id: "1" }] },
  ])("rejects invalid generic request fields: %j", (fields) => {
    expect(
      DecisionRequestParamsSchema.safeParse({ ...parseGenericRequest(), ...fields }).success,
    ).toBe(false);
  });

  it("matches answers by ID, permits per-question refusals, and does not require scores", () => {
    const validate = createDecisionRequestResultSchema(parseGenericRequest());
    const result = {
      answers: [
        { questionId: "Match_Exists-2", type: "refusal" },
        { questionId: "Target_ID-1", type: "choice", choice: "Billing_Save-1" },
      ],
    };
    expect(validate.parse(result)).toEqual(result);
  });

  it.each([
    [],
    [{ questionId: "Target_ID-1", type: "refusal" }],
    [
      { questionId: "Target_ID-1", type: "refusal" },
      { questionId: "Target_ID-1", type: "refusal" },
    ],
    [
      { questionId: "Target_ID-1", type: "refusal" },
      { questionId: "unknown", type: "refusal" },
    ],
    [
      { questionId: "Target_ID-1", type: "boolean", probability: 0.5 },
      { questionId: "Match_Exists-2", type: "refusal" },
    ],
    [
      { questionId: "Target_ID-1", type: "refusal" },
      { questionId: "Match_Exists-2", type: "choice", choice: "Billing_Save-1" },
    ],
    [
      { questionId: "Target_ID-1", type: "choice", choice: "unknown" },
      { questionId: "Match_Exists-2", type: "refusal" },
    ],
    [
      {
        questionId: "Target_ID-1",
        type: "choice",
        choice: "Billing_Save-1",
        probabilities: [{ id: "unknown", probability: 0.5 }],
      },
      { questionId: "Match_Exists-2", type: "refusal" },
    ],
  ])("rejects missing, duplicate, unknown, or mismatched answers: %j", (...answers) => {
    expect(
      createDecisionRequestResultSchema(parseGenericRequest()).safeParse({ answers }).success,
    ).toBe(false);
  });

  it.each(["extra", "Target_ID-1"])(
    "rejects an extra or duplicate answer %s when every question is answered",
    (questionId) => {
      const result = parseGenericResult();
      expect(
        createDecisionRequestResultSchema(parseGenericRequest()).safeParse({
          ...result,
          answers: [...result.answers, { questionId, type: "refusal" }],
        }).success,
      ).toBe(false);
    },
  );

  it("checks criteria against their own question and allows criteria IDs to repeat across questions", () => {
    const params = DecisionRequestParamsSchema.parse({
      state: [{ type: "text", text: "Tree" }],
      questions: [
        {
          id: "first",
          type: "choice",
          instructions: "Pick",
          criteria: [{ id: "shared" }, { id: "first-only" }],
        },
        {
          id: "second",
          type: "choice",
          instructions: "Pick",
          criteria: [{ id: "shared" }, { id: "second-only" }],
        },
      ],
    });
    const validate = createDecisionRequestResultSchema(params);
    expect(
      validate.safeParse({
        answers: params.questions.map(({ id }) => ({
          questionId: id,
          type: "choice",
          choice: "shared",
        })),
      }).success,
    ).toBe(true);
    for (const answer of [
      { choice: "first-only" },
      { choice: "shared", probabilities: [{ id: "first-only", probability: 0.5 }] },
    ]) {
      expect(
        validate.safeParse({
          answers: [
            { questionId: "first", type: "refusal" },
            { questionId: "second", type: "choice", ...answer },
          ],
        }).success,
      ).toBe(false);
    }
  });

  it("snapshots question IDs, types, and criteria before application code can mutate them", () => {
    const params = parseGenericRequest();
    const validate = createDecisionRequestResultSchema(params);
    const question = params.questions[0]!;
    if (question.type !== "choice") throw new Error("Expected choice question");
    question.id = "injected-question";
    question.criteria[0]!.id = "injected-choice";
    Object.assign(params.questions[1]!, { type: "choice" });
    expect(validate.parse(parseGenericResult())).toEqual(parseGenericResult());
    for (const answer of [
      { questionId: "injected-question", type: "refusal" },
      { questionId: "Target_ID-1", type: "choice", choice: "injected-choice" },
    ]) {
      expect(
        validate.safeParse({ answers: [answer, { questionId: "Match_Exists-2", type: "refusal" }] })
          .success,
      ).toBe(false);
    }
  });

  it.each([-0.01, 1.01, NaN, Infinity, -Infinity, "0.5", null])(
    "rejects invalid probabilities and confidence: %j",
    (probability) => {
      for (const answer of [
        { questionId: "match", type: "boolean", probability },
        { questionId: "target", type: "choice", choice: "1", confidence: probability },
        {
          questionId: "target",
          type: "choice",
          choice: "1",
          probabilities: [{ id: "1", probability }],
        },
      ]) {
        expect(DecisionRequestResultSchema.safeParse({ answers: [answer] }).success).toBe(false);
      }
    },
  );

  it.each([0, 1])("accepts inclusive probability bounds: %j", (probability) => {
    const result = parseGenericResult();
    const answers = [
      {
        questionId: "Target_ID-1",
        type: "choice",
        choice: "Billing_Save-1",
        confidence: probability,
        probabilities: [{ id: "Billing_Save-1", probability }],
      },
      { questionId: "Match_Exists-2", type: "boolean", probability },
    ];
    expect(
      createDecisionRequestResultSchema(parseGenericRequest()).parse({ ...result, answers })
        .answers,
    ).toEqual(answers);
  });

  it.each([
    { questionId: "", type: "refusal" },
    { questionId: "target", type: "choice" },
    { questionId: "target", type: "choice", choice: "" },
    { questionId: "target", type: "choice", choice: "1", probabilities: null },
    {
      questionId: "target",
      type: "choice",
      choice: "1",
      probabilities: [{ id: "", probability: 0.5 }],
    },
    { questionId: "match", type: "boolean" },
    { questionId: "match", type: "boolean", probability: 0.5, choice: "1" },
    { questionId: "target", type: "refusal", choice: "1" },
    { questionId: "target", type: "refusal", probability: 0.5 },
    { questionId: "target", type: "unknown" },
  ])("rejects malformed answers: %j", (answer) => {
    expect(DecisionRequestResultSchema.safeParse({ answers: [answer] }).success).toBe(false);
  });

  it.each([
    { usage: null },
    { usage: { inputTokens: -1 } },
    { usage: { outputTokens: 1.5 } },
    { diagnostics: null },
    { status: "answered" },
  ])("rejects malformed result metadata: %j", (fields) => {
    expect(
      DecisionRequestResultSchema.safeParse({ ...parseGenericResult(), ...fields }).success,
    ).toBe(false);
  });
});

describe("decision model capability reference", () => {
  it("round-trips declared capabilities and camelCase limits", () => {
    const wire = {
      source: "client",
      supports: ["choice", "boolean"],
      limits: { max_choices: 255, max_questions: 400 },
    };
    const parsed = wireSchema(ClientDecisionModelReferenceSchema).parse(wire);
    expect(parsed.limits).toEqual({ maxChoices: 255, maxQuestions: 400 });
    expect(encodeWireValue(parsed)).toEqual(wire);
  });

  it.each([
    { source: "client" },
    { source: "client", supports: [] },
    { source: "client", supports: ["score"] },
    { source: "client", supports: ["choice"], limits: { maxChoices: 0 } },
    { source: "client", supports: ["boolean"], limits: { maxQuestions: 0.5 } },
    { source: "client", supports: ["choice"], limits: null },
  ])("rejects invalid capability references: %j", (reference) => {
    expect(ClientDecisionModelReferenceSchema.safeParse(reference).success).toBe(false);
  });
});
