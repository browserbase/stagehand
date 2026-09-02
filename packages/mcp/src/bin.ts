#!/usr/bin/env node

import { stagehandMcpConfigFromEnv } from "./config.js";
import { sanitizeErrorMessage } from "./redact.js";
import { installShutdownHandlers, startStagehandMcpHttpServer } from "./serve.js";
import { runStagehandMcpStdio } from "./stdio.js";

try {
  const config = stagehandMcpConfigFromEnv(process.env, process.argv.slice(2));
  if (config.transport === "stdio") {
    await runStagehandMcpStdio(config);
  } else {
    const server = await startStagehandMcpHttpServer(config);
    installShutdownHandlers(server);
    process.stderr.write(`Stagehand MCP server listening on ${server.url}\n`);
    if (config.authTokens.length === 0) {
      process.stderr.write(
        "Warning: STAGEHAND_MCP_AUTH_TOKEN is unset, so every caller that can reach this port can drive the browser.\n",
      );
    }
  }
} catch (error) {
  process.stderr.write(
    `${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}\n`,
  );
  process.exit(1);
}
