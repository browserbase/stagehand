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
import { LocatorRequestDescriptorSchema } from "@browserbasehq/stagehand-protocol/schemas";
import { z } from "zod/v4";
import type { CallbackRealmTransport } from "./callbackRealm.js";
import {
  dragPointOptionsSchema,
  mouseEventSchema,
  type BatchMouseEvent,
  type MouseButton,
  type MousePoint,
} from "./callbackDrag.js";
import { assertBridgeAllows } from "./bridgePolicy.js";
import type { HandlerContext, RPCRouter } from "./rpcRouter.js";
import { Progress, runWithProgress } from "./understudy/progress.js";

export type { CallbackBatchFunction, CallbackStagehand } from "./callbackRealm.js";

export type CallbackBatchRuntimeAttachments = {
  callback?: unknown;
};

const mouseButtonMasks = { left: 1, right: 2, middle: 4 } as const;

function createCallbackMouseInput(
  dispatch: (pageId: string, event: BatchMouseEvent) => Promise<void>,
  signal: AbortSignal,
) {
  type PageMouseState = {
    pending: Promise<void>;
    held: Map<MouseButton, number>;
    point: MousePoint;
  };
  const pages = new Map<string, PageMouseState>();

  return {
    async dispatch(pageId: string, event: BatchMouseEvent): Promise<void> {
      signal.throwIfAborted();
      const page = pages.get(pageId) ?? {
        pending: Promise.resolve(),
        held: new Map<MouseButton, number>(),
        point: { x: 0, y: 0 },
      };
      pages.set(pageId, page);
      const { held } = page;
      const operation = page.pending.then(async () => {
        signal.throwIfAborted();
        page.point = { x: event.x, y: event.y };
        // A failed request may already have reached Chrome.
        if (event.type === "mousePressed") held.set(event.button, event.clickCount);
        await dispatch(pageId, event);
        if (event.type === "mouseReleased") held.delete(event.button);
      });
      page.pending = operation.catch(() => undefined);
      return operation;
    },
    async releaseHeldButtons(): Promise<void> {
      if (![...pages.values()].some(({ held }) => held.size > 0)) return;
      await new Progress("callback mouse cleanup", 0).cleanup(async () => {
        await Promise.all(
          [...pages].map(async ([pageId, page]) => {
            const { pending, held } = page;
            if (held.size === 0) return;
            await pending;
            let buttons = [...held.keys()].reduce(
              (mask, button) => mask | mouseButtonMasks[button],
              0,
            );
            for (const [button, clickCount] of [...held].reverse()) {
              buttons &= ~mouseButtonMasks[button];
              await dispatch(pageId, {
                type: "mouseReleased",
                ...page.point,
                button,
                buttons,
                clickCount,
              }).catch(() => undefined);
            }
          }),
        );
      });
    },
  };
}

/** What the isolated realm may ask the service worker to do while its batch runs. */
export type CallbackBatchBridge = CallbackRealmTransport & {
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

    const mouse = createCallbackMouseInput(
      (pageId, event) => router.runtime.dispatchMouseEvent(pageId, event),
      signal,
    );
    const bridge: CallbackBatchBridge = {
      async dispatchMouseEvent(pageId, event) {
        throwIfAborted();
        assertBridgeAllows(StagehandMethods.pageClick.name);
        await mouse.dispatch(z.string().parse(pageId), mouseEventSchema.parse(event));
        throwIfAborted();
      },
      async frameDragPoint(descriptor, functionSource, options) {
        throwIfAborted();
        assertBridgeAllows(StagehandMethods.pageEvaluate.name);
        const locator = router.runtime.resolveLocator(
          LocatorRequestDescriptorSchema.parse(descriptor),
        );
        const source = z.string().parse(functionSource);
        const { timeout, ...pointOptions } = dragPointOptionsSchema.parse(options);
        const result = await runWithProgress(
          { name: "resolving frame drag point", timeout, signal },
          (progress) => {
            if (!locator.frameDragPoint)
              throw new Error("Frame drag is unavailable for this locator");
            return locator.frameDragPoint(source, pointOptions, progress);
          },
        );
        throwIfAborted();
        return result;
      },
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
      await mouse.releaseHeldButtons();
    }
  }

  return { run };
}
