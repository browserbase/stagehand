#!/usr/bin/env node

import {
  browserbase,
  localBrowser,
  Stagehand,
  type StagehandBrowser,
} from "@browserbasehq/stagehand";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { closeCodeModeStdio } from "../codemode/stdio-lifecycle.js";
import { sanitizeErrorMessage } from "../harness/redact.js";
import { stagehandFacadeConfigFromEnv } from "./config.js";
import {
  CodeModeRunInputSchema,
  facadeSurfaceFromArgs,
  facadeToolsFor,
  SESSION_INFO_TOOL_NAME,
  SESSION_LOST_TELEMETRY_PREFIX,
  SCREENSHOT_CAPTURED_MESSAGE,
  SCREENSHOT_COMPRESSED_MESSAGE,
  ScreenshotInputSchema,
  SnapshotInputSchema,
} from "./contract.js";
import {
  captureScreenshotWithinBase64Budget,
  type TransportSafeScreenshot,
  screenshotBase64BudgetFromArgs,
} from "./screenshot-transport.js";
import { StagehandFacadeTools } from "./tools.js";
import { createFacadeLogger } from "./logging.js";
import { POST_RUN_BUDGET, PostRunInputSchema, postRunTool, type Observation } from "./post-run.js";
import { transportSafeText, stringifyResult } from "./output.js";

type FacadeResources = {
  browser: StagehandBrowser;
  stagehand: Stagehand;
  tools: StagehandFacadeTools;
};

const server = new McpServer({ name: "stagehand-facade", version: "4.0.0" });
const toolLogger = createFacadeLogger();
const screenshotBase64Budget = screenshotBase64BudgetFromArgs(process.argv.slice(2));
const surface = facadeSurfaceFromArgs(process.argv.slice(2));
const postRun = surface === "playwright" && process.argv.includes("--post-run");
const runSchema = postRun ? PostRunInputSchema : CodeModeRunInputSchema;
const [run, snapshot, screenshot] = facadeToolsFor(surface);
const facadeTools = [postRun ? postRunTool(run) : run, snapshot, screenshot] as const;
let resourcesPromise: Promise<FacadeResources> | undefined;
let closing = false;

server.registerTool(
  "run",
  {
    description: facadeTools[0].description,
    inputSchema: runSchema,
  },
  async () => ({ content: [] }),
);
server.registerTool(
  "snapshot",
  { description: facadeTools[1].description, inputSchema: SnapshotInputSchema },
  async () => ({ content: [] }),
);
server.registerTool(
  "screenshot",
  { description: facadeTools[2].description, inputSchema: ScreenshotInputSchema },
  async () => ({ content: [] }),
);

server.server.removeRequestHandler("tools/list");
server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...facadeTools] }));
server.server.removeRequestHandler("tools/call");
server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
  toolLogger.call(
    String(extra.requestId),
    request.params.name,
    request.params.arguments ?? {},
    async () => {
      try {
        const args = request.params.arguments ?? {};
        switch (request.params.name) {
          case "run": {
            const input = runSchema.parse(args);
            if (
              "observe" in input &&
              (input.observe === "snapshot" || input.observe === "screenshot")
            ) {
              // Reserve time to deliver a completed result even if observation stalls.
              const signal = AbortSignal.any([
                extra.signal,
                AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MSEC - 5_000),
              ]);
              const { value, observation } = await (
                await ensureResources()
              ).tools.runAndObserve(
                { ...input, observe: input.observe },
                screenshotBase64Budget,
                signal,
              );
              return observedResult(value, observation);
            }
            const tools = (await ensureResources()).tools;
            const result =
              input.code === undefined
                ? await tools.runActions(input.actions!)
                : await tools.run(input.code);
            return textResult(stringifyResult(result));
          }
          case "snapshot": {
            const input = SnapshotInputSchema.parse(args);
            const result = await (await ensureResources()).tools.snapshot(input);
            return textResult(result);
          }
          case "screenshot": {
            const input = ScreenshotInputSchema.parse(args);
            const tools = (await ensureResources()).tools;
            const screenshot =
              screenshotBase64Budget === undefined
                ? { image: await tools.screenshot(input), adjusted: false }
                : await captureScreenshotWithinBase64Budget(
                    (options) => tools.screenshot(options),
                    input,
                    screenshotBase64Budget,
                  );
            return { content: screenshotContent(screenshot) };
          }
          case SESSION_INFO_TOOL_NAME: {
            const browser = (await ensureResources()).browser;
            return textResult(
              JSON.stringify({
                provider: browser.provider,
                ...(browser.sessionId && { sessionId: browser.sessionId }),
              }),
            );
          }
          default:
            throw new Error(`Unknown tool: ${request.params.name}`);
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  ),
);

async function ensureResources(): Promise<FacadeResources> {
  resourcesPromise ??= createResources().catch((error) => {
    resourcesPromise = undefined;
    throw error;
  });
  return await resourcesPromise;
}

async function createResources(): Promise<FacadeResources> {
  const config = stagehandFacadeConfigFromEnv();
  const launchedAt = Date.now();
  const browser =
    config.browser.type === "browserbase"
      ? await browserbase.launch(config.browser.launchOptions)
      : await localBrowser.launch(config.browser.launchOptions);
  try {
    const stagehand = await Stagehand.create({ browser, ...config.stagehand });
    const tools = new StagehandFacadeTools(stagehand, {
      ...(config.quietWait && { quietWait: true }),
      ...(config.artifactRoot !== undefined && { artifactRoot: config.artifactRoot }),
      onRunReport: (report) =>
        process.stderr.write(`stagehand_playwright_compat ${JSON.stringify(report)}\n`),
      onSessionLost: (loss) =>
        process.stderr.write(
          `${SESSION_LOST_TELEMETRY_PREFIX}${JSON.stringify({
            ...loss,
            cause: sanitizeErrorMessage(loss.cause),
            provider: browser.provider,
            ...(browser.sessionId && { sessionId: browser.sessionId }),
            sessionAgeMs: Date.now() - launchedAt,
            ...(config.browser.type === "browserbase" &&
              typeof config.browser.launchOptions.timeout === "number" && {
                sessionTimeoutMs: config.browser.launchOptions.timeout * 1000,
              }),
          })}\n`,
        ),
    });
    toolLogger.emit("browser.ready", { provider: browser.provider, sessionId: browser.sessionId });
    return { browser, stagehand, tools };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text: transportSafeText(text) }] };
}

function screenshotContent({
  image,
  adjusted,
}: Pick<TransportSafeScreenshot, "image" | "adjusted">) {
  return [
    ...textResult(adjusted ? SCREENSHOT_COMPRESSED_MESSAGE : SCREENSHOT_CAPTURED_MESSAGE).content,
    { type: "image" as const, data: image.data, mimeType: image.mimeType },
  ];
}

function observedResult(value: unknown, observation: Observation) {
  const { content } = textResult(stringifyResult(value));
  if (observation.kind === "screenshot") {
    return { content: [...content, ...screenshotContent(observation)] };
  }
  // Preserve a large, otherwise deliverable run value without extra framing.
  if (
    observation.kind === "unavailable" &&
    Buffer.byteLength(JSON.stringify(content)) > POST_RUN_BUDGET
  )
    return { content };
  const message =
    observation.kind === "snapshot"
      ? "Snapshot:\n" + observation.text
      : `Run completed. Observation unavailable (${observation.reason}). Do not repeat actions.`;
  return { content: [...content, ...textResult(message).content] };
}

function errorResult(error: unknown) {
  const message = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
  return { ...textResult(message), isError: true };
}

async function shutdown(code: number): Promise<void> {
  if (closing) return;
  closing = true;
  const resources = await Promise.race([
    resourcesPromise?.catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, 5_000)),
  ]);
  const clean = await closeCodeModeStdio([
    ...(resources
      ? [
          {
            close: () => resources.tools.close(),
          },
        ]
      : []),
    server,
  ]);
  if (!clean) process.stderr.write("Failed to close Stagehand facade cleanly.\n");
  toolLogger.close();
  process.exit(code === 0 && !clean ? 1 : code);
}

process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(143));
process.stdin.once("end", () => void shutdown(0));
process.stdin.once("close", () => void shutdown(0));

try {
  await server.connect(new StdioServerTransport());
  process.stderr.write("Stagehand facade MCP host listening on stdio\n");
} catch (error) {
  process.stderr.write(
    sanitizeErrorMessage(error instanceof Error ? error.message : String(error)) + "\n",
  );
  await shutdown(1);
}
