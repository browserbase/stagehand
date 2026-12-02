import {
  StagehandMethods,
  StagehandNotifications,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import { createDecisionChooseResultSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionCancelParams,
  DecisionChooseParams,
  DecisionChooseResult,
} from "@browserbasehq/stagehand-protocol/types";
import type { RPCClient } from "./rpcClient.js";

export type DecisionChooseInput = Omit<DecisionChooseParams, "timeoutMs">;
export type DecisionContext = {
  readonly requestId: number;
  readonly signal: AbortSignal;
  remainingMs(): number;
};
export type DecisionChooseCallback = (
  input: DecisionChooseInput,
  context: DecisionContext,
) => DecisionChooseResult | Promise<DecisionChooseResult>;

export function registerDecisionHandler(
  client: RPCClient,
  choose: DecisionChooseCallback,
): () => void {
  return client.onRequest(StagehandMethods.decisionChoose, async (params, context) => {
    const resultSchema = createDecisionChooseResultSchema(params);
    const { timeoutMs, ...input } = params;
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
    return resultSchema.parse(
      await choose(input, {
        ...context,
        remainingMs: () => Math.max(0, deadline - performance.now()),
      }),
    );
  });
}

export function registerDecisionCancellation(
  client: RPCClient,
  cancel: (params: DecisionCancelParams) => void,
): () => void {
  return client.onNotification((notification) => {
    if (notification.method === StagehandNotifications.decisionCancel.name)
      cancel(notification.params);
  });
}
