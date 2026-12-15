# Grok Build (Cursor) + Stagehand facade over MCP/stdio

A runnable [Grok Build Agent SDK](https://docs.grok.com/build/agents-window/agent-sdk) project,
with the Stagehand facade (`run` / `snapshot` / `screenshot`) mounted as a stdio MCP server.
One Grok Build agent and one facade process stay alive for the full task, so browser state
and snapshot IDs survive across tool calls.

## Setup

Use Node.js 24.22.1 or newer in the 24.x series and pnpm 11.11.0. From the repository root,
install dependencies and build the Stagehand integrations package:

```bash
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter @browserbasehq/stagehand-integrations
pnpm --dir packages/integrations/grok-build exec agent-sdk validate
```

Validation works without credentials. The SDK attaches Stagehand directly to model turns so
screenshots retain their image content. The separate `agent-sdk tool call` command only sees
named server tools and cannot test this connection.

To run a task, set `CURSOR_API_KEY` to a Grok Build API key
or sign in with the Agent SDK:

```bash
pnpm --dir packages/integrations/grok-build exec agent-sdk login
```

To use Browserbase, export its key and optionally its project ID:

```bash
export BROWSERBASE_API_KEY=bb_live_...
export BROWSERBASE_PROJECT_ID=...
```

## Run

With local Chrome:

```bash
STAGEHAND_BROWSER=local pnpm --dir packages/integrations/grok-build start --message \
  "Open https://example.com, snapshot it, and report the page title."
```

With Browserbase:

```bash
STAGEHAND_BROWSER=browserbase pnpm --dir packages/integrations/grok-build start --message \
  "Open https://example.com, take a screenshot, and report the page title."
```

Use `pnpm --dir packages/integrations/grok-build dev` to open the local playground.

| Variable                     | Purpose                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------- |
| `CURSOR_API_KEY`             | Grok Build user or service-account key. Never forwarded to the browser process.              |
| `GROK_BUILD_STAGEHAND_MODEL` | Optional model ID. The Agent SDK defaults to `grok-4.7`.                                     |
| `STAGEHAND_BROWSER`          | Browser backend. Defaults to Browserbase when `BROWSERBASE_API_KEY` is set, otherwise local. |
| `BROWSERBASE_API_KEY`        | Browserbase credential for the browser session.                                              |
| `BROWSERBASE_PROJECT_ID`     | Optional Browserbase project.                                                                |
| `STAGEHAND_MODEL_NAME`       | Optional model for Stagehand AI methods called inside `run`.                                 |
| `STAGEHAND_MODEL_API_KEY`    | Credential for `STAGEHAND_MODEL_NAME`.                                                       |

The agent loop runs locally with a temporary workspace and the three Stagehand tools.
Grok Build hosts model inference.

## Connect the Grok Build terminal

Build the Stagehand integrations package as shown above, then start the
[Grok Build CLI](https://docs.grok.com/build/overview) in this directory. Its project-local
`.grok/config.toml` points to the same facade server.

```bash
cd packages/integrations/grok-build
grok mcp list
grok
```

Sign in and trust the project when prompted. Open `/mcps` to check the Stagehand server. Choose local Chrome or Browserbase using the same browser variables listed above.

## Security model

The `run` tool executes model-authored JavaScript in a sandboxed page in the Stagehand browser
extension. Use Browserbase for untrusted tasks so the browser environment is disposable.
The stdio launcher keeps standard MCP launch variables and `STAGEHAND_*` and `BROWSERBASE_*`
configuration. It removes Grok Build credentials and unrelated environment variables before loading
the facade.

## Evals harness adapter

Stagehand's eval runner embeds the Grok Build TypeScript SDK (`@cursor/sdk`) through
the [private eval adapter](../cursor/src/index.ts). See the
[eval harness contract](../../evals/docs/harness-contract.md) for prompt policy, budgets,
and result metadata.
