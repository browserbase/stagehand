import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import {
  DEFAULT_V2_API_BASE_URL,
  V2ApiClient,
  type V2ApiClientConfig,
  type V2ApiPageRoute,
  type V2ApiResponse,
  v2ApiErrorCode,
  v2ApiErrorPageIds,
} from "./v2ApiClient.js";

// Never a real CDP target id, so v2-api answers 404 page_not_found with every open page's id.
const LIST_PAGES_PROBE_ID = "stagehand-evals-list-pages";
const OMITTED_RESPONSE_FIELDS = new Set(["target_screenshot", "model_calls"]);
const SCREENSHOT_MAX_WIDTH = 1280;
const SCREENSHOT_JPEG_QUALITY = 70;

export type V2ApiMcpToolName =
  | "get_page"
  | "goto"
  | "click"
  | "fill"
  | "select"
  | "wait"
  | "list_pages"
  | "switch_page"
  | "screenshot";

export interface V2ApiMcpToolResult {
  [key: string]: unknown;
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

export interface V2ApiMcpToolsConfig {
  client: V2ApiClient;
  initialPageId?: string;
  activePageFile?: string;
}

export interface V2ApiMcpServerConfig extends V2ApiClientConfig {
  initialPageId?: string;
  activePageFile?: string;
}

interface ListedPage {
  page_id: string;
  url?: string;
  title?: string;
  active: boolean;
}

function readPageInfo(body: Record<string, unknown>): { url?: string; title?: string } {
  const page = body.page;
  if (!page || typeof page !== "object") return {};
  const { url, title } = page as { url?: unknown; title?: unknown };
  return {
    ...(typeof url === "string" && { url }),
    ...(typeof title === "string" && { title }),
  };
}

function shapeBody(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(([key]) => !OMITTED_RESPONSE_FIELDS.has(key)),
  );
}

function readVisualViewport(
  metrics: unknown,
): { x: number; y: number; width: number; height: number } | undefined {
  if (!metrics || typeof metrics !== "object") return undefined;
  const viewport = (metrics as { cssVisualViewport?: Record<string, unknown> }).cssVisualViewport;
  if (!viewport) return undefined;
  const { pageX, pageY, clientWidth, clientHeight } = viewport;
  if (
    typeof pageX !== "number" ||
    typeof pageY !== "number" ||
    typeof clientWidth !== "number" ||
    typeof clientHeight !== "number" ||
    clientWidth <= 0 ||
    clientHeight <= 0
  ) {
    return undefined;
  }
  return { x: pageX, y: pageY, width: clientWidth, height: clientHeight };
}

function textResult(value: unknown, isError = false): V2ApiMcpToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isError && { isError: true }),
  };
}

/** The v2-api tools bound to one session, tracking which tab (CDP target id) they act on. */
export class V2ApiMcpTools {
  private activePageId: string | undefined;
  private knownPageIds: Set<string> | undefined;

  constructor(private readonly config: V2ApiMcpToolsConfig) {
    this.activePageId = config.initialPageId || undefined;
  }

  get activePage(): string | undefined {
    return this.activePageId;
  }

  async call(name: V2ApiMcpToolName, args: Record<string, unknown>): Promise<V2ApiMcpToolResult> {
    try {
      switch (name) {
        case "get_page":
          return await this.getPage();
        case "goto":
        case "fill":
          return await this.act(name, { instruction: args.instruction });
        case "click":
          return await this.click(args.instruction);
        case "select":
        case "wait":
          return await this.act(name, {
            instruction: args.instruction,
            timeout_ms: args.timeout_ms,
          });
        case "list_pages":
          return await this.listPages();
        case "switch_page":
          return await this.switchPage(typeof args.page_id === "string" ? args.page_id : "");
        case "screenshot":
          return await this.screenshot();
        default: {
          const exhaustive: never = name;
          return textResult(`Unknown tool "${String(exhaustive)}"`, true);
        }
      }
    } catch (error) {
      return textResult(
        { error: { message: error instanceof Error ? error.message : String(error) } },
        true,
      );
    }
  }

  private async getPage(): Promise<V2ApiMcpToolResult> {
    const response = await this.callActive("get_page", {});
    if (response.ok && typeof response.body.page_id === "string") {
      this.setActivePage(response.body.page_id);
    }
    return this.format(response);
  }

  private async act(
    route: Exclude<V2ApiPageRoute, "get_page">,
    params: Record<string, unknown>,
  ): Promise<V2ApiMcpToolResult> {
    return this.format(await this.callActive(route, params));
  }

  private async click(instruction: unknown): Promise<V2ApiMcpToolResult> {
    this.knownPageIds ??= new Set(
      (await this.listPageIds().catch((): undefined => undefined)) ?? [],
    );
    const response = await this.callActive("click", { instruction });
    const pageIds = await this.listPageIds().catch((): undefined => undefined);
    if (!pageIds) return this.format(response);
    const opened = pageIds.filter((id) => !this.knownPageIds!.has(id));
    this.knownPageIds = new Set(pageIds);
    return this.format(
      response,
      opened.length
        ? {
            new_page_ids: opened,
            note: "The click opened a new tab. Actions still target the active tab; call switch_page to act on the new one.",
          }
        : undefined,
    );
  }

  /** A JPEG of the active tab's viewport, scaled down to at most SCREENSHOT_MAX_WIDTH CSS px. */
  private async screenshot(): Promise<V2ApiMcpToolResult> {
    const metrics = await this.callActive("cdp", { method: "Page.getLayoutMetrics" });
    if (!metrics.ok) return this.format(metrics);
    const viewport = readVisualViewport(metrics.body.response);
    const response = await this.callActive("cdp", {
      method: "Page.captureScreenshot",
      params: {
        format: "jpeg",
        quality: SCREENSHOT_JPEG_QUALITY,
        ...(viewport && {
          clip: { ...viewport, scale: Math.min(1, SCREENSHOT_MAX_WIDTH / viewport.width) },
        }),
      },
    });
    if (!response.ok) return this.format(response);
    const data = (response.body.response as { data?: unknown } | undefined)?.data;
    if (typeof data !== "string" || !data) {
      return textResult(
        { status: response.status, error: { message: "No screenshot data" } },
        true,
      );
    }
    return {
      content: [
        { type: "image", data, mimeType: "image/jpeg" },
        { type: "text", text: JSON.stringify({ page_id: this.activePageId ?? null }) },
      ],
    };
  }

  private async listPages(): Promise<V2ApiMcpToolResult> {
    const pageIds = await this.listPageIds();
    if (!pageIds) {
      const response = await this.callActive("get_page", {});
      if (!response.ok) return this.format(response);
      return textResult({
        pages: [
          { page_id: response.body.page_id ?? null, ...readPageInfo(response.body), active: true },
        ],
        note: "This v2-api server does not support page_id; only the first tab is reachable.",
      });
    }
    this.knownPageIds = new Set(pageIds);
    const pages: ListedPage[] = [];
    for (const pageId of pageIds) {
      const response = await this.config.client.page("get_page", { page_id: pageId });
      pages.push({
        page_id: pageId,
        ...(response.ok ? readPageInfo(response.body) : {}),
        active: pageId === this.activePageId,
      });
    }
    return textResult({ active_page_id: this.activePageId ?? null, pages });
  }

  private async switchPage(pageId: string): Promise<V2ApiMcpToolResult> {
    if (!pageId) return textResult("switch_page requires page_id.", true);
    const response = await this.config.client.page("get_page", { page_id: pageId });
    if (!response.ok) return this.format(response);
    this.setActivePage(pageId);
    return this.format(response, { active_page_id: pageId });
  }

  /** Ids of the open tabs, or undefined when the server predates page_id. */
  private async listPageIds(): Promise<string[] | undefined> {
    const response = await this.config.client.page("get_page", { page_id: LIST_PAGES_PROBE_ID });
    if (v2ApiErrorCode(response) !== "page_not_found") return undefined;
    return v2ApiErrorPageIds(response);
  }

  private async callActive(
    route: V2ApiPageRoute,
    params: Record<string, unknown>,
  ): Promise<V2ApiResponse> {
    const activePageId = this.activePageId;
    const response = await this.config.client.page(route, {
      ...params,
      ...(activePageId && { page_id: activePageId }),
    });
    if (activePageId && v2ApiErrorCode(response) === "page_not_found") {
      this.setActivePage(undefined);
      return {
        ...response,
        body: {
          ...response.body,
          note: `The active tab ${activePageId} was closed. Actions now target the browser's first tab; call list_pages and switch_page to choose another.`,
        },
      };
    }
    return response;
  }

  private setActivePage(pageId: string | undefined): void {
    if (pageId === this.activePageId) return;
    this.activePageId = pageId;
    if (!this.config.activePageFile) return;
    try {
      writeFileSync(this.config.activePageFile, JSON.stringify({ page_id: pageId ?? null }));
    } catch {}
  }

  private format(response: V2ApiResponse, extra?: Record<string, unknown>): V2ApiMcpToolResult {
    return textResult(
      { status: response.status, ...shapeBody(response.body), ...extra },
      !response.ok,
    );
  }
}

const instruction = z.string().min(1);
const timeoutMs = z
  .number()
  .int()
  .positive()
  .max(120_000)
  .optional()
  .describe("Timeout in milliseconds (max 120000).");

export function createV2ApiMcpServer(tools: V2ApiMcpTools): McpServer {
  const server = new McpServer({ name: "v2_api", version: "1.0.0" });
  const register = (
    name: V2ApiMcpToolName,
    description: string,
    inputSchema: z.ZodRawShape,
    readOnlyHint: boolean,
  ) => {
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint } },
      (args: Record<string, unknown>) => tools.call(name, args),
    );
  };

  register(
    "get_page",
    "URL, title, page_id and the interactive elements (clickable, fillable, selectable) of the active tab.",
    {},
    true,
  );
  register(
    "goto",
    'Navigate the active tab to a URL or a described page, e.g. "https://example.com" or "the checkout page".',
    { instruction },
    false,
  );
  register(
    "click",
    'Click the element described in natural language, e.g. "the Add to cart button for the blue mug". Returns 409 with candidates when ambiguous and 422 when nothing matches.',
    { instruction },
    false,
  );
  register(
    "fill",
    'Type into a field described in natural language, e.g. "fill the search box with blue mugs".',
    { instruction },
    false,
  );
  register(
    "select",
    'Choose an option once the options have loaded, e.g. "select the lowest shipping option". Works on selects, radio groups and listboxes.',
    { instruction, timeout_ms: timeoutMs },
    false,
  );
  register(
    "wait",
    'Wait until a page condition holds, e.g. "until the search results have loaded". Returns 408 on timeout.',
    { instruction, timeout_ms: timeoutMs },
    true,
  );
  register(
    "list_pages",
    "List the open tabs with their page_id, URL and title, and which one is active.",
    {},
    true,
  );
  register(
    "switch_page",
    "Make the tab with this page_id the active tab for every following tool call.",
    { page_id: z.string().min(1).describe("A page_id from list_pages.") },
    false,
  );
  register("screenshot", "A JPEG screenshot of the active tab's viewport.", {}, true);
  return server;
}

function positiveInt(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function readV2ApiMcpServerConfig(env: NodeJS.ProcessEnv): V2ApiMcpServerConfig {
  const browserbaseSessionId = env.V2_API_BROWSERBASE_SESSION_ID;
  if (!browserbaseSessionId) {
    throw new Error("V2_API_BROWSERBASE_SESSION_ID is required");
  }
  return {
    baseUrl: env.V2_API_BASE_URL || DEFAULT_V2_API_BASE_URL,
    browserbaseSessionId,
    ...(env.V2_API_KEY && { apiKey: env.V2_API_KEY }),
    ...(env.BROWSERBASE_API_KEY && { browserbaseApiKey: env.BROWSERBASE_API_KEY }),
    ...(positiveInt(env.V2_API_REQUEST_TIMEOUT_MS) && {
      requestTimeoutMs: positiveInt(env.V2_API_REQUEST_TIMEOUT_MS),
    }),
    ...(env.V2_API_PAGE_ID && { initialPageId: env.V2_API_PAGE_ID }),
    ...(env.V2_API_ACTIVE_PAGE_FILE && { activePageFile: env.V2_API_ACTIVE_PAGE_FILE }),
  };
}

async function main(): Promise<void> {
  const { initialPageId, activePageFile, ...clientConfig } = readV2ApiMcpServerConfig(process.env);
  const tools = new V2ApiMcpTools({
    client: new V2ApiClient(clientConfig),
    initialPageId,
    activePageFile,
  });
  await createV2ApiMcpServer(tools).connect(new StdioServerTransport());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error);
    process.stderr.write(`v2_api MCP server failed: ${message}\n`);
    process.exit(1);
  });
}
