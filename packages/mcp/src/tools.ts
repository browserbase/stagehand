import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { BrowserbaseFetchResult, BrowserbaseSearchResult } from "@browserbasehq/stagehand";
import { z } from "zod/v4";

/* -------------------------------------------------------------------------- */
/* Wire contract                                                              */
/* -------------------------------------------------------------------------- */

/**
 * This section intentionally carries the same contract twice:
 *
 * - The JSON-schema literals are the WIRE contract — the exact bytes
 *   advertised to MCP clients via tools/list. They are hand-written because
 *   they cannot be generated from the zod schemas: the `const`-typed `op`
 *   discriminators and the per-property guidance descriptions do not survive
 *   zod-to-JSON-schema conversion, and `.refine()` emits nothing at all.
 *   Their wording is pinned string-exact by tests/tools.test.ts because models
 *   are prompted against these descriptions. One deliberate deviation is
 *   documented on RUN_INPUT_SCHEMA below.
 *
 * - The zod schemas are the RUNTIME validators: they parse tools/call
 *   arguments into typed values and enforce what the wire schema states (e.g.
 *   the code/actions exclusivity via `.refine`).
 *
 * If you change one half, change the other; the contract test exists to catch
 * drift between them.
 */
const actionSchema = (op: string, extra: Record<string, Record<string, unknown>> = {}) => ({
  type: "object",
  properties: {
    op: {
      const: op,
      description: `Action operation. Use "op": "${op}"; never use a "kind" field.`,
    },
    id: {
      type: "string",
      description:
        'Bracketed ID copied from the latest snapshot, as a string. Use "id"; never use "ref".',
    },
    ...extra,
  },
  required: ["op", "id", ...Object.keys(extra).filter((key) => key !== "delay")],
  additionalProperties: false,
});

export const RUN_TOOL_DESCRIPTION =
  'Browse and automate websites in the persistent Stagehand browser. Navigate with JavaScript such as await page.goto("https://example.com"); there is no separate navigate or start tool. Execute either a JavaScript workflow against the Stagehand Playwright facade or a batch of actions using IDs from the latest snapshot. Provide exactly one of code or actions. Each action must use "op" (never "kind") and "id" (never "ref"). Copy the bracketed snapshot ID as a string. Examples: {"actions":[{"op":"click","id":"1-42"}]}, {"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}, {"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}.';

export const SNAPSHOT_TOOL_DESCRIPTION =
  "Capture the active page's Stagehand accessibility tree and hydrate its displayed IDs for subsequent run actions. Every call replaces the active page's ID map.";

export const SCREENSHOT_TOOL_DESCRIPTION =
  'Capture a screenshot of the active page. For size-constrained MCP clients, prefer a viewport JPEG: {"type":"jpeg","quality":40,"fullPage":false}. Set maxBytes to cap the encoded image; the server then retries with a compressed viewport JPEG until the result fits.';

export const SEARCH_TOOL_DESCRIPTION =
  "Search the web and return ranked results with titles and URLs. Use this to find pages worth visiting before driving the browser. This does not open a page or change the browser state.";

export const FETCH_TOOL_DESCRIPTION =
  'Read one URL\'s contents without opening it in the browser. Use format "markdown" to read article or documentation text, and format "json" with a schema to extract structured fields. Use run and snapshot instead when the page needs interaction, JavaScript rendering, or the browser\'s logged-in session.';

export const RUN_INPUT_SCHEMA = {
  type: "object",
  properties: {
    code: { type: "string", minLength: 1 },
    actions: {
      type: "array",
      description:
        'Snapshot actions with the exact fields "op" and "id". Do not use "kind" or "ref".',
      items: {
        oneOf: [
          actionSchema("click"),
          actionSchema("hover"),
          actionSchema("fill", { value: { type: "string" } }),
          actionSchema("type", {
            text: { type: "string" },
            delay: { type: "number", minimum: 0 },
          }),
          actionSchema("press", { key: { type: "string" } }),
          actionSchema("select", {
            values: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" }, minItems: 1 },
              ],
            },
          }),
        ],
      },
      minItems: 1,
    },
  },
  // Deliberate deviation from the reference contract: no top-level
  // `oneOf: [{required:["code"]},{required:["actions"]}]` here. AI-SDK-based
  // MCP clients (Eve, Vercel AI SDK) reject tool input schemas with a
  // top-level oneOf, failing every `run` call client-side before it reaches
  // the server. The code/actions exclusivity is stated in the description
  // and enforced at runtime by CodeModeRunInputSchema's `.refine`.
  additionalProperties: false,
} as const;

/**
 * Floor for the screenshot byte budget. Anything smaller cannot hold a JPEG
 * of a real viewport, so a lower value is a caller mistake rather than a
 * constraint the compression ladder could ever satisfy.
 */
export const MIN_SCREENSHOT_BASE64_BUDGET = 1_024;

export const SNAPSHOT_INPUT_SCHEMA = {
  type: "object",
  properties: { includeIframes: { type: "boolean", default: true } },
  additionalProperties: false,
} as const;

export const SCREENSHOT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    fullPage: { type: "boolean" },
    type: { type: "string", enum: ["png", "jpeg"] },
    quality: { type: "number", minimum: 0, maximum: 100 },
    maxBytes: {
      type: "number",
      minimum: MIN_SCREENSHOT_BASE64_BUDGET,
      description:
        "Maximum size in bytes of the base64-encoded image. Lower this when the client cannot accept large images; the server compresses toward the budget and fails if even a low-quality viewport JPEG exceeds it.",
    },
  },
  additionalProperties: false,
} as const;

export const SEARCH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string", minLength: 1, maxLength: 200 },
    numResults: {
      type: "integer",
      minimum: 1,
      maximum: 25,
      description: "Number of results to return. Defaults to the search backend's own default.",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

export const FETCH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    url: { type: "string", description: "Absolute URL to read." },
    format: {
      type: "string",
      enum: ["raw", "json", "markdown"],
      description:
        'Response shape. "markdown" for readable text, "raw" for the untransformed body, "json" for structured extraction driven by schema.',
    },
    schema: {
      type: "object",
      description:
        'JSON Schema describing the fields to extract. Only valid when format is "json".',
    },
    allowRedirects: { type: "boolean" },
    allowInsecureSsl: { type: "boolean" },
    proxies: { type: "boolean" },
  },
  required: ["url"],
  additionalProperties: false,
} as const;

/** The three tools that drive the persistent browser. */
export const BROWSER_TOOLS = [
  { name: "run", description: RUN_TOOL_DESCRIPTION, inputSchema: RUN_INPUT_SCHEMA },
  { name: "snapshot", description: SNAPSHOT_TOOL_DESCRIPTION, inputSchema: SNAPSHOT_INPUT_SCHEMA },
  {
    name: "screenshot",
    description: SCREENSHOT_TOOL_DESCRIPTION,
    inputSchema: SCREENSHOT_INPUT_SCHEMA,
  },
] as const;

/** Browser-free tools, advertised only when Browserbase services are wired up. */
export const SERVICE_TOOLS = [
  { name: "search", description: SEARCH_TOOL_DESCRIPTION, inputSchema: SEARCH_INPUT_SCHEMA },
  { name: "fetch", description: FETCH_TOOL_DESCRIPTION, inputSchema: FETCH_INPUT_SCHEMA },
] as const;

/**
 * Every tool this package can serve, as plain JSON Schema so a host can answer
 * `tools/list` without depending on this package's zod version.
 */
export const STAGEHAND_MCP_TOOLS: readonly Tool[] = [
  ...BROWSER_TOOLS,
  ...SERVICE_TOOLS,
] as unknown as readonly Tool[];

export const STAGEHAND_MCP_TOOL_NAMES = [
  "run",
  "snapshot",
  "screenshot",
  "search",
  "fetch",
] as const;

export type StagehandMcpToolName = (typeof STAGEHAND_MCP_TOOL_NAMES)[number];

/** The tools advertised for a given wiring, as fresh mutable copies. */
export function stagehandMcpTools(options: { services?: boolean } = {}): Tool[] {
  const advertised = options.services ? [...BROWSER_TOOLS, ...SERVICE_TOOLS] : [...BROWSER_TOOLS];
  return advertised.map((tool) => ({ ...tool })) as unknown as Tool[];
}

const BROWSER_INSTRUCTIONS = `You control one persistent browser through three tools:
- snapshot: inspect the active page and hydrate bracketed element IDs.
- run: provide either snapshot actions or JavaScript using the Playwright-shaped page API.
- screenshot: inspect the rendered page visually.

Use snapshot actions for simple interactions and run code for multi-step workflows. Pass run exactly one of code or actions; every action uses "op" and "id", never "kind" or "ref". Snapshot IDs are valid only for the latest snapshot of the active page; snapshot again after navigation or stale IDs. Do not launch another browser.`;

const SERVICE_INSTRUCTIONS = `Two further tools answer questions without touching the browser:
- search: find candidate URLs for a query.
- fetch: read one URL's contents directly.

Prefer search and fetch for reading, and reach for the browser only when a task needs interaction, JavaScript rendering, or a logged-in session.`;

/**
 * Canonical agent system prompt for this tool surface. Hosts should use this
 * text rather than authoring their own so agent guidance stays identical.
 */
export function stagehandAgentInstructions(options: { services?: boolean } = {}): string {
  return options.services
    ? `${BROWSER_INSTRUCTIONS}\n\n${SERVICE_INSTRUCTIONS}`
    : BROWSER_INSTRUCTIONS;
}

export const NO_HYDRATED_SNAPSHOT_ERROR =
  "No hydrated snapshot exists for the active page; call snapshot first.";
export const NAVIGATED_SNAPSHOT_ERROR =
  "The active page navigated after its snapshot; call snapshot again.";
export const STALE_SNAPSHOT_ID_ERROR =
  'Snapshot ID "${id}" is stale or not actionable; call snapshot again.';

export function staleSnapshotIdError(id: string): string {
  return STALE_SNAPSHOT_ID_ERROR.replace("${id}", id);
}

export const SERVICES_UNAVAILABLE_ERROR =
  "This server has no Browserbase credentials, so search and fetch are unavailable. Use run to browse instead.";

/* -------------------------------------------------------------------------- */
/* Runtime validators                                                         */
/* -------------------------------------------------------------------------- */

export const RefActionSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("click"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("hover"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("fill"), id: z.string().min(1), value: z.string() }),
  z.strictObject({
    op: z.literal("type"),
    id: z.string().min(1),
    text: z.string(),
    delay: z.number().nonnegative().optional(),
  }),
  z.strictObject({ op: z.literal("press"), id: z.string().min(1), key: z.string().min(1) }),
  z.strictObject({
    op: z.literal("select"),
    id: z.string().min(1),
    values: z.union([z.string(), z.array(z.string()).min(1)]),
  }),
]);

export const CodeModeRunInputSchema = z
  .strictObject({
    code: z.string().min(1).optional(),
    actions: z.array(RefActionSchema).min(1).optional(),
  })
  .refine((input) => (input.code === undefined) !== (input.actions === undefined), {
    message: "run requires exactly one of code or actions",
  });

export const SnapshotInputSchema = z.strictObject({
  includeIframes: z.boolean().optional(),
});

export const ScreenshotInputSchema = z.strictObject({
  fullPage: z.boolean().optional(),
  type: z.enum(["png", "jpeg"]).optional(),
  quality: z.number().min(0).max(100).optional(),
  maxBytes: z.number().int().min(MIN_SCREENSHOT_BASE64_BUDGET).optional(),
});

// Mirrors BrowserbaseSearchOptionsSchema and BrowserbaseFetchOptionsSchema from
// the SDK without their apiKey and baseUrl fields: credentials belong to the
// server, never to a tool call. The SDK re-validates on the way through.
export const SearchInputSchema = z.strictObject({
  query: z.string().min(1).max(200),
  numResults: z.number().int().min(1).max(25).optional(),
});

export const FetchInputSchema = z
  .strictObject({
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
  });

export type RefAction = z.infer<typeof RefActionSchema>;
export type CodeModeRunInput = z.infer<typeof CodeModeRunInputSchema>;
export type SearchInput = z.infer<typeof SearchInputSchema>;
export type FetchInput = z.infer<typeof FetchInputSchema>;

/* -------------------------------------------------------------------------- */
/* Screenshot byte budget                                                     */
/* -------------------------------------------------------------------------- */

export type ScreenshotOptions = {
  fullPage?: boolean;
  type?: "png" | "jpeg";
  quality?: number;
};

export type StagehandScreenshot = {
  data: string;
  mimeType: "image/png" | "image/jpeg";
};

export type TransportSafeScreenshot = {
  image: StagehandScreenshot;
  options: ScreenshotOptions;
  adjusted: boolean;
};

type CaptureScreenshot = (options: ScreenshotOptions) => Promise<StagehandScreenshot>;

/**
 * Walks a compression ladder until the base64 payload fits the budget, so a
 * client with a hard response ceiling gets a usable image rather than a
 * transport error.
 */
export async function captureScreenshotWithinBase64Budget(
  capture: CaptureScreenshot,
  requested: ScreenshotOptions,
  maxBase64Bytes: number,
): Promise<TransportSafeScreenshot> {
  const attempts = screenshotAttempts(requested);
  for (const [index, options] of attempts.entries()) {
    const image = await capture(options);
    if (Buffer.byteLength(image.data, "utf8") <= maxBase64Bytes) {
      return { image, options, adjusted: index > 0 || !sameOptions(options, requested) };
    }
  }

  throw new Error(
    `Screenshot exceeds the ${maxBase64Bytes}-byte MCP transport budget after compressed viewport retries.`,
  );
}

function screenshotAttempts(requested: ScreenshotOptions): ScreenshotOptions[] {
  const initial: ScreenshotOptions = {
    fullPage: requested.fullPage ?? false,
    type: requested.type ?? "jpeg",
    ...(requested.type === "png" ? {} : { quality: requested.quality ?? 40 }),
  };
  const maxFallbackQuality = requested.type === "png" ? 40 : (requested.quality ?? 40);
  const attempts = [
    initial,
    { fullPage: false, type: "jpeg" as const, quality: Math.min(maxFallbackQuality, 40) },
    { fullPage: false, type: "jpeg" as const, quality: Math.min(maxFallbackQuality, 25) },
    { fullPage: false, type: "jpeg" as const, quality: Math.min(maxFallbackQuality, 10) },
  ];
  return attempts.filter(
    (candidate, index) => attempts.findIndex((other) => sameOptions(candidate, other)) === index,
  );
}

function sameOptions(left: ScreenshotOptions, right: ScreenshotOptions): boolean {
  return (
    left.fullPage === right.fullPage && left.type === right.type && left.quality === right.quality
  );
}

/* -------------------------------------------------------------------------- */
/* Credential redaction                                                       */
/* -------------------------------------------------------------------------- */

/** Strips credentials that browser and API errors routinely echo back. */
export function sanitizeErrorMessage(message: string): string {
  let sanitized = message;
  // Credential-bearing URL query parameters.
  sanitized = sanitized.replace(
    /([?&](?:signingKey|apiKey|api_key|token|key)=)[^&\s"']+/gi,
    "$1[redacted]",
  );
  // OpenAI-style secret keys.
  sanitized = sanitized.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1[redacted]");
  // Browserbase live and test keys.
  sanitized = sanitized.replace(
    /\b(bb_(?:live|test)_[A-Za-z0-9]{4})[A-Za-z0-9_-]+/g,
    "$1[redacted]",
  );
  // Google API keys.
  sanitized = sanitized.replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "AIza[redacted]");
  // Bearer authorization values.
  return sanitized.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
}

/* -------------------------------------------------------------------------- */
/* Tool surface                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The browser-side operations the `run`, `snapshot`, and `screenshot` tools
 * need. `StagehandFacadeTools` satisfies this structurally; a host is free to
 * supply its own implementation.
 */
export type StagehandBrowserTools = {
  run(code: string): Promise<unknown>;
  runActions(actions: RefAction[]): Promise<{ completed: number; url: string }>;
  snapshot(options?: { includeIframes?: boolean }): Promise<string>;
  screenshot(options?: ScreenshotOptions): Promise<StagehandScreenshot>;
};

/**
 * Resolves the browser bound to the caller. Hosts that multiplex users over one
 * process return a different value per caller; a single-tenant server returns
 * the same one every time. Called on each tool invocation, so the
 * implementation is responsible for caching.
 */
export type StagehandToolProvider = () => StagehandBrowserTools | Promise<StagehandBrowserTools>;

/** Resolves the Browserbase-backed `search` and `fetch` operations. */
export type StagehandServicesProvider = () =>
  | StagehandServiceOperations
  | Promise<StagehandServiceOperations>;

export type StagehandServiceOperations = {
  search(params: SearchInput): Promise<BrowserbaseSearchResult>;
  fetch(params: FetchInput): Promise<BrowserbaseFetchResult>;
};

export type StagehandToolsOptions = {
  provider: StagehandToolProvider;
  /**
   * Enables the `search` and `fetch` tools. Omit it and they are neither
   * advertised nor callable, so a model is never offered a tool this server
   * has no credentials for.
   */
  services?: StagehandServicesProvider;
  /**
   * Server-side ceiling on the base64 image payload. A caller's `maxBytes` can
   * only tighten this, never raise it, so a host stays inside its own response
   * limits no matter what the model asks for.
   */
  maxScreenshotBase64Bytes?: number;
};

export type StagehandTools = {
  listTools(): Tool[];
  callTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
};

/**
 * Builds the transport-agnostic tool handlers. Wire these into any MCP server —
 * stdio, Streamable HTTP, or a hosted Fastify route — without restating the
 * contract.
 */
export function createStagehandTools(options: StagehandToolsOptions): StagehandTools {
  return {
    listTools: () => stagehandMcpTools({ services: options.services !== undefined }),
    callTool: async (name, args = {}) => {
      try {
        return await dispatch(name, args, options);
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}

async function dispatch(
  name: string,
  args: Record<string, unknown>,
  options: StagehandToolsOptions,
): Promise<CallToolResult> {
  switch (name) {
    case "run": {
      // Parse before resolving the provider so malformed input never pays the
      // cost of launching a browser.
      const input = CodeModeRunInputSchema.parse(args);
      const tools = await options.provider();
      const result =
        input.code === undefined
          ? await tools.runActions(input.actions!)
          : await tools.run(input.code);
      return textResult(stringifyResult(result));
    }
    case "snapshot": {
      const input = SnapshotInputSchema.parse(args);
      const tools = await options.provider();
      return textResult(await tools.snapshot(input));
    }
    case "screenshot": {
      const { maxBytes, ...requested } = ScreenshotInputSchema.parse(args);
      const tools = await options.provider();
      const budget = tightestBudget(maxBytes, options.maxScreenshotBase64Bytes);
      const screenshot =
        budget === undefined
          ? { image: await tools.screenshot(requested), adjusted: false }
          : await captureScreenshotWithinBase64Budget(
              (attempt) => tools.screenshot(attempt),
              requested,
              budget,
            );
      return {
        content: [
          {
            type: "text" as const,
            text: screenshot.adjusted
              ? "Screenshot captured with transport-safe compression."
              : "Screenshot captured.",
          },
          {
            type: "image" as const,
            data: screenshot.image.data,
            mimeType: screenshot.image.mimeType,
          },
        ],
      };
    }
    case "search": {
      const input = SearchInputSchema.parse(args);
      const services = await requireServices(options);
      return textResult(stringifyResult(await services.search(input)));
    }
    case "fetch": {
      const input = FetchInputSchema.parse(args);
      const services = await requireServices(options);
      return textResult(stringifyResult(await services.fetch(input)));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function requireServices(
  options: StagehandToolsOptions,
): Promise<StagehandServiceOperations> {
  if (!options.services) throw new Error(SERVICES_UNAVAILABLE_ERROR);
  return await options.services();
}

function tightestBudget(...budgets: Array<number | undefined>): number | undefined {
  const present = budgets.filter((budget): budget is number => budget !== undefined);
  return present.length === 0 ? undefined : Math.min(...present);
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(error: unknown): CallToolResult {
  return {
    content: [{ type: "text" as const, text: sanitizeErrorMessage(describe(error)) }],
    isError: true,
  };
}

type ValidationIssue = { path: PropertyKey[]; message: string };

/**
 * A zod failure stringifies to its whole issue array as JSON, which buries the
 * one sentence the model needs to correct its call. Flatten it to
 * `path: message` pairs instead. Structural detection rather than `instanceof`
 * keeps this working when the host resolves a different zod build.
 */
function describe(error: unknown): string {
  const issues = (error as { issues?: unknown } | null)?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return (issues as ValidationIssue[])
      .map((issue) => {
        const path = issue.path.map(String).join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

function stringifyResult(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/* -------------------------------------------------------------------------- */
/* MCP server                                                                 */
/* -------------------------------------------------------------------------- */

export const STAGEHAND_MCP_SERVER_NAME = "stagehand";
export const STAGEHAND_MCP_SERVER_VERSION = "4.0.0";

export type StagehandMcpServerOptions = StagehandToolsOptions & {
  name?: string;
  version?: string;
};

/**
 * An `McpServer` serving this tool surface against the caller's browser. Bring
 * your own transport: stdio, Streamable HTTP, or a hosted Fastify route.
 */
export function createStagehandMcpServer(options: StagehandMcpServerOptions): McpServer {
  const services = options.services !== undefined;
  const server = new McpServer(
    {
      name: options.name ?? STAGEHAND_MCP_SERVER_NAME,
      version: options.version ?? STAGEHAND_MCP_SERVER_VERSION,
    },
    { instructions: stagehandAgentInstructions({ services }) },
  );
  const tools = createStagehandTools(options);

  // Registering through the high-level API advertises the `tools` capability
  // and its list-changed notification. The handlers are then replaced so the
  // wire schema is the hand-written JSON Schema in stagehandMcpTools() rather
  // than a zod-to-JSON-schema rendering of it, which drops the `const` op
  // discriminators and per-property guidance that models are prompted against.
  const stub = async (): Promise<CallToolResult> => ({ content: [] });
  server.registerTool(
    "run",
    { description: RUN_TOOL_DESCRIPTION, inputSchema: CodeModeRunInputSchema },
    stub,
  );
  server.registerTool(
    "snapshot",
    { description: SNAPSHOT_TOOL_DESCRIPTION, inputSchema: SnapshotInputSchema },
    stub,
  );
  server.registerTool(
    "screenshot",
    { description: SCREENSHOT_TOOL_DESCRIPTION, inputSchema: ScreenshotInputSchema },
    stub,
  );
  if (services) {
    server.registerTool(
      "search",
      { description: SEARCH_TOOL_DESCRIPTION, inputSchema: SearchInputSchema },
      stub,
    );
    server.registerTool(
      "fetch",
      { description: FETCH_TOOL_DESCRIPTION, inputSchema: FetchInputSchema },
      stub,
    );
  }

  server.server.removeRequestHandler("tools/list");
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.listTools() }));
  server.server.removeRequestHandler("tools/call");
  server.server.setRequestHandler(CallToolRequestSchema, (request) =>
    tools.callTool(request.params.name, request.params.arguments ?? {}),
  );

  return server;
}
