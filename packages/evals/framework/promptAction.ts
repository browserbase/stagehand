export type PromptOutcome = "acted" | "no_match" | "refused" | "too_large" | "error";

export type PromptRun = {
  outcome: PromptOutcome;
  promptMs: number;
  /** From the failure, when the model answered that nothing matched. */
  matchProbability?: number;
  error?: unknown;
};

/** Runs one prompt locator action, timing it & naming how it ended. */
export async function runPrompt(action: () => Promise<unknown>): Promise<PromptRun> {
  const started = performance.now();
  try {
    await action();
    return { outcome: "acted", promptMs: Math.round(performance.now() - started) };
  } catch (error) {
    const promptMs = Math.round(performance.now() - started);
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("No element matched the prompt")) {
      const probability = /match probability of ([\d.e-]+)/u.exec(message)?.[1];
      return {
        outcome: "no_match",
        promptMs,
        ...(probability === undefined ? {} : { matchProbability: Number(probability) }),
      };
    }
    if (message.includes("declined to select a prompt target"))
      return { outcome: "refused", promptMs };
    if (message.includes("too large for the decision model"))
      return { outcome: "too_large", promptMs };
    return { outcome: "error", promptMs, error };
  }
}

/** Sums the runs of a task into the fields its result reports. */
export function promptResult(runs: readonly PromptRun[]) {
  const last = runs.at(-1);
  return {
    outcome: runs.find((run) => run.outcome !== "acted")?.outcome ?? last?.outcome,
    promptMs: runs.reduce((total, run) => total + run.promptMs, 0),
    ...(last?.matchProbability === undefined ? {} : { matchProbability: last.matchProbability }),
    ...(runs.some((run) => run.error) ? { error: runs.find((run) => run.error)!.error } : {}),
  };
}
