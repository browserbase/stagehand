import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CodeModeRunInputSchema,
  FACADE_TOOLS,
  ScreenshotInputSchema,
  SnapshotInputSchema,
} from "./facade/contract.js";
import { captureScreenshotWithinBase64Budget } from "./facade/screenshot-transport.js";
import type { StagehandFacadeTools } from "./facade/tools.js";
import { sanitizeErrorMessage } from "./redact.js";

export const STAGEHAND_MCP_TOOL_NAMES = ["run", "snapshot", "screenshot"] as const;

export type StagehandMcpToolName = (typeof STAGEHAND_MCP_TOOL_NAMES)[number];

/**
 * The wire contract advertised to MCP clients. Exported as plain JSON Schema so
 * a host can serve `tools/list` without depending on this package's zod
 * version.
 */
export const STAGEHAND_MCP_TOOLS: readonly Tool[] = FACADE_TOOLS as unknown as readonly Tool[];

/**
 * Resolves the facade bound to the caller's browser. Hosts that multiplex users
 * over one process return a different facade per caller; a single-tenant server
 * returns the same one every time. Called on each tool invocation, so the
 * implementation is responsible for caching.
 */
export type StagehandToolProvider = () => StagehandFacadeTools | Promise<StagehandFacadeTools>;

export type StagehandToolsOptions = {
  provider: StagehandToolProvider;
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
 * Builds the transport-agnostic `run` / `snapshot` / `screenshot` handlers.
 * Wire these into any MCP server — stdio, Streamable HTTP, or a hosted Fastify
 * route — without restating the contract.
 */
export function createStagehandTools(options: StagehandToolsOptions): StagehandTools {
  return {
    listTools: () => STAGEHAND_MCP_TOOLS.map((tool) => ({ ...tool })),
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
      // Parse before resolving the facade so malformed input never pays the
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
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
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
