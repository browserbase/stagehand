import { describe, expect, it, vi } from "vitest";
import { promptResult, runPrompt, runPrompts } from "../../framework/promptAction.js";

describe("prompt action runs", () => {
  it.each([
    [
      "No element matched the prompt: the decision model gave a match probability of 0.02",
      { outcome: "no_match", matchProbability: 0.02 },
    ],
    [
      "No element matched the prompt: the scope has no elements that support this action",
      { outcome: "no_match" },
    ],
    ["The decision model declined to select a prompt target", { outcome: "refused" }],
    [
      "The prompt's scope is too large for the decision model: 2572 elements support this action",
      { outcome: "too_large" },
    ],
  ])("names how %j ended", async (message, expected) => {
    const run = await runPrompt(async () => {
      throw new Error(message);
    });
    expect(run).toMatchObject(expected);
    expect(run.promptMs).toBeGreaterThanOrEqual(0);
    expect(run.error).toBeUndefined();
  });

  it("keeps an unexpected failure, & reports a completed action as acted", async () => {
    const failure = new Error("locator.click timed out after 300ms");
    expect(
      await runPrompt(async () => {
        throw failure;
      }),
    ).toMatchObject({ outcome: "error", error: failure });
    expect(await runPrompt(async () => undefined)).toMatchObject({ outcome: "acted" });
  });

  it("stops a sequence at the first action that does not act, & reports its message", async () => {
    const third = vi.fn(async () => undefined);
    const runs = await runPrompts([
      async () => undefined,
      async () => {
        throw new Error("APC frame changed during candidate preparation: F1");
      },
      third,
    ]);
    expect(runs.map((run) => run.outcome)).toEqual(["acted", "error"]);
    expect(third).not.toHaveBeenCalled();
    expect(promptResult(runs)).toMatchObject({
      outcome: "error",
      failedStep: 2,
      error: "APC frame changed during candidate preparation: F1",
    });
  });

  it("sums the time of a task's actions & reports the first that did not act", () => {
    expect(
      promptResult([
        { outcome: "acted", promptMs: 120 },
        { outcome: "no_match", promptMs: 80, matchProbability: 0.01 },
      ]),
    ).toEqual({ outcome: "no_match", failedStep: 2, promptMs: 200, matchProbability: 0.01 });
    expect(promptResult([{ outcome: "acted", promptMs: 50 }])).toEqual({
      outcome: "acted",
      promptMs: 50,
    });
    expect(
      promptResult([
        { outcome: "no_match", promptMs: 10, matchProbability: 0.03 },
        { outcome: "acted", promptMs: 10 },
      ]),
    ).toEqual({ outcome: "no_match", failedStep: 1, promptMs: 20, matchProbability: 0.03 });
  });
});
