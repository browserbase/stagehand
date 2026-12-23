// Service-worker side of callback batches. The callback never runs here: an executor hands
// its source to an isolated realm (the sandboxed run page), and every browser operation that
// realm asks for comes back through `bridge`, which validates it before routing.
import { encodeWireValue } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import {
  StagehandMethods,
  StagehandRpcRequestSchema,
  getStagehandMethod,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import type {
  CallbackBatchOptions,
  CallbackBatchParams,
  CallbackBatchResult,
} from "@browserbasehq/stagehand-protocol/types";
import { assertBridgeAllows } from "./bridgePolicy.js";
import type { HandlerContext, RPCRouter } from "./rpcRouter.js";
import type { RoleMatchQuery } from "./understudy/roleMatchEvaluation.js";

export type { CallbackBatchFunction, CallbackStagehand } from "./callbackRealm.js";

export type CallbackBatchRuntimeAttachments = {
  callback?: unknown;
};

/** What the isolated realm may ask the service worker to do while its batch runs. */
export type CallbackBatchBridge = {
  /** Routes one JSON-RPC request and returns its result in wire casing. */
  request(request: unknown): Promise<unknown>;
  evaluateWithShadowRoots(pageId: string, functionSource: string): Promise<unknown>;
  evaluateWithRoleMatches(
    pageId: string,
    queries: RoleMatchQuery[],
    functionSource: string,
  ): Promise<unknown>;
};

export type CallbackBatchJob = {
  source: string;
  input: unknown;
  options: CallbackBatchOptions;
  signal: AbortSignal;
  bridge: CallbackBatchBridge;
};

/**
 * Runs a batch's source in an isolated realm. `attachments` carry a callback the host compiled in
 * this realm; production executors ignore them, and only in-process test executors read them.
 */
export type CallbackBatchExecutor = (
  job: CallbackBatchJob,
  attachments?: CallbackBatchRuntimeAttachments,
) => Promise<CallbackBatchResult>;

export const missingCallbackBatchExecutor: CallbackBatchExecutor = async () => {
  throw new Error("Stagehand callback batches are not available: no isolated run host is set up");
};

export function createCallbackBatchController(
  router: RPCRouter,
  executor: CallbackBatchExecutor = missingCallbackBatchExecutor,
) {
  async function run(
    params: CallbackBatchParams,
    { runtimeAttachments, traceContext = {} }: HandlerContext,
  ): Promise<CallbackBatchResult> {
    const { input, options } = params;
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = Date.now() + options.timeout;
    const timeoutId = setTimeout(() => {
      controller.abort(new Error(`Stagehand callback batch timed out after ${options.timeout}ms`));
    }, options.timeout);

    const throwIfAborted = () => {
      if (!signal.aborted) return;
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Stagehand callback batch was canceled");
    };

    const bridge: CallbackBatchBridge = {
      async request(raw) {
        throwIfAborted();
        assertBridgeAllows((raw as { method?: unknown } | null)?.method);
        const request = StagehandRpcRequestSchema.parse(raw);
        const method = getStagehandMethod(request.method);
        if (!method) throw new Error(`Unknown Stagehand method: ${request.method}`);
        const result = await router.handle({ ...request, ...traceContext });
        throwIfAborted();
        return encodeWireValue(method.result.parse(result), method.resultWire);
      },
      async evaluateWithShadowRoots(pageId, functionSource) {
        throwIfAborted();
        // Runs page code with the same reach as page.evaluate, so it follows that method's policy.
        assertBridgeAllows(StagehandMethods.pageEvaluate.name);
        if (typeof pageId !== "string" || typeof functionSource !== "string") {
          throw new TypeError("evaluateWithShadowRoots expects a page id and a function source");
        }
        const result = await router.runtime.evaluateWithShadowRoots(pageId, functionSource);
        throwIfAborted();
        return result;
      },
      async evaluateWithRoleMatches(pageId, queries, functionSource) {
        throwIfAborted();
        // Runs page code with the same reach as page.evaluate, so it follows that method's policy.
        assertBridgeAllows(StagehandMethods.pageEvaluate.name);
        if (
          typeof pageId !== "string" ||
          !Array.isArray(queries) ||
          typeof functionSource !== "string"
        ) {
          throw new TypeError(
            "evaluateWithRoleMatches expects a page id, a query list and a function source",
          );
        }
        // Bounded by the batch's own deadline, so a stalled CDP call ends with the batch and
        // releases its handles.
        const result = await router.runtime.evaluateWithRoleMatches(
          pageId,
          queries,
          functionSource,
          Math.max(1, deadline - Date.now()),
        );
        throwIfAborted();
        return result;
      },
    };

    try {
      const execution = executor(
        { source: params.callbackSource, input, options, signal, bridge },
        runtimeAttachments,
      );
      return await Promise.race([
        execution,
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timeoutId);
      if (!signal.aborted) controller.abort(new Error("Stagehand callback batch has completed"));
    }
  }

  return { run };
}
