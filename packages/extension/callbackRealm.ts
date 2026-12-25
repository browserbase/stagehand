// Runs a callback batch inside the realm that holds the callback: the sandboxed run page in
// production. Nothing here may touch extension APIs; every browser operation leaves through
// the transport as a JSON-RPC request that the service worker checks before routing.
import type { RPCMethod } from "@browserbasehq/stagehand-protocol/json-rpc/schemas";
import {
  encodeWireValue,
  wireSchema,
} from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import {
  StagehandMethods,
  StagehandRpcRequestSchema,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import type {
  Action,
  CallbackBatchOptions,
  CallbackBatchResult,
  StagehandMetrics,
  StagehandRpcNotification,
  StagehandRpcRequest,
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
import type { RoleMatchQuery } from "./understudy/roleMatchEvaluation.js";

export type CallbackBatchFunction = (batch: CallbackStagehand, input: unknown) => unknown;

export type CallbackStagehand = {
  page: Page;
  evaluateWithShadowRoots(pageId: string, functionSource: string): Promise<unknown>;
  evaluateWithRoleMatches(
    pageId: string,
    queries: RoleMatchQuery[],
    functionSource: string,
  ): Promise<unknown>;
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

/** How the realm reaches the service worker. Results come back in wire casing. */
export type CallbackRealmTransport = {
  request(request: StagehandRpcRequest): Promise<unknown>;
  evaluateWithShadowRoots(pageId: string, functionSource: string): Promise<unknown>;
  evaluateWithRoleMatches(
    pageId: string,
    queries: RoleMatchQuery[],
    functionSource: string,
  ): Promise<unknown>;
};

class TransportCommandClient implements StagehandCommandClient {
  readonly platform = browserPlatform;

  #nextRequestId = 1;

  constructor(
    private readonly transport: CallbackRealmTransport,
    private readonly signal: AbortSignal,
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
    });
    const result = await this.transport.request(request);
    this.throwIfAborted();
    return wireSchema(method.result, method.resultWire).parse(result) as z.output<Method["result"]>;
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

export async function runCallbackInRealm(job: {
  callback: CallbackBatchFunction;
  input: unknown;
  options: CallbackBatchOptions;
  transport: CallbackRealmTransport;
  signal: AbortSignal;
}): Promise<CallbackBatchResult> {
  const { callback, input, options, transport, signal } = job;
  const completion = new AbortController();
  const operationSignal = AbortSignal.any([signal, completion.signal]);
  try {
    const client = new TransportCommandClient(transport, operationSignal);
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
      evaluateWithShadowRoots: async (pageId, functionSource) => {
        if (operationSignal.aborted) throw operationSignal.reason;
        const result = await transport.evaluateWithShadowRoots(pageId, functionSource);
        if (operationSignal.aborted) throw operationSignal.reason;
        return result;
      },
      evaluateWithRoleMatches: async (pageId, queries, functionSource) => {
        if (operationSignal.aborted) throw operationSignal.reason;
        // The service worker bounds the call by the batch's deadline.
        const result = await transport.evaluateWithRoleMatches(pageId, queries, functionSource);
        if (operationSignal.aborted) throw operationSignal.reason;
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
        const { page: operationPage, ...clientOptions } = StagehandClientObserveOptionsSchema.parse(
          operationOptions ?? {},
        );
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

    const callbackPromise = Promise.resolve().then(() => callback(stagehand, input));
    const result = await Promise.race([
      callbackPromise,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
    if (result === undefined) return {};
    return { value: jsonRoundTrip(result) };
  } finally {
    completion.abort(new Error("Stagehand callback batch has completed"));
  }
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
