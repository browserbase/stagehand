# stagehand-middleware

The facade's `run`, `snapshot` and `screenshot` tools for TypeScript, over an existing
Stagehand instance. Agent code runs Playwright-style against Stagehand's page, and the
tools, their descriptions and input schemas, and the agent instructions come from one
canonical contract.

The Python [`stagehand-middleware`](https://pypi.org/project/stagehand-middleware/)
package ships the same facade bundle at the same version.

## Install

```sh
npm install stagehand-middleware @browserbasehq/stagehand
```

## Usage

```ts
import { Stagehand, localBrowser } from "@browserbasehq/stagehand";
import { FACADE_TOOLS, StagehandFacadeTools, facadeAgentInstructions } from "stagehand-middleware";

const browser = await localBrowser.launch();
const stagehand = await Stagehand.create({ browser });
const tools = new StagehandFacadeTools(stagehand, {
  artifactRoot: "artifacts", // where screenshots saved with a `path` are written
  quietWait: true, // opt in to quiet `page.waitForTimeout`
});

const title = await tools.run(`await page.goto("https://example.com"); return await page.title();`);
const tree = await tools.snapshot();
const shot = await tools.screenshot({ type: "png" });

// Register FACADE_TOOLS (names, descriptions, input schemas) with your agent framework
// and use facadeAgentInstructions(...) as its system prompt guidance.
await stagehand.close();
await browser.close();
```

Code passed to `run` is model-authored: it runs inside the Stagehand browser extension,
not in your process.

## MCP server

Use Node.js 22.18+ and Chrome or Chromium. Run the command for your agent once
to register Stagehand over stdio for all your projects.

| Agent                                                              | User-wide setup                                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| [fx](https://fx.sh/docs/capabilities/mcp)                          | `fx mcp add stagehand -- npx -y stagehand-middleware`                  |
| [Codex](https://developers.openai.com/codex/mcp/)                  | `codex mcp add stagehand -- npx -y stagehand-middleware`               |
| [Claude Code](https://code.claude.com/docs/en/mcp)                 | `claude mcp add --scope user stagehand -- npx -y stagehand-middleware` |
| [Grok Build CLI](https://docs.grok.com/build/features/mcp-servers) | `grok mcp add stagehand -- npx -y stagehand-middleware`                |
| [Antigravity CLI](https://antigravity.google/docs/mcp/)            | `agy mcp add stagehand -- npx -y stagehand-middleware`                 |
| [OpenCode v2](https://opencode.ai/docs/cli/commands)               | `opencode mcp add --global stagehand -- npx -y stagehand-middleware`   |
| [Pi](https://docs.pi.dev/latest/mcp)                               | `pi mcp add stagehand -- npx -y stagehand-middleware`                  |

Restart the agent or reload its MCP connections. Ask it to use Stagehand to
open `https://platform.claude.com/docs/en/home` and list the available models.

Each process launches its own local browser on the first tool call and closes it
when the agent disconnects. For Browserbase, set `STAGEHAND_BROWSER=browserbase`
and `BROWSERBASE_API_KEY` in the MCP server environment.
