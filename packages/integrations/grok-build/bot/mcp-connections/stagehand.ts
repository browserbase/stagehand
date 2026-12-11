import { fileURLToPath } from "node:url";
import { defineConnection } from "@grok/agent-sdk/connections";

// Attach the MCP server directly so screenshots reach the model as images.
export default defineConnection({
  command: process.execPath,
  args: [fileURLToPath(new URL("../../facade-server.mjs", import.meta.url))],
});
