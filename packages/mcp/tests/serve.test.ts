import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { stagehandMcpConfigFromEnv } from "../src/config.js";
import { STAGEHAND_MCP_TOOLS } from "../src/tools.js";
import {
  HEALTH_ENDPOINT,
  startStagehandMcpHttpServer,
  type StagehandMcpHttpServer,
} from "../src/serve.js";

/**
 * Drives the real Node listener with the real MCP client so the
 * IncomingMessage-to-Request adaptation is covered. Tools are listed but never
 * called with valid arguments, so no Chrome is launched.
 */
describe("startStagehandMcpHttpServer", () => {
  const started: StagehandMcpHttpServer[] = [];
  const clients: Client[] = [];

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await Promise.allSettled(started.splice(0).map((server) => server.close()));
  });

  async function serve(env: NodeJS.ProcessEnv = {}): Promise<StagehandMcpHttpServer> {
    const config = stagehandMcpConfigFromEnv(env, ["--transport", "http", "--port", "0"]);
    const server = await startStagehandMcpHttpServer(config);
    started.push(server);
    return server;
  }

  async function connect(url: string, token?: string): Promise<Client> {
    const client = new Client({ name: "stagehand-mcp-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(url),
        token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : undefined,
      ),
    );
    return client;
  }

  it("serves the exact tool contract over Streamable HTTP", async () => {
    const server = await serve();
    const client = await connect(server.url);
    expect(client.getServerVersion()).toMatchObject({ name: "stagehand" });
    const { tools } = await client.listTools();
    expect(tools).toStrictEqual([...STAGEHAND_MCP_TOOLS]);
  });

  it("returns tool errors for invalid arguments without launching a browser", async () => {
    const server = await serve();
    const client = await connect(server.url);
    const result = await client.callTool({ name: "run", arguments: {} });
    expect(result.isError).toBe(true);
    await expect(client.ping()).resolves.toBeDefined();
  });

  it("reports health without an MCP handshake", async () => {
    const server = await serve();
    const response = await fetch(server.url.replace("/mcp", HEALTH_ENDPOINT));
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({ status: "ok", sessions: 0 });
  });

  it("404s any path other than the MCP endpoint", async () => {
    const server = await serve();
    const response = await fetch(server.url.replace("/mcp", "/"));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("/mcp") });
  });

  it("enforces the bearer token when one is configured", async () => {
    const server = await serve({ STAGEHAND_MCP_AUTH_TOKEN: "s3cret" });
    await expect(connect(server.url)).rejects.toThrow();
    const client = await connect(server.url, "s3cret");
    await expect(client.listTools()).resolves.toBeDefined();
  });
});
