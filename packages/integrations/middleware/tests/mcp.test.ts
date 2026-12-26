import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { facadeAgentInstructions } from "../../core/src/facade/contract.js";

const entrypoint = fileURLToPath(new URL("../dist/mcp.mjs", import.meta.url));

it("lists tools over stdio before launching a browser", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint],
    env: { STAGEHAND_BROWSER: "invalid" },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio", version: "1" });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  try {
    await client.connect(transport);
    expect(client.getInstructions()).toBe(facadeAgentInstructions({}));
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "run",
      "snapshot",
      "screenshot",
    ]);
    const result = await client.callTool({ name: "snapshot", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("STAGEHAND_BROWSER");
    await client.ping();
    expect(errors).toEqual([]);
  } finally {
    await client.close();
  }
});
