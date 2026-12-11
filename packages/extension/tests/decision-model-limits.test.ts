import { describe, expect, it } from "vitest";
import { DecisionModelProviderSchema } from "@browserbasehq/stagehand-protocol/schemas";
import {
  DECISION_STATE_TARGET_CHARS,
  decisionLimitsForCallback,
  decisionLimitsForProvider,
} from "../llm/decisionModelLimits.js";

describe("decision request limits", () => {
  it.each(DecisionModelProviderSchema.options)("has limits for %s", (provider) => {
    const limits = decisionLimitsForProvider(provider);
    expect(limits.maxChoices).toBe(255);
    expect(limits.targetStateChars).toBe(DECISION_STATE_TARGET_CHARS);
    // The target only bounds a request if the model accepts at least that much.
    expect(limits.maxStateChars).toBeGreaterThan(limits.targetStateChars);
    if (limits.maxQuestions !== undefined) expect(limits.maxQuestions).toBeGreaterThanOrEqual(2);
  });

  it("uses each provider's documented question limit", () => {
    expect(decisionLimitsForProvider("openai").maxQuestions).toBe(400);
    expect(decisionLimitsForProvider("google").maxQuestions).toBe(1000);
    expect(decisionLimitsForProvider("typesafe-ai")).not.toHaveProperty("maxQuestions");
    expect(decisionLimitsForProvider("anthropic")).not.toHaveProperty("maxQuestions");
  });

  it("gives google the most room & the undocumented providers the least", () => {
    const ceiling = (provider: Parameters<typeof decisionLimitsForProvider>[0]) =>
      decisionLimitsForProvider(provider).maxStateChars;
    expect(ceiling("google")).toBeGreaterThan(ceiling("typesafe-ai"));
    expect(ceiling("openai")).toBe(ceiling("typesafe-ai"));
    expect(ceiling("anthropic")).toBe(ceiling("typesafe-ai"));
  });

  it("fills in what a callback did not declare", () => {
    expect(decisionLimitsForCallback()).toEqual({
      maxChoices: 255,
      targetStateChars: DECISION_STATE_TARGET_CHARS,
      maxStateChars: decisionLimitsForProvider("typesafe-ai").maxStateChars,
    });
    expect(decisionLimitsForCallback({})).toEqual(decisionLimitsForCallback());
  });

  it("keeps what a callback declared", () => {
    expect(decisionLimitsForCallback({ maxChoices: 40, maxQuestions: 2 })).toMatchObject({
      maxChoices: 40,
      maxQuestions: 2,
    });
    expect(decisionLimitsForCallback({ maxQuestions: 8 })).toMatchObject({
      maxChoices: 255,
      maxQuestions: 8,
    });
  });

  it("does not hand out a shared object", () => {
    const limits = decisionLimitsForProvider("openai");
    limits.maxChoices = 1;
    expect(decisionLimitsForProvider("openai").maxChoices).toBe(255);
  });
});
