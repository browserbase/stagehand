import {
  StagehandMethods,
  StagehandNotifications,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import {
  createDecisionRequestResultSchema,
  parseDecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionCancelParams,
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import type { RPCClient } from "./rpcClient.js";

export type DecisionRequest = Omit<DecisionRequestParams, "remainingTimeoutMs">;
export type DecisionResult = DecisionRequestResult;
export type DecisionContext = {
  readonly requestId: number;
  readonly signal: AbortSignal;
  /** Remaining milliseconds, or Infinity when the operation has no deadline. */
  remainingMs(): number;
};
export type DecisionCallback = (
  input: DecisionRequest,
  context: DecisionContext,
) => DecisionResult | Promise<DecisionResult>;

/** Names the budget the request arrived with, which is what remained of the action's timeout. */
function timedOut(remainingTimeoutMs: number | undefined): DOMException {
  return new DOMException(
    remainingTimeoutMs === undefined
      ? "Decision timed out"
      : `Decision timed out after its ${Math.ceil(remainingTimeoutMs)}ms budget`,
    "TimeoutError",
  );
}

export function registerDecisionHandler(client: RPCClient, decide: DecisionCallback): () => void {
  const pending = new Map<number, { controller: AbortController; remainingTimeoutMs?: number }>();
  const removeRequest = client.onRequest(
    StagehandMethods.decisionRequest,
    async (params, context) => {
      if (pending.has(context.requestId)) throw new Error("Decision request ID is already in use");
      const resultSchema = createDecisionRequestResultSchema(params);
      const { remainingTimeoutMs, ...input } = params;
      const deadline =
        remainingTimeoutMs === undefined ? Infinity : performance.now() + remainingTimeoutMs;
      const remainingMs = () => Math.max(0, deadline - performance.now());
      const controller = new AbortController();
      const signal = AbortSignal.any([context.signal, controller.signal]);
      pending.set(context.requestId, { controller, remainingTimeoutMs });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const check = () => {
        if (remainingMs() === 0) controller.abort(timedOut(remainingTimeoutMs));
        signal.throwIfAborted();
      };
      const expire = () => {
        if (remainingMs() === 0) controller.abort(timedOut(remainingTimeoutMs));
        else if (deadline !== Infinity)
          timer = setTimeout(expire, Math.min(2_147_483_647, Math.ceil(remainingMs())));
      };
      try {
        expire();
        check();
        const stopped = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        const work = Promise.resolve().then(() => {
          check();
          return decide(input, { requestId: context.requestId, signal, remainingMs });
        });
        const result = await Promise.race([work, stopped]);
        check();
        return parseDecisionRequestResult(resultSchema, result);
      } catch (error) {
        check();
        throw error;
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
        pending.delete(context.requestId);
      }
    },
  );
  const removeCancellation = registerDecisionCancellation(client, ({ requestId, reason }) => {
    const request = pending.get(requestId);
    request?.controller.abort(
      reason === "timeout"
        ? timedOut(request.remainingTimeoutMs)
        : new DOMException("Decision cancelled", "AbortError"),
    );
  });
  return () => {
    removeRequest();
    removeCancellation();
    for (const { controller } of pending.values())
      controller.abort(new DOMException("Decision handler removed", "AbortError"));
    pending.clear();
  };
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
