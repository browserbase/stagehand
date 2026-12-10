import {
  StagehandMethods,
  StagehandNotifications,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import type { RPCClient } from "./rpcClient.js";
import type { Progress } from "../understudy/progress.js";
import {
  createDecisionRequestResultSchema,
  DecisionRequestParamsSchema,
  parseDecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";

export type ClientDecisionRequest = (
  params: DecisionRequestParams,
  signal: AbortSignal,
) => Promise<DecisionRequestResult>;

export function requestDecision(
  client: RPCClient,
  params: DecisionRequestParams,
  signal: AbortSignal,
): Promise<DecisionRequestResult> {
  return client.send(StagehandMethods.decisionRequest, params, {
    signal,
    onAbort: (requestId, reason) =>
      client.notify(StagehandNotifications.decisionCancel, {
        requestId,
        reason: reason instanceof Error && reason.name === "TimeoutError" ? "timeout" : "cancelled",
      }),
  });
}

export class DecisionModelNotConfiguredError extends Error {
  constructor() {
    super("A decision model was not configured during Stagehand initialization");
    this.name = "DecisionModelNotConfiguredError";
  }
}

export class DecisionModelConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionModelConfigurationError";
  }
}

export async function decideWithClientDecision(
  request: ClientDecisionRequest,
  input: Omit<DecisionRequestParams, "remainingTimeoutMs">,
  progress: Progress,
  signal?: AbortSignal,
): Promise<DecisionRequestResult> {
  const combined = signal ? AbortSignal.any([progress.signal, signal]) : progress.signal;
  return progress.run("waiting for decision", async () => {
    combined.throwIfAborted();
    const params = DecisionRequestParamsSchema.parse(input);
    const resultSchema = createDecisionRequestResultSchema(params);
    let onAbort: (() => void) | undefined;
    try {
      const stopped = new Promise<never>((_, reject) => {
        onAbort = () => reject(combined.reason);
        combined.addEventListener("abort", onAbort, { once: true });
      });
      const work = Promise.resolve().then(() => {
        progress.throwIfStopped();
        combined.throwIfAborted();
        const remaining = progress.remainingMs();
        const { remainingTimeoutMs: _, ...task } = params;
        return request(
          { ...task, ...(remaining === Infinity ? {} : { remainingTimeoutMs: remaining }) },
          combined,
        );
      });
      const result = await Promise.race([work, stopped]);
      progress.throwIfStopped();
      combined.throwIfAborted();
      return parseDecisionRequestResult(resultSchema, result);
    } catch (error) {
      progress.throwIfStopped();
      combined.throwIfAborted();
      throw error;
    } finally {
      if (onAbort) combined.removeEventListener("abort", onAbort);
    }
  });
}
