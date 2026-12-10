import { describe, expect, it } from "vitest";
import probabilityCases from "../fixtures/decision-probabilities.json" with { type: "json" };
import fixture from "../fixtures/decision-wire.json" with { type: "json" };
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import {
  StagehandMethods,
  StagehandNotifications,
  StagehandRpcNotificationSchema,
  StagehandRpcRequestSchema,
} from "../../schema-registry.js";
import {
  createDecisionRequestResultSchema,
  DecisionRequestMetadataSchema,
  DecisionRequestParamsSchema,
  ClientDecisionModelReferenceSchema,
  DecisionModelConfigSchema,
  DecisionRequestResultSchema,
  StagehandInitParamsSchema,
  STAGEHAND_PROTOCOL_VERSION,
} from "../../schemas.js";

const method = StagehandMethods.decisionRequest;
const parseGenericRequest = () =>
  wireSchema(method.params, method.paramsWire).parse(fixture.params);
const parseGenericResult = () =>
  wireSchema(method.result, method.resultWire).parse(fixture.results[0]);

describe("client decision protocol", () => {
  it.each(fixture.criteriaSets)("round-trips $name criteria and ID keys", ({ criteria }) => {
    const params = {
      ...fixture.params,
      questions: {
        "Target_ID-1": { ...fixture.params.questions["Target_ID-1"], criteria },
        "Match_Exists-2": fixture.params.questions["Match_Exists-2"],
      },
    };
    const request = StagehandRpcRequestSchema.parse({
      jsonrpc: "2.0",
      id: 0,
      method: method.name,
      params,
    });
    expect(request.params).toEqual(wireSchema(method.params, method.paramsWire).parse(params));
    expect(encodeWireValue(request.params, method.paramsWire)).toEqual(params);
  });

  it.each(fixture.results)("round-trips answers with opaque diagnostics: %j", (wireResult) => {
    const result = wireSchema(method.result, method.resultWire).parse(wireResult);
    expect(encodeWireValue(result, method.resultWire)).toEqual(wireResult);
    expect(createDecisionRequestResultSchema(parseGenericRequest()).parse(result)).toEqual(result);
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

  it("rejects the retired single-choice method", () => {
    expect(
      StagehandRpcRequestSchema.safeParse({
        jsonrpc: "2.0",
        id: 1,
        method: "decision.choose",
        params: fixture.params,
      }).success,
    ).toBe(false);
  });

  it("advertises decision capabilities independently from generation", () => {
    const base = {
      protocolVersion: STAGEHAND_PROTOCOL_VERSION,
      clientInfo: { name: "test", version: "1" },
    };
    expect(StagehandInitParamsSchema.parse(base).decisionModel).toBeUndefined();
    const decisionModel = { source: "client", supports: ["choice", "boolean"] };
    const parsed = StagehandInitParamsSchema.parse({
      ...base,
      decisionModel,
      model: { source: "client" },
    });
    expect(parsed.decisionModel).toEqual(decisionModel);
    expect(parsed.model).toEqual({ source: "client" });
    expect(
      StagehandInitParamsSchema.safeParse({
        ...base,
        decisionModel: { ...decisionModel, apiKey: "secret" },
      }).success,
    ).toBe(false);
  });

  it("allows omitted metadata and timeout without a provider-specific question or choice cap", () => {
    const question = {
      type: "choice",
      instructions: "Pick",
      criteria: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [String(i), null])),
    };
    const request = {
      state: [{ type: "text", text: "Tree" }],
      questions: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [String(i), question])),
    };
    expect(DecisionRequestParamsSchema.parse(request)).toEqual(request);
  });

  it.each([{ source: "waitForReady" }, { source: "getByPrompt", operation: "upload" }])(
    "accepts metadata %j",
    (metadata) => {
      expect(DecisionRequestMetadataSchema.parse(metadata)).toEqual(metadata);
    },
  );
  it.each([
    {},
    { source: "" },
    { source: "test", operation: null },
    { source: "test", operation: "" },
  ])("rejects metadata %j", (metadata) => {
    expect(DecisionRequestMetadataSchema.safeParse(metadata).success).toBe(false);
  });

  it.each([
    { state: [] },
    { state: [{ type: "image", text: "image" }] },
    { state: [{ type: "text", text: "" }] },
    { questions: {} },
    { questions: [] },
    { questions: { "": { type: "boolean", instructions: "Match?" } } },
    ...[{}, { "": null }, { one: "" }, { one: 42 }, [{ id: "one" }]].map((criteria) => ({
      questions: { target: { type: "choice", instructions: "Pick", criteria } },
    })),
    { questions: { target: { id: "target", type: "boolean", instructions: "Match?" } } },
    { questions: { target: { type: "boolean", instructions: "" } } },
    { questions: { target: { type: "score", instructions: "Score" } } },
    { questions: { target: { type: "boolean", instructions: "Match?", criteria: { one: null } } } },
    { metadata: null },
    { remainingTimeoutMs: -1 },
    { remainingTimeoutMs: null },
    { input: "old input" },
    { choices: [{ id: "one" }] },
  ])("rejects invalid requests %j", (fields) => {
    expect(
      DecisionRequestParamsSchema.safeParse({ ...parseGenericRequest(), ...fields }).success,
    ).toBe(false);
  });

  it("allows nullable descriptions and omitted probabilities", () => {
    const params = DecisionRequestParamsSchema.parse({
      state: [{ type: "text", text: "Tree" }],
      questions: {
        target: { type: "choice", instructions: "Pick", criteria: { one: null, two: "Save" } },
      },
    });
    const result = {
      answers: { target: { type: "choice", choice: "one" } },
    };
    expect(createDecisionRequestResultSchema(params).parse(result)).toEqual(result);
  });

  it.each(probabilityCases)("validates choice distributions: $name", (testCase) => {
    const params = DecisionRequestParamsSchema.parse({
      state: [{ type: "text", text: "Page" }],
      questions: {
        target: {
          type: "choice",
          instructions: "Pick",
          criteria: Object.fromEntries(testCase.criteria.map((id) => [id, null])),
        },
        match: { type: "boolean", instructions: "Match?" },
      },
    });
    const result = {
      answers: {
        target: {
          type: "choice",
          choice: testCase.choice,
          confidence: 0,
          ...("probabilities" in testCase ? { probabilities: testCase.probabilities } : {}),
        },
        match: { type: "boolean", probability: 0.2 },
      },
    };
    const validate = createDecisionRequestResultSchema(params);
    if (testCase.error) expect(() => validate.parse(result)).toThrow(testCase.error);
    else expect(validate.parse(result)).toEqual(result);
  });

  it.each([
    {},
    [],
    { "Target_ID-1": { type: "refusal" } },
    { "Target_ID-1": { type: "refusal" }, unknown: { type: "refusal" } },
    { "Target_ID-1": { type: "boolean", probability: 0.5 }, "Match_Exists-2": { type: "refusal" } },
    {
      "Target_ID-1": { type: "refusal" },
      "Match_Exists-2": { type: "choice", choice: "Billing_Save-1" },
    },
    { "Target_ID-1": { type: "choice", choice: "unknown" }, "Match_Exists-2": { type: "refusal" } },
    {
      "Target_ID-1": { type: "choice", choice: "Billing_Save-1", probabilities: { unknown: 0.5 } },
      "Match_Exists-2": { type: "refusal" },
    },
  ])("rejects missing, unknown, or mismatched answers: %j", (answers) => {
    expect(
      createDecisionRequestResultSchema(parseGenericRequest()).safeParse({ answers }).success,
    ).toBe(false);
  });

  it("rejects extra answers when every question is answered", () => {
    const result = parseGenericResult();
    expect(
      createDecisionRequestResultSchema(parseGenericRequest()).safeParse({
        answers: { ...result.answers, extra: { type: "refusal" } },
      }).success,
    ).toBe(false);
  });

  it("checks criteria against their own question and permits shared IDs", () => {
    const params = DecisionRequestParamsSchema.parse({
      state: [{ type: "text", text: "Tree" }],
      questions: {
        first: {
          type: "choice",
          instructions: "Pick",
          criteria: { shared: null, "first-only": null },
        },
        second: {
          type: "choice",
          instructions: "Pick",
          criteria: { shared: null, "second-only": null },
        },
      },
    });
    const validate = createDecisionRequestResultSchema(params);
    expect(
      validate.safeParse({
        answers: Object.fromEntries(
          Object.keys(params.questions).map((id) => [id, { type: "choice", choice: "shared" }]),
        ),
      }).success,
    ).toBe(true);
    for (const answer of [
      { choice: "first-only" },
      { choice: "shared", probabilities: { "first-only": 0.5 } },
    ]) {
      expect(
        validate.safeParse({
          answers: { first: { type: "refusal" }, second: { type: "choice", ...answer } },
        }).success,
      ).toBe(false);
    }
  });

  it("snapshots question keys, types, and criteria before callback mutation", () => {
    const params = parseGenericRequest();
    const validate = createDecisionRequestResultSchema(params);
    const question = params.questions["Target_ID-1"]!;
    if (question.type !== "choice") throw new Error("Expected choice");
    params.questions = { ...params.questions, injected: question };
    question.criteria = { ...question.criteria, "injected-choice": null };
    Object.assign(params.questions["Match_Exists-2"]!, { type: "choice" });
    expect(validate.parse(parseGenericResult())).toEqual(parseGenericResult());
    for (const answers of [
      { injected: { type: "refusal" } },
      { "Target_ID-1": { type: "choice", choice: "injected-choice" } },
    ]) {
      expect(
        validate.safeParse({ answers: { ...answers, "Match_Exists-2": { type: "refusal" } } })
          .success,
      ).toBe(false);
    }
  });

  it.each([-0.01, 1.01, NaN, Infinity, -Infinity, "0.5", null])(
    "rejects invalid scores %j",
    (probability) => {
      for (const answer of [
        { type: "boolean", probability },
        { type: "choice", choice: "one", confidence: probability },
        { type: "choice", choice: "one", probabilities: { one: probability } },
      ]) {
        expect(DecisionRequestResultSchema.safeParse({ answers: { target: answer } }).success).toBe(
          false,
        );
      }
    },
  );
  it.each([0, 1])("accepts inclusive score bound %s", (probability) => {
    const result = {
      answers: {
        "Target_ID-1": {
          type: "choice",
          choice: probability === 1 ? "Billing_Save-1" : "Profile_Save-2",
          probabilities: { "Billing_Save-1": probability, "Profile_Save-2": 1 - probability },
          confidence: probability,
        },
        "Match_Exists-2": { type: "boolean", probability },
      },
    };
    expect(createDecisionRequestResultSchema(parseGenericRequest()).parse(result)).toEqual(result);
  });
  it.each([
    { type: "choice" },
    { type: "choice", choice: "" },
    { type: "choice", choice: "one", probabilities: null },
    { type: "choice", choice: "one", probabilities: { "": 0.5 } },
    { type: "choice", choice: "one", probabilities: [{ id: "one", probability: 0.5 }] },
    { type: "boolean" },
    { type: "boolean", probability: 0.5, choice: "one" },
    { type: "refusal", choice: "one" },
    { type: "refusal", probability: 0.5 },
    { type: "unknown" },
    { type: "refusal", questionId: "target" },
  ])("rejects malformed answers %j", (answer) => {
    expect(DecisionRequestResultSchema.safeParse({ answers: { target: answer } }).success).toBe(
      false,
    );
  });
  it("rejects an empty answer ID", () => {
    expect(
      DecisionRequestResultSchema.safeParse({ answers: { "": { type: "refusal" } } }).success,
    ).toBe(false);
  });
  it.each([
    { usage: null },
    { usage: { inputTokens: -1 } },
    { usage: { outputTokens: 1.5 } },
    { usage: { inputTokens: null } },
    { diagnostics: null },
    { status: "answered" },
  ])("rejects invalid result metadata %j", (fields) => {
    expect(
      DecisionRequestResultSchema.safeParse({ ...parseGenericResult(), ...fields }).success,
    ).toBe(false);
  });
});

describe("decision model config", () => {
  const base = {
    protocolVersion: STAGEHAND_PROTOCOL_VERSION,
    clientInfo: { name: "test", version: "1" },
  };

  it.each(fixture.modelConfigs.valid)("round-trips %j, alone and at initialization", (wire) => {
    const parsed = wireSchema(DecisionModelConfigSchema).parse(wire);
    expect(encodeWireValue(parsed)).toEqual(wire);
    expect(
      StagehandInitParamsSchema.parse({ ...base, decisionModel: parsed }).decisionModel,
    ).toEqual(parsed);
  });

  it.each(fixture.modelConfigs.invalid)("rejects %j, alone and at initialization", (wire) => {
    expect(wireSchema(DecisionModelConfigSchema).safeParse(wire).success).toBe(false);
    expect(
      wireSchema(StagehandInitParamsSchema).safeParse({
        protocol_version: STAGEHAND_PROTOCOL_VERSION,
        client_info: base.clientInfo,
        decision_model: wire,
      }).success,
    ).toBe(false);
  });

  it("requires an account for a Cloudflare model at initialization", () => {
    const accepts = (decisionModel: Record<string, unknown>) =>
      StagehandInitParamsSchema.safeParse({ ...base, decisionModel }).success;
    expect(accepts({ modelName: "cloudflare/clef", apiKey: "token" })).toBe(false);
    expect(accepts({ modelName: "cloudflare/clef", apiKey: "token", accountId: "acct" })).toBe(
      true,
    );
    expect(accepts({ modelName: "perplexity/pplx-decider-v1-27b", apiKey: "key" })).toBe(true);
  });

  it("keeps a config & a callback reference apart", () => {
    const config = { modelName: "openai/gpt-6-luna", apiKey: "key" };
    const reference = { source: "client", supports: ["choice", "boolean"] };
    for (const decisionModel of [config, reference])
      expect(StagehandInitParamsSchema.parse({ ...base, decisionModel }).decisionModel).toEqual(
        decisionModel,
      );
    expect(
      StagehandInitParamsSchema.safeParse({ ...base, decisionModel: { ...config, ...reference } })
        .success,
    ).toBe(false);
    // The decision model is independent of the language model, whichever form each takes.
    expect(
      StagehandInitParamsSchema.parse({
        ...base,
        decisionModel: config,
        model: { source: "client" },
      }),
    ).toMatchObject({ decisionModel: config, model: { source: "client" } });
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
