import { createMCPClient } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { buildAllowlistedEnv } from "@browserbasehq/stagehand-integrations/harness";
import { fileURLToPath } from "node:url";

export type FacadeMCPClientOptions = {
  env?: Record<string, string>;
};

const FORBIDDEN_ENV_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function buildFacadeClientEnv(
  options: FacadeMCPClientOptions = {},
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  // The transport adds HOME, LOGNAME, PATH, SHELL, TERM, and USER from the host
  // on top of this allowlist, so options.env cannot override those variables.
  const env = buildAllowlistedEnv(source);
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (FORBIDDEN_ENV_KEYS.has(key) || typeof value !== "string") continue;
      env[key] = value;
    }
  }
  return env;
}

/**
 * Starts the stdio facade server as a child process and returns the AI SDK
 * MCP client connected to it. Call `client.close()` when finished to stop the
 * child process and the browser it manages.
 */
export async function createFacadeMCPClient(options: FacadeMCPClientOptions = {}) {
  const serverPath = fileURLToPath(
    import.meta.resolve("@browserbasehq/stagehand-integrations/facade/stdio-server"),
  );

  const env = buildFacadeClientEnv(options);

  return createMCPClient({
    clientName: "stagehand-facade-vercel-ai-example",
    transport: new Experimental_StdioMCPTransport({
      command: process.execPath,
      args: [serverPath],
      env,
    }),
  });
}
