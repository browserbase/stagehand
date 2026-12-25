import { afterEach, describe, expect, it, vi } from "vitest";
import type { LLMGenerateParams, LLMGenerateResult } from "@browserbasehq/stagehand-protocol/types";
import { StagehandResultUsageSchema } from "@browserbasehq/stagehand-protocol/schemas";
import * as inference from "../inference.js";

describe("inference timing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports a non-negative inference time when the wall clock jumps backwards", async () => {
    const dateNow = vi.spyOn(Date, "now");
    dateNow.mockReturnValue(1_000_000);
    const generate = vi.fn(async (_params: LLMGenerateParams): Promise<LLMGenerateResult> => {
      dateNow.mockReturnValue(1_000_000 - 1_112);
      return observationResult();
    });

    const result = await inference.observe({
      instruction: "Find the email field",
      domElements: "[0-12] textbox: Email",
      generate,
    });

    expect(result.inference_time_ms).toBeGreaterThanOrEqual(0);
    expect(() =>
      StagehandResultUsageSchema.parse({ inferenceTimeMs: result.inference_time_ms }),
    ).not.toThrow();
  });

  it("rounds fractional monotonic durations to whole milliseconds", async () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(100);
    const generate = vi.fn(async (_params: LLMGenerateParams): Promise<LLMGenerateResult> => {
      now.mockReturnValue(112.6);
      return observationResult();
    });

    const result = await inference.observe({
      instruction: "Find the email field",
      domElements: "[0-12] textbox: Email",
      generate,
    });

    expect(result.inference_time_ms).toBe(13);
  });

  it("clamps durations at zero if the monotonic clock goes backwards", async () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(500);
    const generate = vi.fn(async (_params: LLMGenerateParams): Promise<LLMGenerateResult> => {
      now.mockReturnValue(400);
      return observationResult();
    });

    const result = await inference.observe({
      instruction: "Find the email field",
      domElements: "[0-12] textbox: Email",
      generate,
    });

    expect(result.inference_time_ms).toBe(0);
  });
});

function observationResult(): LLMGenerateResult {
  return {
    role: "assistant",
    content: { type: "text", text: "structured observation" },
    outputFormat: "json_schema",
    structuredContent: {
      elements: [{ elementId: "0-12", description: "Email field", method: "fill", arguments: [] }],
    },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}
