// Service-worker side of callback batches. The callback never runs here: an executor hands
// its source to an isolated realm (the sandboxed run page), and every browser operation that
// realm asks for comes back through `bridge`, which validates it before routing.
import {
  encodeWireValue,
  wireSchema,
} from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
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

/** One header layer some running batches have changed, and what it held before the first did. */
type ChangedHeaderLayer = {
  /** Undefined for the context's layer, else the page whose own headers these are. */
  pageId?: string;
  original: Record<string, string>;
  /** Running batches that changed this layer and have not yet ended. */
  holders: number;
};

// Batches can run at once against one runtime, so the headers to put back are shared: the first
// batch to change a layer records it, and only the last of them to end restores it. Keyed by
// runtime, then by "context" or "page:<id>".
const changedHeaderLayers = new WeakMap<object, Map<string, ChangedHeaderLayer>>();

// How long a batch waits for its header changes to be undone before it returns. Cleanup that takes
// longer, such as waiting for a hung header call, keeps going after the batch has returned.
const HEADER_RESTORE_WAIT_MS = 1_000;

/**
 * Extra HTTP headers outlive the call that sets them and reach every tab, so a batch's header
 * changes are undone when it ends. Each layer (the context's, or one page's own) is put back to
 * what it held before any running batch changed it, once no batch that changed it is running.
 */
function createHeaderRestorer(router: RPCRouter) {
  const { runtime } = router;
  // Each layer this batch changed, with the header calls on it that are still running.
  const held = new Map<string, Set<Promise<unknown>>>();

  // Looked up on first use, so batches that never touch headers need no runtime.
  function sharedLayers(): Map<string, ChangedHeaderLayer> {
    let layers = changedHeaderLayers.get(runtime);
    if (!layers) changedHeaderLayers.set(runtime, (layers = new Map()));
    return layers;
  }

  function hold(
    key: string,
    pageId: string | undefined,
    read: () => Record<string, string>,
  ): Set<Promise<unknown>> {
    const calls = held.get(key);
    if (calls) return calls;
    const shared = sharedLayers();
    const layer = shared.get(key);
    if (layer) layer.holders += 1;
    else shared.set(key, { pageId, original: read(), holders: 1 });
    const added = new Set<Promise<unknown>>();
    held.set(key, added);
    return added;
  }

  /** Leaves one layer once its calls have settled, restoring it if no other batch holds it. */
  async function release(key: string, calls: Set<Promise<unknown>>): Promise<void> {
    // A header call still running would otherwise land after its layer was put back.
    await Promise.allSettled(calls);
    const shared = sharedLayers();
    const layer = shared.get(key);
    // No await from here until the restore has started: a batch that changes this layer in
    // between must find either this batch still holding it, or its original already back.
    if (!layer || --layer.holders > 0) return;
    shared.delete(key);
    const { pageId, original: headers } = layer;
    if (pageId === undefined) {
      await runtime.contextSetExtraHTTPHeaders({ headers });
      return;
    }
    try {
      runtime.resolvePage(pageId);
    } catch {
      return; // The page closed; its headers went with it.
    }
    await runtime.pageSetExtraHTTPHeaders({ pageId, headers });
  }

  return {
    /** Runs `call`, first recording the headers `request` is about to change. */
    track<Result>(
      request: { method: string; params?: unknown },
      call: () => Promise<Result>,
    ): Promise<Result> {
      let calls: Set<Promise<unknown>>;
      if (request.method === StagehandMethods.contextSetExtraHTTPHeaders.name) {
        calls = hold("context", undefined, () => runtime.contextExtraHTTPHeaders());
      } else if (request.method === StagehandMethods.pageSetExtraHTTPHeaders.name) {
        const method = StagehandMethods.pageSetExtraHTTPHeaders;
        // Bridge requests carry wire-cased params; this parse throws for a malformed call.
        const { pageId } = wireSchema(method.params, method.paramsWire).parse(request.params);
        calls = hold(`page:${pageId}`, pageId, () => runtime.pageExtraHTTPHeaders(pageId));
      } else {
        return call();
      }
      const pending = call();
      calls.add(pending);
      const settled = () => calls.delete(pending);
      pending.then(settled, settled);
      return pending;
    },

    /**
     * Leaves every layer the batch changed. Each layer waits only for its own running calls, so
     * one hung call does not hold back the others. Rejects with the first restore that failed.
     */
    async restore(): Promise<void> {
      const releases = [...held].map(([key, calls]) => release(key, calls));
      held.clear();
      const failed = (await Promise.allSettled(releases)).find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}

/**
 * Waits up to `ms` for `cleanup`, rethrowing its error if it fails in that time. A cleanup still
 * running after that keeps going on its own, and a later failure of it is dropped.
 */
async function settleWithin(cleanup: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  cleanup.catch(() => undefined);
  try {
    await Promise.race([cleanup, waited]);
  } finally {
    clearTimeout(timer);
  }
}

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

    const headers = createHeaderRestorer(router);

    const bridge: CallbackBatchBridge = {
      async request(raw) {
        throwIfAborted();
        assertBridgeAllows((raw as { method?: unknown } | null)?.method);
        const request = StagehandRpcRequestSchema.parse(raw);
        const method = getStagehandMethod(request.method);
        if (!method) throw new Error(`Unknown Stagehand method: ${request.method}`);
        // No await before this point: once the batch ends, every header call is already tracked.
        const result = await headers.track(request, () =>
          router.handle({ ...request, ...traceContext }),
        );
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
      // Bounded, so a hung header call cannot hide the batch's own result or timeout error.
      await settleWithin(headers.restore(), HEADER_RESTORE_WAIT_MS);
    }
  }

  return { run };
}
