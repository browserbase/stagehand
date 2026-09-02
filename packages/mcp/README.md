# @browserbasehq/stagehand-mcp

A self-hostable MCP server that exposes Stagehand v4 as three tools over one persistent browser.

| Tool         | What it does                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`        | Executes model-generated Stagehand code, or a batch of snapshot actions, against the browser. Stagehand v4 runs as a browser extension, so the code executes in the browser — there is no second sandbox to provision. |
| `snapshot`   | Captures the page's native accessibility tree and hydrates the bracketed element IDs that `run` actions reference. `includeIframes` filters iframe content out.                                                        |
| `screenshot` | Captures the page as PNG or JPEG. `maxBytes`, `quality`, `type`, and `fullPage` keep the payload inside what a size-constrained client can accept.                                                                     |

Navigation is just code (`await page.goto(...)`), so there is no separate navigate or start tool.

## Run it

```bash
# stdio, for a local MCP client
npx @browserbasehq/stagehand-mcp

# Streamable HTTP, for a self-hosted deployment
npx @browserbasehq/stagehand-mcp --transport http --port 8931
```

With no configuration it launches a local headed Chrome. Set `BROWSERBASE_API_KEY` to use a
Browserbase session instead.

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

| Variable                                    | Default     | Purpose                                                                           |
| ------------------------------------------- | ----------- | --------------------------------------------------------------------------------- |
| `STAGEHAND_MCP_TRANSPORT`                   | `stdio`     | `stdio` or `http`.                                                                |
| `STAGEHAND_MCP_HOST`                        | `127.0.0.1` | Bind address. The Docker image sets `0.0.0.0`.                                    |
| `PORT`                                      | `8931`      | Listen port.                                                                      |
| `STAGEHAND_MCP_AUTH_TOKEN`                  | unset       | Comma-separated accepted bearer tokens. Unset means **no authentication**.        |
| `STAGEHAND_MCP_ALLOWED_ORIGINS`             | unset       | Permitted `Origin` values. Also enables CORS replies.                             |
| `STAGEHAND_MCP_ALLOWED_HOSTS`               | unset       | Permitted `Host` values, guarding against DNS rebinding.                          |
| `STAGEHAND_MCP_MAX_SESSIONS`                | `8`         | Concurrent browsers before new sessions get `503`.                                |
| `STAGEHAND_MCP_SESSION_IDLE_TIMEOUT_MS`     | `600000`    | Idle time before a session's browser is closed.                                   |
| `STAGEHAND_MCP_MAX_SCREENSHOT_BASE64_BYTES` | unset       | Server ceiling on encoded screenshots. A caller's `maxBytes` can only tighten it. |
| `BROWSERBASE_API_KEY` / `_PROJECT_ID`       | unset       | Use a Browserbase session instead of local Chrome.                                |
| `STAGEHAND_BROWSER`                         | inferred    | Force `local` or `browserbase`.                                                   |
| `STAGEHAND_HEADLESS`                        | `false`     | Headless local Chrome. The Docker image sets `true`.                              |
| `STAGEHAND_CHROME_PATH`                     | discovered  | Chrome executable.                                                                |
| `STAGEHAND_CHROME_SANDBOX`                  | on          | Set `false` in containers, which withhold the privileges Chrome's sandbox needs.  |
| `STAGEHAND_CHROME_ARGS`                     | unset       | Comma-separated extra Chrome flags.                                               |
| `STAGEHAND_MODEL_NAME` / `_API_KEY`         | inferred    | Model backing Stagehand's own inference.                                          |

Every variable has a matching flag (`--transport`, `--allowed-origin`, `--max-sessions`, …); flags
win over the environment.

Authentication is off by default because the default bind address is loopback. **Set
`STAGEHAND_MCP_AUTH_TOKEN` before exposing the port**, or anyone who can reach it can drive the
browser.

## Embedding the tools in a hosted server

The tool surface is transport-agnostic, so a hosted deployment can reuse it without inheriting the
browser lifecycle. `createStagehandFetchHandler` speaks Web-standard `Request`/`Response`, which is
what Fastify, Hono, and serverless `fetch` handlers all expect.

The interesting hook is `openSession`: it hands back the browser for a caller, so a hosted service
can lease a per-user Browserbase session rather than launching Chrome locally.

```ts
import { Readable } from "node:stream";
import Fastify from "fastify";
import { Stagehand, browserbase } from "@browserbasehq/stagehand";
import { StagehandFacadeTools, createStagehandFetchHandler } from "@browserbasehq/stagehand-mcp";

const handler = createStagehandFetchHandler({
  openSession: async (request) => {
    const browser = await browserbase.launch({
      apiKey: process.env.BROWSERBASE_API_KEY!,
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

- `createStagehandTools({ provider })` — `listTools()` and `callTool()`, returning MCP
  `CallToolResult`s. The smallest unit to wrap.
- `createStagehandMcpServer({ provider })` — an `McpServer` with the tools registered, ready for
  `server.connect(transport)`.
- `STAGEHAND_MCP_TOOLS` — the wire contract as plain JSON Schema, so a host can serve `tools/list`
  without matching this package's zod version.
- `StagehandFacadeTools` — the browser mechanics on their own, if you are not speaking MCP at all.

The JSON Schema is hand-written rather than generated from the zod validators: the `const` action
discriminators and per-property guidance that models are prompted against do not survive
zod-to-JSON-schema conversion. `src/facade/contract.ts` carries both halves and
`tests/contract.test.ts` pins them.
