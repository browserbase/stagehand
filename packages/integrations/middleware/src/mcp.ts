#!/usr/bin/env node

import { parseArgs } from "node:util";
import { facadeAgentInstructions } from "../../core/src/facade/contract.js";
import { serveFacadeStdio } from "../../core/src/facade/mcp-server.js";
import { parseScreenshotBase64Budget } from "../../core/src/facade/screenshot-transport.js";

const { values } = parseArgs({
  options: {
    help: { type: "boolean" },
    "max-screenshot-base64-bytes": { type: "string" },
  },
});

if (values.help) {
  process.stdout.write(
    "stagehand-mcp [--max-screenshot-base64-bytes=60000]\nServe Stagehand over stdio. Set STAGEHAND_BROWSER=browserbase for cloud.\n",
  );
} else {
  // Ambient Browserbase credentials should never opt a local agent into a paid session.
  const env = {
    ...process.env,
    STAGEHAND_BROWSER: process.env.STAGEHAND_BROWSER?.trim() || "local",
  };
  await serveFacadeStdio({
    env,
    instructions: facadeAgentInstructions(env),
    screenshotBase64Budget: parseScreenshotBase64Budget(values["max-screenshot-base64-bytes"]),
  });
}
