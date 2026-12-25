import { RPCClient } from "./rpcClient.js";
import { RPCResponseTimeoutError } from "./rpcErrors.js";
import {
  DefaultExtractDataSchema,
  MAX_CALLBACK_BATCH_TIMEOUT_MS,
  STAGEHAND_PROTOCOL_VERSION,
  StagehandInitParamsSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import { JSONRPCErrorObjectSchema } from "@browserbasehq/stagehand-protocol/json-rpc/schemas";
import {
  StagehandMethods,
  StagehandNotifications,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import type {
  Action,
  ActResult,
  CallbackBatchResult,
  DefaultExtractData,
  ObserveResult,
  StagehandMetrics,
  StagehandRpcNotification,
} from "@browserbasehq/stagehand-protocol/types";
import { z } from "zod/v4";
import { BrowserContext } from "@browserbasehq/stagehand-browser-api/browserContext";
import { resolveBrowserbaseConnection } from "./browserbaseConnection.js";
import { registerDecisionHandler } from "./decisionRpc.js";
import { registerBrowserbaseTransport } from "./browserbaseRpc.js";
import { serializeClientLocatorOptions } from "@browserbasehq/stagehand-browser-api/clientLocatorOptions";
import {
  StagehandCreateOptionsSchema,
  type ResolvedStagehandClientLoggingConfig,
  type ResolvedStagehandClientCreateConfig,
  type StagehandCreateOptions,
} from "./clientSchemas.js";
import {
  StagehandClientActOptionsSchema,
  StagehandClientExtractOptionsSchema,
  StagehandClientObserveOptionsSchema,
  type StagehandClientActOptions,
  type StagehandClientExtractOptions,
  type StagehandClientObserveOptions,
} from "@browserbasehq/stagehand-browser-api/schemas";
import { CDPConnectionClosedError } from "./cdpClient.js";
import { STAGEHAND_SDK_CLIENT_INFO } from "./sdkIdentity.js";
import {
  claimStagehandBrowser,
  invalidateStagehandBrowser,
  releaseStagehandBrowser,
  type ClaimedStagehandBrowser,
  type StagehandBrowser,
} from "./browser/factories.js";
import { attachStagehandBrowserContext, detachStagehandBrowserContext } from "./browser/index.js";
import { withStagehandInitDeadline } from "./timeouts.js";
import {
  CALLBACK_BATCH_CLIENT_GRACE_MS,
  StagehandBatchTimeoutError,
  type ExperimentalBatchCallback,
  type ExperimentalBatchOptions,
} from "./batch.js";

type ProtocolExtractResult = import("@browserbasehq/stagehand-protocol/types").ExtractResult;

export type ExtractResult<Schema extends z.ZodType> = Omit<ProtocolExtractResult, "data"> & {
  data: z.output<Schema>;
};

const isZodSchema = (value: unknown): value is z.ZodType =>
  typeof value === "object" &&
  value !== null &&
  "parse" in value &&
  typeof value.parse === "function" &&
  "safeParse" in value &&
  typeof value.safeParse === "function";

// setTimeout treats larger delays as 1ms; MAX_CALLBACK_BATCH_TIMEOUT_MS leaves 10s below this.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const nativeFunctionSourcePattern =
  /^\s*function(?:\s+[^()]*)?\([^)]*\)\s*\{\s*\[native code\]\s*\}\s*$/;

export class Stagehand {
  isInitialized = false;
  rpcClient: RPCClient | undefined;
  removeNotificationListener: (() => void) | undefined;
  removeClientLLMHandler: (() => void) | undefined;
  private removeClientDecisionHandler: (() => void) | undefined;
  private removeBrowserbaseTransport: (() => void) | undefined;
  closePromise: Promise<void> | undefined;
  initRequestStarted = false;

  private constructor(
    private readonly browserHandle: StagehandBrowser,
    private readonly createConfig: ResolvedStagehandClientCreateConfig,
  ) {}

  static async create(input: StagehandCreateOptions): Promise<Stagehand> {
    const { browser, ...createConfig } = StagehandCreateOptionsSchema.parse(input);
    const claimedBrowser = claimStagehandBrowser(browser);
    const stagehand = new Stagehand(browser, createConfig);
    let lifecycleSignal: AbortSignal | undefined;
    try {
      await withStagehandInitDeadline((signal) => {
        lifecycleSignal = signal;
        return stagehand.initialize(claimedBrowser, signal);
      });
      return stagehand;
    } catch (error) {
      const initFailureIsAmbiguous =
        lifecycleSignal?.aborted ||
        (stagehand.initRequestStarted && !isDefinitiveRPCErrorResponse(error));
      if (initFailureIsAmbiguous) {
        try {
          await invalidateStagehandBrowser(browser);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Stagehand initialization failed ambiguously and browser invalidation also failed",
            { cause: error },
          );
        }
      } else {
        releaseStagehandBrowser(browser);
      }
      throw error;
    }
  }

  get browser(): StagehandBrowser {
    return this.browserHandle;
  }

  get initialized(): boolean {
    return this.isInitialized;
  }

  async metrics(): Promise<StagehandMetrics> {
    return this.connectedRpcClient.send(StagehandMethods.stagehandMetrics, {});
  }

  async experimentalBatch<Result>(
    callback: ExperimentalBatchCallback<undefined, Result>,
  ): Promise<Awaited<Result>>;
  async experimentalBatch<Input, Result>(
    callback: ExperimentalBatchCallback<Input, Result>,
    input: Input,
    options?: ExperimentalBatchOptions,
  ): Promise<Awaited<Result>>;
  async experimentalBatch<Input, Result>(
    callback: ExperimentalBatchCallback<Input, Result>,
    input?: Input,
    options: ExperimentalBatchOptions = {},
  ): Promise<Awaited<Result>> {
    if (typeof callback !== "function") {
      throw new TypeError("stagehand.experimentalBatch() requires a callback function");
    }
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("stagehand.experimentalBatch() options must be an object");
    }
    const parsedInput = input === undefined ? undefined : z.json().parse(input);
    const timeout = options.timeout ?? 30_000;
    if (!Number.isInteger(timeout) || timeout <= 0) {
      throw new RangeError("stagehand.experimentalBatch() timeout must be a positive integer");
    }
    if (timeout > MAX_CALLBACK_BATCH_TIMEOUT_MS) {
      throw new RangeError(
        `stagehand.experimentalBatch() timeout must not exceed ${MAX_CALLBACK_BATCH_TIMEOUT_MS} milliseconds`,
      );
    }
    const callbackSource = Function.prototype.toString.call(callback);
    if (nativeFunctionSourcePattern.test(callbackSource)) {
      throw new TypeError("stagehand.experimentalBatch() callback must be serializable JavaScript");
    }
    const clientTimeout = Math.min(timeout + CALLBACK_BATCH_CLIENT_GRACE_MS, MAX_TIMER_DELAY_MS);

    let result: CallbackBatchResult;
    try {
      result = await this.connectedRpcClient.send(
        StagehandMethods.stagehandCallbackBatch,
        {
          callbackSource,
          ...(parsedInput === undefined ? {} : { input: parsedInput }),
          options: {
            ...(options.page ? { pageId: options.page.pageId } : {}),
            timeout,
          },
        },
        { responseTimeoutMs: clientTimeout },
      );
    } catch (error) {
      if (error instanceof RPCResponseTimeoutError) {
        throw new StagehandBatchTimeoutError({ timeout, clientTimeout }, { cause: error });
      }
      throw error;
    }
    return result.value as Awaited<Result>;
  }

  private async initialize(browser: ClaimedStagehandBrowser, signal: AbortSignal): Promise<void> {
    const createConfig = this.createConfig;
    const browserbaseConnection = resolveBrowserbaseConnection(
      createConfig,
      browser.workerInitMetadata,
    );
    const rpcClient = new RPCClient(browser.cdpClient);
    this.rpcClient = rpcClient;

    try {
      this.removeBrowserbaseTransport = registerBrowserbaseTransport(
        rpcClient,
        browserbaseConnection,
      );
      this.removeNotificationListener = rpcClient.onNotification((notification) =>
        handleStagehandNotification(notification, createConfig.logging),
      );
      if (createConfig.model && "generate" in createConfig.model) {
        const { generate } = createConfig.model;
        this.removeClientLLMHandler = rpcClient.onRequest(StagehandMethods.llmGenerate, (params) =>
          generate(params),
        );
      }

      if (createConfig.decisionModel && "decide" in createConfig.decisionModel) {
        this.removeClientDecisionHandler = registerDecisionHandler(
          rpcClient,
          createConfig.decisionModel.decide,
        );
      }

      const initParams = stagehandCreateParamsForWorker(
        createConfig,
        browser,
        browserbaseConnection !== undefined,
      );
      this.initRequestStarted = true;
      await rpcClient.sendStagehandInit(initParams, signal);
      attachStagehandBrowserContext(
        this.browserHandle,
        new BrowserContext(rpcClient, () => this.browserHandle.close()),
        () => this.close(),
      );
    } catch (error) {
      this.removeBrowserbaseTransport?.();
      this.removeBrowserbaseTransport = undefined;
      this.removeClientDecisionHandler?.();
      this.removeClientDecisionHandler = undefined;
      this.removeClientLLMHandler?.();
      this.removeClientLLMHandler = undefined;
      this.removeNotificationListener?.();
      this.removeNotificationListener = undefined;
      rpcClient.close(new Error("Stagehand initialization failed", { cause: error }), {
        closeTransport: false,
      });
      this.rpcClient = undefined;
      throw error;
    }

    this.isInitialized = true;
    this.closePromise = undefined;
  }

  async act(instruction: string, options?: StagehandClientActOptions): Promise<ActResult>;
  async act(instruction: Action, options?: StagehandClientActOptions): Promise<ActResult>;
  async act(instruction: string | Action, options?: StagehandClientActOptions): Promise<ActResult> {
    const { page, ...clientOptions } = StagehandClientActOptionsSchema.parse(options ?? {});
    const targetPage = page ?? (await this.browser.context.activePage());
    if (!targetPage) throw new Error("Stagehand has no active page.");
    const protocolOptions = serializeClientLocatorOptions("act", targetPage.pageId, clientOptions);
    const response = await this.connectedRpcClient.send(StagehandMethods.stagehandAct, {
      pageId: targetPage.pageId,
      instruction,
      ...(options === undefined ? {} : { options: protocolOptions }),
    });

    return response;
  }

  async observe(
    instruction?: string,
    options?: StagehandClientObserveOptions,
  ): Promise<ObserveResult> {
    const { page, ...clientOptions } = StagehandClientObserveOptionsSchema.parse(options ?? {});
    const targetPage = page ?? (await this.browser.context.activePage());
    if (!targetPage) throw new Error("Stagehand has no active page.");
    const protocolOptions = serializeClientLocatorOptions(
      "observe",
      targetPage.pageId,
      clientOptions,
    );
    const response = await this.connectedRpcClient.send(StagehandMethods.stagehandObserve, {
      pageId: targetPage.pageId,
      ...(instruction === undefined ? {} : { instruction }),
      ...(options === undefined ? {} : { options: protocolOptions }),
    });

    return response;
  }

  async extract(
    instruction: string,
    options?: StagehandClientExtractOptions,
  ): Promise<ExtractResult<z.ZodType<DefaultExtractData>>>;
  async extract<Schema extends z.ZodType>(
    instruction: string,
    schema: Schema,
    options?: StagehandClientExtractOptions,
  ): Promise<ExtractResult<Schema>>;
  async extract<Schema extends z.ZodType | StagehandClientExtractOptions>(
    instruction: string,
    schema?: Schema,
    options?: StagehandClientExtractOptions,
  ): Promise<ExtractResult<z.ZodType>> {
    const hasCustomSchema = isZodSchema(schema);
    const resolvedSchema = hasCustomSchema ? schema : DefaultExtractDataSchema;
    const resolvedOptions = hasCustomSchema ? options : schema;
    const { page, ...clientOptions } = StagehandClientExtractOptionsSchema.parse(
      resolvedOptions ?? {},
    );
    const targetPage = page ?? (await this.browser.context.activePage());
    if (!targetPage) throw new Error("Stagehand has no active page.");
    const protocolOptions = serializeClientLocatorOptions(
      "extract",
      targetPage.pageId,
      clientOptions,
    );
    const response = await this.connectedRpcClient.send(StagehandMethods.stagehandExtract, {
      pageId: targetPage.pageId,
      instruction,
      ...(hasCustomSchema ? { schema: z.json().parse(z.toJSONSchema(resolvedSchema)) } : {}),
      ...(resolvedOptions === undefined ? {} : { options: protocolOptions }),
    });

    return {
      ...response,
      data: resolvedSchema.parse(response.data),
    };
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      let shouldReleaseBrowserClaim = !this.isInitialized;
      try {
        if (this.isInitialized) {
          try {
            await this.rpcClient?.send(StagehandMethods.stagehandClose, {});
            shouldReleaseBrowserClaim = true;
          } catch (error) {
            if (!(error instanceof CDPConnectionClosedError)) throw error;
            shouldReleaseBrowserClaim = true;
          }
        }
      } finally {
        this.removeBrowserbaseTransport?.();
        this.removeBrowserbaseTransport = undefined;
        this.removeClientDecisionHandler?.();
        this.removeClientDecisionHandler = undefined;
        this.removeClientLLMHandler?.();
        this.removeClientLLMHandler = undefined;
        this.removeNotificationListener?.();
        this.removeNotificationListener = undefined;
        this.rpcClient?.close(new Error("Stagehand closed"), { closeTransport: false });
        this.rpcClient = undefined;
        detachStagehandBrowserContext(this.browserHandle);
        if (shouldReleaseBrowserClaim) releaseStagehandBrowser(this.browserHandle);
        this.isInitialized = false;
      }
    })();
    return this.closePromise;
  }

  private get connectedRpcClient(): RPCClient {
    if (!this.isInitialized || !this.rpcClient) {
      throw new Error(
        "Stagehand is unavailable. Create a new instance with await Stagehand.create().",
      );
    }
    return this.rpcClient;
  }
}

function isDefinitiveRPCErrorResponse(error: unknown): boolean {
  return error instanceof Error && JSONRPCErrorObjectSchema.safeParse(error.cause).success;
}

function experimentalDecisionsFromEnv(): unknown {
  const raw =
    typeof process === "undefined" ? undefined : process.env?.STAGEHAND_EXPERIMENTAL_DECISIONS;
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("STAGEHAND_EXPERIMENTAL_DECISIONS must be a JSON object");
  }
}

function stagehandCreateParamsForWorker(
  createConfig: ResolvedStagehandClientCreateConfig,
  browser: ClaimedStagehandBrowser,
  hasBrowserbaseConnection: boolean,
) {
  const {
    logging,
    model,
    decisionModel,
    apiKey: _apiKey,
    apiUrl: _apiUrl,
    ...protocolParams
  } = createConfig;
  const protocolModel = model && "generate" in model ? { source: "client" as const } : model;
  const protocolDecisionModel =
    decisionModel && "decide" in decisionModel
      ? {
          source: "client" as const,
          supports: decisionModel.supports,
          ...(decisionModel.limits === undefined ? {} : { limits: decisionModel.limits }),
        }
      : decisionModel;

  const experimentalDecisions = experimentalDecisionsFromEnv();
  return StagehandInitParamsSchema.parse({
    ...(experimentalDecisions === undefined ? {} : { experimentalDecisions }),
    protocolVersion: STAGEHAND_PROTOCOL_VERSION,
    clientInfo: STAGEHAND_SDK_CLIENT_INFO,
    browserCdpUrl:
      browser.workerInitMetadata.browserCdpUrl ?? browser.cdpClient.webSocketDebuggerUrl,
    logLevel: logging.level,
    ...protocolParams,
    ...(browser.workerInitMetadata.browser === undefined
      ? {}
      : { browser: browser.workerInitMetadata.browser }),
    ...(hasBrowserbaseConnection ? { browserbase: "client" } : {}),
    ...(protocolModel === undefined ? {} : { model: protocolModel }),
    ...(protocolDecisionModel === undefined ? {} : { decisionModel: protocolDecisionModel }),
  });
}

const LOG_LEVEL_PRIORITY = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  off: Number.POSITIVE_INFINITY,
} as const;

function handleStagehandNotification(
  notification: StagehandRpcNotification,
  logging: ResolvedStagehandClientLoggingConfig,
): void {
  if (notification.method !== StagehandNotifications.log.name) return;
  const log = notification.params;
  if (LOG_LEVEL_PRIORITY[log.level] < LOG_LEVEL_PRIORITY[logging.level]) return;

  process.stderr.write(renderStagehandLog(log, logging.format) + "\n");
  if (!logging.onLog) return;

  try {
    const result = logging.onLog(log);
    if (result && typeof result === "object" && "then" in result) {
      void Promise.resolve(result).catch(reportOnLogError);
    }
  } catch (error) {
    reportOnLogError(error);
  }
}

function renderStagehandLog(
  log: Extract<StagehandRpcNotification, { method: "stagehand.log" }>["params"],
  format: ResolvedStagehandClientLoggingConfig["format"],
): string {
  if (format === "json") return JSON.stringify(log);

  const data = Object.keys(log.data).length === 0 ? "" : ` ${JSON.stringify(log.data)}`;
  return `[stagehand] ${log.level.toUpperCase()} ${escapeControlChars(log.message + data)}`;
}

function escapeControlChars(message: string): string {
  // oxlint-disable-next-line no-control-regex -- Match controls intentionally to keep logs on one line.
  return message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (char) => {
    const code = char.charCodeAt(0);
    // JSON.stringify only escapes C0 controls; escape the remaining controls explicitly.
    return code < 0x20
      ? JSON.stringify(char).slice(1, -1)
      : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function reportOnLogError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[stagehand] ERROR onLog callback failed: ${message}\n`);
}
