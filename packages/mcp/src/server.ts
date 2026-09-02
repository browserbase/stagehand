import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  CodeModeRunInputSchema,
  FACADE_AGENT_INSTRUCTIONS,
  RUN_TOOL_DESCRIPTION,
  SCREENSHOT_TOOL_DESCRIPTION,
  SNAPSHOT_TOOL_DESCRIPTION,
  ScreenshotInputSchema,
  SnapshotInputSchema,
} from "./facade/contract.js";
import { createStagehandTools, STAGEHAND_MCP_TOOLS, type StagehandToolsOptions } from "./tools.js";

export const STAGEHAND_MCP_SERVER_NAME = "stagehand";
export const STAGEHAND_MCP_SERVER_VERSION = "4.0.0";

export type StagehandMcpServerOptions = StagehandToolsOptions & {
  name?: string;
  version?: string;
};

/**
 * An `McpServer` serving `run`, `snapshot`, and `screenshot` against the
 * caller's browser. Bring your own transport: stdio, Streamable HTTP, or a
 * hosted Fastify route.
 */
export function createStagehandMcpServer(options: StagehandMcpServerOptions): McpServer {
  const server = new McpServer(
    {
      name: options.name ?? STAGEHAND_MCP_SERVER_NAME,
      version: options.version ?? STAGEHAND_MCP_SERVER_VERSION,
    },
    { instructions: FACADE_AGENT_INSTRUCTIONS },
  );
  const tools = createStagehandTools(options);

  // Registering through the high-level API advertises the `tools` capability
  // and its list-changed notification. The handlers are then replaced so the
  // wire schema is the hand-written JSON Schema in STAGEHAND_MCP_TOOLS rather
  // than a zod-to-JSON-schema rendering of it, which drops the `const` op
  // discriminators and per-property guidance that models are prompted against.
  server.registerTool(
    "run",
    { description: RUN_TOOL_DESCRIPTION, inputSchema: CodeModeRunInputSchema },
    async () => ({ content: [] }),
  );
  server.registerTool(
    "snapshot",
    { description: SNAPSHOT_TOOL_DESCRIPTION, inputSchema: SnapshotInputSchema },
    async () => ({ content: [] }),
  );
  server.registerTool(
    "screenshot",
    { description: SCREENSHOT_TOOL_DESCRIPTION, inputSchema: ScreenshotInputSchema },
    async () => ({ content: [] }),
  );

  server.server.removeRequestHandler("tools/list");
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...STAGEHAND_MCP_TOOLS],
  }));
  server.server.removeRequestHandler("tools/call");
  server.server.setRequestHandler(CallToolRequestSchema, (request) =>
    tools.callTool(request.params.name, request.params.arguments ?? {}),
  );

  return server;
}
