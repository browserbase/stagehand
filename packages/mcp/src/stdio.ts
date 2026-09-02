import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { StagehandMcpConfig } from "./config.js";
import { closeAll } from "./lifecycle.js";
import { sanitizeErrorMessage } from "./redact.js";
import { createStagehandMcpServer } from "./server.js";
import { StagehandBrowserSession } from "./session.js";

export const STDIO_READY_MESSAGE = "Stagehand MCP server listening on stdio";

/**
 * Serves one browser over stdio for a local MCP client. The browser is launched
 * on the first tool call, so a client that only lists tools never starts Chrome.
 */
export async function runStagehandMcpStdio(config: StagehandMcpConfig): Promise<void> {
  const session = new StagehandBrowserSession(config.browserConfig);
  const server = createStagehandMcpServer({
    provider: session.provider,
    ...(config.maxScreenshotBase64Bytes === undefined
      ? {}
      : { maxScreenshotBase64Bytes: config.maxScreenshotBase64Bytes }),
  });

  let closing = false;
  const shutdown = (code: number): void => {
    if (closing) return;
    closing = true;
    void closeAll([session, server]).then((clean) => {
      if (!clean) process.stderr.write("Failed to close the Stagehand MCP server cleanly.\n");
      process.exit(code === 0 && !clean ? 1 : code);
    });
  };

  process.once("SIGINT", () => shutdown(130));
  process.once("SIGTERM", () => shutdown(143));
  process.stdin.once("end", () => shutdown(0));
  process.stdin.once("close", () => shutdown(0));

  try {
    await server.connect(new StdioServerTransport());
    process.stderr.write(`${STDIO_READY_MESSAGE}\n`);
  } catch (error) {
    process.stderr.write(
      `${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}\n`,
    );
    shutdown(1);
  }
}
