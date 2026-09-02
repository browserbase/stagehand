# @browserbasehq/stagehand-mcp

A self-hostable MCP server that exposes Stagehand v4 over one persistent browser.

| Tool         | What it does                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`        | Executes model-generated Stagehand code, or a batch of snapshot actions, against the browser. Stagehand v4 runs as a browser extension, so the code executes in the browser — there is no second sandbox to provision. |
| `snapshot`   | Captures the page's native accessibility tree and hydrates the bracketed element IDs that `run` actions reference. `includeIframes` filters iframe content out.                                                        |
| `screenshot` | Captures the page as PNG or JPEG. `maxBytes`, `quality`, `type`, and `fullPage` keep the payload inside what a size-constrained client can accept.                                                                     |
| `search`     | Browserbase Search: ranked results for a query. Needs no browser.                                                                                                                                                      |
| `fetch`      | Browserbase Fetch: one URL's contents as markdown, raw bytes, or JSON extracted against a schema. Needs no browser.                                                                                                    |

Navigation is just code (`await page.goto(...)`), so there is no separate navigate or start tool.

`search` and `fetch` are thin passes over the SDK's own `browserbase.search()` and
`browserbase.fetch()`, so they are only advertised when a Browserbase API key is configured. Without
one the server serves the three browser tools alone rather than offering a model a tool it cannot
run.

## Run it

```bash
# stdio, for a local MCP client
npx @browserbasehq/stagehand-mcp

# Streamable HTTP, for a self-hosted deployment
npx @browserbasehq/stagehand-mcp --transport http --port 8931
```

With no configuration it launches a local headed Chrome. Set `BROWSERBASE_API_KEY` to use a
Browserbase session instead, which also enables `search` and `fetch`.

### Docker

The image builds Chrome and the Stagehand extension in, so the container is the only dependency.
Build from the repository root:

```bash
docker build -f packages/mcp/Dockerfile -t stagehand-mcp .

docker run --rm -p 8931:8931 --shm-size=1g \
  -e STAGEHAND_MCP_AUTH_TOKEN="$(openssl rand -hex 32)" \
  -e GOOGLE_API_KEY="$GOOGLE_API_KEY" \
  stagehand-mcp
```

MCP is served at `POST /mcp`; `GET /health` reports the live session count. Chrome needs more than
the default 64 MB of shared memory, hence `--shm-size`.

## Configuration

| Variable                                    | Default     | Purpose                                                                            |
| ------------------------------------------- | ----------- | ---------------------------------------------------------------------------------- |
| `STAGEHAND_MCP_TRANSPORT`                   | `stdio`     | `stdio` or `http`.                                                                 |
| `STAGEHAND_MCP_HOST`                        | `127.0.0.1` | Bind address. The Docker image sets `0.0.0.0`.                                     |
| `PORT`                                      | `8931`      | Listen port.                                                                       |
| `STAGEHAND_MCP_AUTH_TOKEN`                  | unset       | Comma-separated accepted bearer tokens. Unset means **no authentication**.         |
| `STAGEHAND_MCP_ALLOWED_ORIGINS`             | unset       | Permitted `Origin` values. Also enables CORS replies.                              |
| `STAGEHAND_MCP_ALLOWED_HOSTS`               | unset       | Permitted `Host` values, guarding against DNS rebinding.                           |
| `STAGEHAND_MCP_MAX_SESSIONS`                | `8`         | Concurrent browsers before new sessions get `503`.                                 |
| `STAGEHAND_MCP_SESSION_IDLE_TIMEOUT_MS`     | `600000`    | Idle time before a session's browser is closed.                                    |
| `STAGEHAND_MCP_MAX_SCREENSHOT_BASE64_BYTES` | unset       | Server ceiling on encoded screenshots. A caller's `maxBytes` can only tighten it.  |
| `BROWSERBASE_API_KEY` / `_PROJECT_ID`       | unset       | Browserbase sessions instead of local Chrome, plus the `search` and `fetch` tools. |
| `STAGEHAND_BROWSER`                         | inferred    | Force `local` or `browserbase`.                                                    |
| `STAGEHAND_HEADLESS`                        | `false`     | Headless local Chrome. The Docker image sets `true`.                               |
| `STAGEHAND_CHROME_PATH`                     | discovered  | Chrome executable.                                                                 |
| `STAGEHAND_CHROME_SANDBOX`                  | on          | Set `false` in containers, which withhold the privileges Chrome's sandbox needs.   |
| `STAGEHAND_CHROME_ARGS`                     | unset       | Comma-separated extra Chrome flags.                                                |
| `STAGEHAND_MODEL_NAME` / `_API_KEY`         | inferred    | Model backing Stagehand's own inference.                                           |

Every variable has a matching flag (`--transport`, `--allowed-origin`, `--max-sessions`, …); flags
win over the environment.

`STAGEHAND_BROWSER=local` alongside `BROWSERBASE_API_KEY` is a supported pairing: Chrome runs
locally while `search` and `fetch` go to Browserbase.

Authentication is off by default because the default bind address is loopback. **Set
`STAGEHAND_MCP_AUTH_TOKEN` before exposing the port**, or anyone who can reach it can drive the
browser.

## Embedding the tools in a hosted server

The tool surface is transport-agnostic, so a hosted deployment can reuse it without inheriting the
browser lifecycle. `createStagehandFetchHandler` speaks Web-standard `Request`/`Response`, which is
what Fastify, Hono, and serverless `fetch` handlers all expect.

The interesting hook is `openSession`: given the request, it hands back both the browser for that
caller and, optionally, that caller's Browserbase credentials. A hosted service can therefore lease
a per-user session and bill search and fetch to the tenant it resolved from the request.

```ts
import { Readable } from "node:stream";
import Fastify from "fastify";
import { Stagehand, browserbase } from "@browserbasehq/stagehand";
import {
  StagehandFacadeTools,
  browserbaseServices,
  createStagehandFetchHandler,
} from "@browserbasehq/stagehand-mcp";

const handler = createStagehandFetchHandler({
  openSession: async (request) => {
    const apiKey = apiKeyFor(tenantFrom(request));
    const browser = await browserbase.launch({
      apiKey,
      userMetadata: { tenant: tenantFrom(request) },
    });
    const stagehand = await Stagehand.create({ browser });
    const tools = new StagehandFacadeTools(stagehand);
    let lastUsedAt = Date.now();
    return {
      provider: () => {
        lastUsedAt = Date.now();
        return tools;
      },
      services: () => browserbaseServices(apiKey),
      get lastUsedAt() {
        return lastUsedAt;
      },
      close: async () => {
        await stagehand.close().catch(() => undefined);
        await browser.close();
      },
    };
  },
  sessionIdleTimeoutMs: 300_000,
  maxScreenshotBase64Bytes: 750_000,
});

const app = Fastify();

// Fastify must not consume the body: the MCP transport reads it itself.
app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) =>
  done(null, body),
);

app.all("/mcp", async (request, reply) => {
  const response = await handler.fetch(
    new Request(`https://${request.hostname}${request.url}`, {
      method: request.method,
      headers: request.headers as Record<string, string>,
      ...(request.method === "GET" || request.method === "HEAD"
        ? {}
        : { body: request.body as string }),
    }),
  );
  reply.status(response.status);
  for (const [name, value] of response.headers) reply.header(name, value);
  return reply.send(response.body === null ? undefined : Readable.fromWeb(response.body));
});
```

Return no `services` and the two Browserbase tools disappear from that session's `tools/list` and
start rejecting calls, so a tenant without credentials sees only what it can use. A handler-level
`services` option covers every session that does not supply its own.

### Serverless

Pass `stateless: true` when no two requests are guaranteed to reach the same instance. The server
then issues no `Mcp-Session-Id` and treats every request independently, so `openSession` must
attach to a browser that outlives the process — a Browserbase session keyed by the caller, for
example.

```ts
const handler = createStagehandFetchHandler({
  stateless: true,
  openSession: (request) => attachToLeasedBrowser(tenantFrom(request)),
});

export const POST = (request: Request) => handler.fetch(request);
```

### Lower-level pieces

Skip `createStagehandFetchHandler` if you want to own the transport:

- `createStagehandTools({ provider, services })` — `listTools()` and `callTool()`, returning MCP
  `CallToolResult`s. The smallest unit to wrap.
- `createStagehandMcpServer({ provider, services })` — an `McpServer` with the tools registered,
  ready for `server.connect(transport)`.
- `stagehandMcpTools({ services })` — the wire contract as plain JSON Schema, so a host can serve
  `tools/list` without matching this package's zod version.
- `stagehandAgentInstructions({ services })` — the system prompt to pair with the tools.
- `StagehandFacadeTools` — the browser mechanics on their own, if you are not speaking MCP at all.
  Any object with its four methods can back `provider`.

The JSON Schema is hand-written rather than generated from the zod validators: the `const` action
discriminators and per-property guidance that models are prompted against do not survive
zod-to-JSON-schema conversion. `src/tools.ts` carries both halves and `tests/tools.test.ts` pins
them.

## Layout

| File             | Contents                                                                              |
| ---------------- | ------------------------------------------------------------------------------------- |
| `src/tools.ts`   | The contract, validators, tool handlers, and `McpServer` factory. No browser imports. |
| `src/browser.ts` | `StagehandFacadeTools`, the per-session browser, and the Browserbase service binding. |
| `src/server.ts`  | The Web-standard fetch handler plus the Node HTTP and stdio transports.               |
| `src/config.ts`  | Environment and flag parsing.                                                         |
| `src/runtime.ts` | The Playwright-shaped runtime shipped into the browser via `Function#toString`.       |
