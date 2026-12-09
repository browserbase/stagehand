import type { DecisionCallback } from "./decisionRpc.js";
import { z } from "zod/v4";
import type Browserbase from "@browserbasehq/sdk";
import type { ClientOptions } from "@browserbasehq/sdk";
import type { StagehandLog } from "@browserbasehq/stagehand-protocol/types";
import {
  BrowserbaseRegionSchema,
  ClientDecisionModelReferenceSchema,
  DecisionModelConfigSchema,
  LLMGenerateParamsSchema,
  LLMGenerateResultSchema,
  ModelConfigSchema,
  StagehandInitParamsSchema,
  StagehandLogLevelSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import { isStagehandBrowser, type StagehandBrowser } from "./browser/index.js";

export {
  StagehandClientActOptionsSchema,
  StagehandClientObserveOptionsSchema,
  StagehandClientExtractOptionsSchema,
  WebMCPToolsOptionsSchema,
  WebMCPInvokeOptionsSchema,
  WebMCPResultOptionsSchema,
  type StagehandClientActOptions,
  type StagehandClientObserveOptions,
  type StagehandClientExtractOptions,
  type WebMCPToolsOptions,
  type WebMCPInvokeOptions,
  type WebMCPResultOptions,
} from "@browserbasehq/stagehand-browser-api/schemas";

export const LocalBrowserLaunchOptionsSchema = z
  .strictObject({
    args: z.array(z.string()).optional(),
    executablePath: z.string().optional(),
    port: z.number().optional(),
    userDataDir: z.string().optional(),
    preserveUserDataDir: z.boolean().optional(),
    headless: z.boolean().optional(),
    devtools: z.boolean().optional(),
    chromiumSandbox: z.boolean().optional(),
    ignoreDefaultArgs: z.union([z.boolean(), z.array(z.string())]).optional(),
    proxy: z
      .strictObject({
        server: z.string(),
        bypass: z.string().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
      })
      .optional(),
    locale: z.string().optional(),
    viewport: z.strictObject({ width: z.number(), height: z.number() }).optional(),
    deviceScaleFactor: z.number().optional(),
    hasTouch: z.boolean().optional(),
    ignoreHTTPSErrors: z.boolean().optional(),
    downloadsPath: z.string().optional(),
    acceptDownloads: z.boolean().optional(),
    keepAlive: z.boolean().optional(),
  })
  .meta({ id: "LocalBrowserLaunchOptions" });

const CDPHeadersSchema = z.preprocess(
  (value) => {
    try {
      if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))
      )
        return null;
      const entries = Object.entries(value);
      if (
        !entries.every(
          ([name, content]) =>
            name.length > 0 &&
            !/[^!#$%&'*+\-.^_`|~0-9A-Za-z]/.test(name) &&
            typeof content === "string" &&
            !/[^\t\x20-\x7e]/.test(content) &&
            content === content.replace(/^[ \t]+|[ \t]+$/g, ""),
        )
      )
        return null;
      return Object.fromEntries(entries);
    } catch {
      return null;
    }
  },
  z.record(z.string(), z.string(), {
    error:
      "headers must map valid HTTP header names to ASCII string values without leading or trailing spaces or tabs",
  }),
);

export const LocalBrowserConnectOptionsSchema = z
  .strictObject({
    cdpUrl: z.string().min(1),
    /** Headers for client-side CDP discovery and WebSocket connections. */
    headers: CDPHeadersSchema.optional(),
    extensionId: z.string().optional(),
    /** Use the Stagehand extension already installed in the browser. */
    preloadedExtension: z.literal(true).optional(),
    /** Route extension CDP traffic through this SDK connection. */
    relayExtensionCdp: z.literal(true).optional(),
    /**
     * Browser-level CDP WebSocket URL dialed by the extension inside Chrome.
     * Defaults to the client's URL. Set this when the client connects through
     * a gateway the extension cannot or should not use.
     */
    extensionCdpUrl: z
      .url({ protocol: /^wss?$/, hostname: /.+/ })
      .refine(
        (value) => {
          try {
            return new URL(value).port !== "0";
          } catch {
            return false;
          }
        },
        { message: "Port must be between 1 and 65535" },
      )
      .optional(),
  })
  .refine(({ relayExtensionCdp, extensionCdpUrl }) => !relayExtensionCdp || !extensionCdpUrl, {
    message: "relayExtensionCdp and extensionCdpUrl cannot be used together",
    path: ["extensionCdpUrl"],
  })
  .meta({ id: "LocalBrowserConnectOptions" });

export const DEFAULT_BROWSERBASE_URL = "https://api.browserbase.com";

/**
 * HTTP settings for the Browserbase SDK client that Stagehand creates for session and extension
 * management. `apiKey` and `baseUrl` stay top-level so one key authenticates both Browserbase and
 * the Stagehand runtime.
 */
export type BrowserbaseClientOptions = Pick<
  ClientOptions,
  "timeout" | "maxRetries" | "defaultHeaders" | "defaultQuery" | "fetch"
>;

const BrowserbaseClientOptionsSchema: z.ZodType<
  BrowserbaseClientOptions,
  BrowserbaseClientOptions
> = z.strictObject({
  timeout: z.int().nonnegative().optional(),
  maxRetries: z.int().nonnegative().optional(),
  defaultHeaders: z.record(z.string(), z.string().nullable().optional()).optional(),
  defaultQuery: z.record(z.string(), z.string().optional()).optional(),
  fetch: z
    .custom<NonNullable<ClientOptions["fetch"]>>((value) => typeof value === "function", {
      message: "fetch must be a function",
    })
    .optional(),
});

type BrowserbaseLaunchOptionsInput = Browserbase.SessionCreateParams & {
  apiKey: string;
  baseUrl?: string;
  clientOptions?: BrowserbaseClientOptions;
};

type BrowserbaseLaunchOptionsOutput = Browserbase.SessionCreateParams & {
  apiKey: string;
  baseUrl: string;
  clientOptions?: BrowserbaseClientOptions;
};

export const BrowserbaseLaunchOptionsSchema = z
  .looseObject({
    apiKey: z.string().min(1),
    baseUrl: z.url().default(DEFAULT_BROWSERBASE_URL),
    clientOptions: BrowserbaseClientOptionsSchema.optional(),
    apiUrl: z.never().optional(),
    type: z.never().optional(),
  })
  .meta({ id: "BrowserbaseLaunchOptions" }) as z.ZodType<
  BrowserbaseLaunchOptionsOutput,
  BrowserbaseLaunchOptionsInput
>;

export const BrowserbaseConnectOptionsSchema = z
  .strictObject({
    apiKey: z.string().min(1),
    baseUrl: z.url().default(DEFAULT_BROWSERBASE_URL),
    clientOptions: BrowserbaseClientOptionsSchema.optional(),
    sessionId: z.string().min(1),
    signingKey: z.string().min(1).optional(),
    extensionId: z.string().optional(),
  })
  .meta({ id: "BrowserbaseConnectOptions" });

const BrowserbaseCredentialsShape = {
  apiKey: z.string().min(1),
  baseUrl: z.url().default(DEFAULT_BROWSERBASE_URL),
};

export const BrowserbaseSearchOptionsSchema = z
  .strictObject({
    ...BrowserbaseCredentialsShape,
    query: z.string().min(1).max(200),
    numResults: z.int().min(1).max(25).optional(),
  })
  .meta({ id: "BrowserbaseSearchOptions" });

export const BrowserbaseFetchOptionsSchema = z
  .strictObject({
    ...BrowserbaseCredentialsShape,
    url: z.url(),
    allowInsecureSsl: z.boolean().optional(),
    allowRedirects: z.boolean().optional(),
    format: z.enum(["raw", "json", "markdown"]).optional(),
    proxies: z.boolean().optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(({ format, schema }) => schema === undefined || format === "json", {
    message: 'schema is only valid when format is "json"',
    path: ["schema"],
  })
  .refine(({ format, schema }) => format !== "json" || schema !== undefined, {
    message: 'schema is required when format is "json"',
    path: ["schema"],
  })
  .meta({ id: "BrowserbaseFetchOptions" });

export const BrowserbaseSearchResultSchema = z
  .object({
    query: z.string(),
    requestId: z.string(),
    results: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        url: z.string(),
        author: z.string().nullish(),
        favicon: z.string().nullish(),
        image: z.string().nullish(),
        publishedDate: z.string().nullish(),
      }),
    ),
  })
  .meta({ id: "BrowserbaseSearchResult" });

export const BrowserbaseFetchResultSchema = z
  .object({
    id: z.string(),
    content: z.union([z.string(), z.record(z.string(), z.unknown())]),
    contentType: z.string(),
    encoding: z.string(),
    headers: z.record(z.string(), z.string()),
    statusCode: z.number().int(),
  })
  .meta({ id: "BrowserbaseFetchResult" });

export const BrowserbaseSessionCreateResultSchema = z
  .object({
    id: z.string(),
    connectUrl: z.string(),
    signingKey: z.string().optional(),
  })
  .meta({ id: "BrowserbaseSessionCreateResult" });

export const BrowserbaseSessionRetrieveResultSchema = z
  .object({
    id: z.string(),
    connectUrl: z.string().optional(),
    signingKey: z.string().optional(),
    region: BrowserbaseRegionSchema.optional(),
  })
  .meta({ id: "BrowserbaseSessionRetrieveResult" });

export const BrowserbaseSessionConnectionSchema = z
  .strictObject({
    sessionId: z.string().trim().min(1),
    cdpUrl: z.string().trim().min(1),
    signingKey: z.string().min(1).optional(),
    region: BrowserbaseRegionSchema.optional(),
  })
  .meta({ id: "BrowserbaseSessionConnection" });

/** An LLM callback implemented locally by the SDK consumer. It never crosses the wire. */
export const ClientLLMSchema = z
  .strictObject({
    generate: z.function({
      input: [LLMGenerateParamsSchema],
      output: z.promise(LLMGenerateResultSchema),
    }),
  })
  .meta({ id: "ClientLLM" });

export const ClientDecisionModelSchema = z
  .strictObject({
    supports: ClientDecisionModelReferenceSchema.shape.supports.default(["choice", "boolean"]),
    limits: ClientDecisionModelReferenceSchema.shape.limits,
    decide: z.custom<DecisionCallback>(
      (value) => typeof value === "function",
      "decide must be a function",
    ),
  })
  .meta({ id: "ClientDecisionModel" });

/**
 * Calls `decide` on the caller's own object. A class instance keeps its `this` & may hold other
 * fields, such as a provider client; an object literal is still checked for unknown options.
 */
function callDecideOnOwner(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const model = value as Record<string, unknown>;
  const decide = model.decide;
  const bound =
    typeof decide === "function"
      ? (...args: unknown[]) => Reflect.apply(decide, value, args)
      : decide;
  // A plain object's prototype has no parent of its own, whichever realm created it.
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === null || Object.getPrototypeOf(prototype) === null)
    return { ...model, decide: bound };
  return Object.fromEntries(
    Object.entries({ supports: model.supports, limits: model.limits, decide: bound }).filter(
      ([, field]) => field !== undefined,
    ),
  );
}

const BoundClientDecisionModelSchema = z.preprocess(
  callDecideOnOwner,
  ClientDecisionModelSchema,
) as unknown as z.ZodType<
  z.output<typeof ClientDecisionModelSchema>,
  z.input<typeof ClientDecisionModelSchema>
>;

export const StagehandClientLogLevelSchema = z
  .union([StagehandLogLevelSchema, z.literal("off")])
  .meta({ id: "StagehandClientLogLevel" });

export const StagehandClientLogFormatSchema = z
  .enum(["pretty", "json"])
  .meta({ id: "StagehandClientLogFormat" });

export const StagehandClientOnLogSchema = z
  .custom<(log: StagehandLog) => void | Promise<void>>(
    (value) => typeof value === "function",
    "onLog must be a function",
  )
  .meta({ id: "StagehandClientOnLog" });

export const StagehandClientLoggingConfigSchema = z
  .strictObject({
    level: StagehandClientLogLevelSchema.default("info"),
    format: StagehandClientLogFormatSchema.default("pretty"),
    onLog: StagehandClientOnLogSchema.optional(),
  })
  .meta({ id: "StagehandClientLoggingConfig" });

export const StagehandClientCreateConfigSchema = z
  .strictObject(StagehandInitParamsSchema.shape)
  .omit({
    browserbase: true,
    protocolVersion: true,
    clientInfo: true,
    browserCdpUrl: true,
    logLevel: true,
    browser: true,
  })
  .extend({
    apiKey: z.string().min(1).optional().meta({
      description:
        "Browserbase API key. A Browserbase browser uses the key supplied to its launch/connect factory; this option does not override that key.",
    }),
    apiUrl: z
      .url({ protocol: /^https?$/ })
      .refine(
        (value) => !value.includes("?") && !value.includes("#"),
        "Stagehand apiUrl must not include a query string or fragment",
      )
      .refine((value) => !new URL(value).pathname.replace(/\/+$/, "").endsWith("/v1"), {
        message: "Stagehand apiUrl must be a service origin without /v1",
      })
      .optional()
      .meta({
        description:
          "Stagehand API base URL override for managed services such as Model Gateway and server-side caching",
      }),
    model: z.union([ModelConfigSchema, ClientLLMSchema]).optional(),
    // The callback form is tried first, so an object with `decide` is never read as a model config.
    decisionModel: z.union([BoundClientDecisionModelSchema, DecisionModelConfigSchema]).optional(),
    logging: StagehandClientLoggingConfigSchema.default({
      level: "info",
      format: "pretty",
    }),
  })
  .strict()
  .meta({ id: "StagehandClientCreateConfig" });

export const StagehandBrowserSchema = z
  .custom<StagehandBrowser>(
    isStagehandBrowser,
    "browser must be created by localBrowser or browserbase",
  )
  .meta({ id: "StagehandBrowser" });

export const StagehandCreateOptionsSchema = StagehandClientCreateConfigSchema.extend({
  browser: StagehandBrowserSchema,
}).meta({ id: "StagehandCreateOptions" });

export type ClientDecisionModel = z.input<typeof ClientDecisionModelSchema>;
export type ClientLLM = z.infer<typeof ClientLLMSchema>;
export type StagehandClientLoggingConfig = z.input<typeof StagehandClientLoggingConfigSchema>;
export type ResolvedStagehandClientLoggingConfig = z.output<
  typeof StagehandClientLoggingConfigSchema
>;
export type LocalBrowserLaunchOptions = z.infer<typeof LocalBrowserLaunchOptionsSchema>;
export interface LocalBrowserConnectOptions extends z.infer<
  typeof LocalBrowserConnectOptionsSchema
> {
  /** @deprecated Ignored. Omit this option; Stagehand discovers the installed extension automatically. */
  extensionId?: string | undefined;
}
export type BrowserbaseLaunchOptions = z.input<typeof BrowserbaseLaunchOptionsSchema>;
export interface BrowserbaseConnectOptions extends z.input<typeof BrowserbaseConnectOptionsSchema> {
  /** @deprecated Ignored. Omit this option; Stagehand discovers the installed extension automatically. */
  extensionId?: string | undefined;
}
export type BrowserbaseSearchOptions = z.input<typeof BrowserbaseSearchOptionsSchema>;
export type BrowserbaseFetchOptions = z.input<typeof BrowserbaseFetchOptionsSchema>;
export type BrowserbaseSearchResult = z.infer<typeof BrowserbaseSearchResultSchema>;
export type BrowserbaseFetchResult = z.infer<typeof BrowserbaseFetchResultSchema>;
export type BrowserbaseSessionCreateResult = z.infer<typeof BrowserbaseSessionCreateResultSchema>;
export type BrowserbaseSessionRetrieveResult = z.infer<
  typeof BrowserbaseSessionRetrieveResultSchema
>;
export type BrowserbaseSessionConnection = z.infer<typeof BrowserbaseSessionConnectionSchema>;
export type StagehandClientCreateConfig = z.input<typeof StagehandClientCreateConfigSchema>;
export type ResolvedStagehandClientCreateConfig = z.output<
  typeof StagehandClientCreateConfigSchema
>;
export type StagehandCreateOptions = z.input<typeof StagehandCreateOptionsSchema>;
export type ResolvedStagehandCreateOptions = z.output<typeof StagehandCreateOptionsSchema>;
