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
import type { RPCClient, RPCRequestContext } from "./rpcClient.js";

export function registerDecisionHandler(
  client: RPCClient,
  choose: (
    params: DecisionChooseParams,
    context: RPCRequestContext,
  ) => DecisionChooseResult | Promise<DecisionChooseResult>,
): () => void {
  return client.onRequest(StagehandMethods.decisionChoose, async (params, context) => {
    const resultSchema = createDecisionChooseResultSchema(params);
    return resultSchema.parse(await choose(params, context));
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
