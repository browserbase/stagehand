import type { RPCMethod } from "@browserbasehq/stagehand-protocol/json-rpc/schemas";
import { encodeWireValue } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import {
  StagehandMethods,
  StagehandRpcRequestSchema,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import type {
  Action,
  CallbackBatchParams,
  CallbackBatchResult,
  LocatorRequestDescriptor,
  StagehandMetrics,
  StagehandRpcNotification,
} from "@browserbasehq/stagehand-protocol/types";
import { z } from "zod/v4";
import type { ExperimentalBatchBrowserContext } from "@browserbasehq/stagehand-browser-api/batch";
import { BrowserContext } from "@browserbasehq/stagehand-browser-api/browserContext";
import {
  StagehandClientActOptionsSchema,
  StagehandClientExtractOptionsSchema,
  StagehandClientObserveOptionsSchema,
  type StagehandClientActOptions,
  type StagehandClientExtractOptions,
  type StagehandClientObserveOptions,
} from "@browserbasehq/stagehand-browser-api/schemas";
import { serializeClientLocatorOptions } from "@browserbasehq/stagehand-browser-api/clientLocatorOptions";
import type { StagehandCommandClient } from "@browserbasehq/stagehand-browser-api/commandClient";
import { Page } from "@browserbasehq/stagehand-browser-api/page";
import { browserPlatform } from "@browserbasehq/stagehand-browser-api/platform";
import type { HandlerContext, RPCRouter } from "./rpcRouter.js";
import { Progress, runWithProgress } from "./understudy/progress.js";

export type CallbackBatchFunction = (batch: CallbackStagehand, input: unknown) => unknown;

export type CallbackBatchRuntimeAttachments = {
  callback?: unknown;
};

class InProcessCommandClient implements StagehandCommandClient {
  readonly platform = browserPlatform;

  #nextRequestId = 1;

  constructor(
    private readonly router: RPCRouter,
    private readonly signal: AbortSignal,
    private readonly traceContext: NonNullable<HandlerContext["traceContext"]>,
  ) {}

  async send<Method extends RPCMethod>(
    method: Method,
    params: z.input<Method["params"]>,
  ): Promise<z.output<Method["result"]>> {
    this.throwIfAborted();
    const parsedParams = method.params.parse(params);
    const request = StagehandRpcRequestSchema.parse({
      jsonrpc: "2.0",
      id: this.#nextRequestId++,
      method: method.name,
      params: encodeWireValue(parsedParams, method.paramsWire),
      ...this.traceContext,
    });
    const result = await this.router.handle(request);
    this.throwIfAborted();
    return method.result.parse(result) as z.output<Method["result"]>;
  }

  onNotification(_listener: (notification: StagehandRpcNotification) => void): () => void {
    throw new Error("Stagehand callback batches do not support page event subscriptions");
  }

  private throwIfAborted(): void {
    if (!this.signal.aborted) return;
    throw this.signal.reason instanceof Error
      ? this.signal.reason
      : new Error("Stagehand callback batch was canceled");
  }
}

type MousePoint = {
  x: number;
  y: number;
};
type MouseButton = "left" | "middle" | "right";
type BatchMouseEvent = MousePoint & {
  buttons: number;
} & (
    | { type: "mouseMoved"; button: MouseButton | "none" }
    | { type: "mousePressed" | "mouseReleased"; button: MouseButton; clickCount: number }
    | { type: "mouseWheel"; deltaX: number; deltaY: number }
  );
const mouseButtonMasks = { left: 1, right: 2, middle: 4 } as const;

function createCallbackMouseInput(
  dispatch: CallbackStagehand["dispatchMouseEvent"],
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

export type CallbackStagehand = {
  page: Page;
  dispatchMouseEvent(pageId: string, event: BatchMouseEvent): Promise<void>;
  frameDragPoint(
    descriptor: LocatorRequestDescriptor,
    functionSource: string,
    options: { position?: MousePoint; force: boolean; timeout: number },
  ): Promise<MousePoint | null>;
  evaluateWithShadowRoots(pageId: string, functionSource: string): Promise<unknown>;
  context: ExperimentalBatchBrowserContext;
  act(instruction: string | Action, options?: StagehandClientActOptions): Promise<unknown>;
  observe(instruction?: string, options?: StagehandClientObserveOptions): Promise<unknown>;
  extract(
    instruction: string,
    schemaOrOptions?: unknown,
    options?: StagehandClientExtractOptions,
  ): Promise<unknown>;
  metrics(): Promise<StagehandMetrics>;
};

export function createCallbackBatchController(router: RPCRouter) {
  async function run(
    params: CallbackBatchParams,
    { runtimeAttachments, traceContext = {} }: HandlerContext,
  ): Promise<CallbackBatchResult> {
    const callback = runtimeAttachments?.callback;
    const { input, options } = params;
    if (typeof callback !== "function") {
      throw new TypeError(
        "Stagehand callback batch request is missing its runtime callback attachment",
      );
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort(new Error(`Stagehand callback batch timed out after ${options.timeout}ms`));
    }, options.timeout);

    const mouse = createCallbackMouseInput(
      (pageId, event) => router.runtime.dispatchMouseEvent(pageId, event),
      controller.signal,
    );
    try {
      const client = new InProcessCommandClient(router, controller.signal, traceContext);
      const context = new BrowserContext(client);
      const page = options.pageId
        ? (await context.pages()).find((candidate) => candidate.pageId === options.pageId)
        : await context.activePage();
      if (!page) {
        throw new Error(
          options.pageId
            ? `Stagehand callback batch page was not found: ${options.pageId}`
            : "Stagehand has no active page.",
        );
      }

      const resolveOperationPage = async (operationPage?: Page): Promise<Page> => {
        if (operationPage) return operationPage;
        const activePage = await context.activePage();
        if (!activePage) throw new Error("Stagehand has no active page.");
        return activePage;
      };

      const stagehand: CallbackStagehand = {
        page,
        context: createCallbackContextFacade(context),
        dispatchMouseEvent: (pageId, event) => mouse.dispatch(pageId, event),
        frameDragPoint: async (descriptor, functionSource, { timeout, ...options }) => {
          controller.signal.throwIfAborted();
          const locator = router.runtime.resolveLocator(descriptor);
          return runWithProgress(
            { name: "resolving frame drag point", timeout, signal: controller.signal },
            (progress) => {
              if (!locator.frameDragPoint)
                throw new Error("Frame drag is unavailable for this locator");
              return locator.frameDragPoint(functionSource, options, progress);
            },
          );
        },
        evaluateWithShadowRoots: async (pageId, functionSource) => {
          if (controller.signal.aborted) throw controller.signal.reason;
          const result = await router.runtime.evaluateWithShadowRoots(pageId, functionSource);
          if (controller.signal.aborted) throw controller.signal.reason;
          return result;
        },
        act: async (instruction, operationOptions) => {
          const { page: operationPage, ...clientOptions } = StagehandClientActOptionsSchema.parse(
            operationOptions ?? {},
          );
          const targetPage = await resolveOperationPage(operationPage);
          const protocolOptions = serializeClientLocatorOptions(
            "act",
            targetPage.pageId,
            clientOptions,
          );
          return await client.send(StagehandMethods.stagehandAct, {
            pageId: targetPage.pageId,
            instruction,
            ...(operationOptions === undefined ? {} : { options: protocolOptions }),
          });
        },
        observe: async (instruction, operationOptions) => {
          const { page: operationPage, ...clientOptions } =
            StagehandClientObserveOptionsSchema.parse(operationOptions ?? {});
          const targetPage = await resolveOperationPage(operationPage);
          const protocolOptions = serializeClientLocatorOptions(
            "observe",
            targetPage.pageId,
            clientOptions,
          );
          return await client.send(StagehandMethods.stagehandObserve, {
            pageId: targetPage.pageId,
            ...(instruction === undefined ? {} : { instruction }),
            ...(operationOptions === undefined ? {} : { options: protocolOptions }),
          });
        },
        extract: async (...args) => {
          const [instruction, schemaOrOptions, explicitOptions] = args;
          const optionsOnly =
            args.length < 3 &&
            schemaOrOptions !== undefined &&
            StagehandClientExtractOptionsSchema.safeParse(schemaOrOptions).success;
          const schema = optionsOnly ? undefined : schemaOrOptions;
          const clientOptions = optionsOnly
            ? StagehandClientExtractOptionsSchema.parse(schemaOrOptions)
            : explicitOptions === undefined
              ? undefined
              : StagehandClientExtractOptionsSchema.parse(explicitOptions);
          const { page: operationPage, ...optionsWithoutPage } = clientOptions ?? {};
          const targetPage = await resolveOperationPage(operationPage);
          const protocolOptions =
            clientOptions === undefined
              ? undefined
              : serializeClientLocatorOptions("extract", targetPage.pageId, optionsWithoutPage);
          return await client.send(StagehandMethods.stagehandExtract, {
            pageId: targetPage.pageId,
            instruction,
            ...(schema === undefined ? {} : { schema: z.json().parse(schema) }),
            ...(protocolOptions === undefined ? {} : { options: protocolOptions }),
          });
        },
        metrics: async () => await client.send(StagehandMethods.stagehandMetrics, {}),
      };

      const callbackPromise = Promise.resolve().then(() =>
        (callback as CallbackBatchFunction)(stagehand, input),
      );
      const result = await Promise.race([
        callbackPromise,
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
            once: true,
          });
        }),
      ]);
      if (result === undefined) return {};
      return { value: jsonRoundTrip(result) };
    } finally {
      clearTimeout(timeoutId);
      if (!controller.signal.aborted) {
        controller.abort(new Error("Stagehand callback batch has completed"));
      }
      // A timeout can end the batch before the facade's own finally block runs.
      await mouse.releaseHeldButtons();
    }
  }

  return { run };
}

function createCallbackContextFacade(context: BrowserContext): ExperimentalBatchBrowserContext {
  const facade = Object.create(null) as Record<PropertyKey, unknown>;
  const descriptors = Object.getOwnPropertyDescriptors(BrowserContext.prototype);

  for (const [property, descriptor] of Object.entries(descriptors)) {
    if (property === "constructor" || property === "close") continue;

    if (typeof descriptor.value === "function") {
      const method = descriptor.value as (...args: unknown[]) => unknown;
      Object.defineProperty(facade, property, {
        configurable: false,
        enumerable: descriptor.enumerable,
        value: (...args: unknown[]) => Reflect.apply(method, context, args),
        writable: false,
      });
      continue;
    }

    if (descriptor.get) {
      // oxlint-disable-next-line typescript/unbound-method
      const getter = descriptor.get;
      Object.defineProperty(facade, property, {
        configurable: false,
        enumerable: descriptor.enumerable,
        get: () => Reflect.apply(getter, context, []),
      });
    }
  }

  return Object.freeze(facade) as ExperimentalBatchBrowserContext;
}

function jsonRoundTrip(value: unknown): z.output<ReturnType<typeof z.json>> {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new TypeError("Stagehand callback batch result must be JSON-serializable", {
      cause: error,
    });
  }
  if (serialized === undefined) {
    throw new TypeError("Stagehand callback batch result must be JSON-serializable");
  }
  return z.json().parse(JSON.parse(serialized));
}
