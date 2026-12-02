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
import type { HandlerContext, RPCRouter } from "./rpcRouter.js";

export type { CallbackBatchFunction, CallbackStagehand } from "./callbackRealm.js";

export type CallbackBatchRuntimeAttachments = {
  callback?: unknown;
};

/** What the isolated realm may ask the service worker to do while its batch runs. */
export type CallbackBatchBridge = {
  /** Routes one JSON-RPC request and returns its result in wire casing. */
  request(request: unknown): Promise<unknown>;
  evaluateWithShadowRoots(pageId: string, functionSource: string): Promise<unknown>;
};

export type CallbackBatchJob = {
  source: string;
  /**
   * The callback the host compiled into this realm. Production executors ignore it; it exists
   * so unit tests can run batches in-process.
   */
  callback?: unknown;
  input: unknown;
  options: CallbackBatchOptions;
  signal: AbortSignal;
  bridge: CallbackBatchBridge;
};

export type CallbackBatchExecutor = (job: CallbackBatchJob) => Promise<CallbackBatchResult>;

// Methods a batch may never call on itself: nesting batches, or managing the client's lifecycle.
const BRIDGE_DENIED_METHODS = new Set<string>([
  StagehandMethods.stagehandCallbackBatch.name,
  StagehandMethods.stagehandInit.name,
  StagehandMethods.stagehandClose.name,
]);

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
        const methodName = (raw as { method?: unknown } | null)?.method;
        if (typeof methodName === "string" && BRIDGE_DENIED_METHODS.has(methodName)) {
          throw new Error(`${methodName} is not available inside callback batches`);
        }
        const request = StagehandRpcRequestSchema.parse(raw);
        const method = getStagehandMethod(request.method);
        if (!method) throw new Error(`Unknown Stagehand method: ${request.method}`);
        const result = await router.handle({ ...request, ...traceContext });
        throwIfAborted();
        return encodeWireValue(method.result.parse(result), method.resultWire);
      },
      async evaluateWithShadowRoots(pageId, functionSource) {
        throwIfAborted();
        if (typeof pageId !== "string" || typeof functionSource !== "string") {
          throw new TypeError("evaluateWithShadowRoots expects a page id and a function source");
        }
        const result = await router.runtime.evaluateWithShadowRoots(pageId, functionSource);
        throwIfAborted();
        return result;
      },
    };

    try {
      const execution = executor({
        source: params.callbackSource,
        callback: runtimeAttachments?.callback,
        input,
        options,
        signal,
        bridge,
      });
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
