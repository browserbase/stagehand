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
      decisionModel: { source: "client" },
    });
    expect(encodeWireValue(params)).toMatchObject({ decision_model: { source: "client" } });
    expect(params.model).toBeUndefined();
    expect(
      StagehandInitParamsSchema.parse({ ...params, model: { source: "client" } }).model,
    ).toEqual({ source: "client" });
    expect(
      StagehandInitParamsSchema.safeParse({
        ...base,
        decisionModel: { source: "client", apiKey: "secret" },
      }).success,
    ).toBe(false);
  });
});
