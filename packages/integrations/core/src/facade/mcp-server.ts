import { setTimeout } from "node:timers/promises";
import {
  browserbase,
  localBrowser,
  Stagehand,
  type StagehandBrowser,
} from "@browserbasehq/stagehand";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { closeCodeModeStdio } from "../codemode/stdio-lifecycle.js";
import { sanitizeErrorMessage } from "../harness/redact.js";
import { stagehandFacadeConfigFromEnv } from "./config.js";
import {
  CodeModeRunInputSchema,
  type FacadeEnv,
  type FacadeSurface,
  facadeToolsFor,
  SESSION_INFO_TOOL_NAME,
  SESSION_LOST_TELEMETRY_PREFIX,
  SCREENSHOT_CAPTURED_MESSAGE,
  SCREENSHOT_COMPRESSED_MESSAGE,
  ScreenshotInputSchema,
  SnapshotInputSchema,
} from "./contract.js";
import { captureScreenshotWithinBase64Budget } from "./screenshot-transport.js";
import { StagehandFacadeTools } from "./tools.js";
import { createFacadeLogger } from "./logging.js";
import { transportSafeText } from "./output.js";

type FacadeResources = {
  browser: StagehandBrowser;
  tools: StagehandFacadeTools;
};

type FacadeServerOptions = {
  env?: FacadeEnv;
  surface?: FacadeSurface;
  instructions?: string;
  screenshotBase64Budget?: number;
};

export function createFacadeServer({
  env = process.env,
  surface = "playwright",
  instructions,
  screenshotBase64Budget,
}: FacadeServerOptions = {}) {
  const server = new McpServer({ name: "stagehand-facade", version: "4.0.0" }, { instructions });
  const toolLogger = createFacadeLogger(env);
  const facadeTools = facadeToolsFor(surface, env);
  let resourcesPromise: Promise<FacadeResources> | undefined;

  // Preserve the facade's JSON schemas instead of regenerating them from Zod.
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...facadeTools] }));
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
              const input = CodeModeRunInputSchema.parse(args);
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
              return {
                content: [
                  {
                    type: "text" as const,
                    text: screenshot.adjusted
                      ? SCREENSHOT_COMPRESSED_MESSAGE
                      : SCREENSHOT_CAPTURED_MESSAGE,
                  },
                  {
                    type: "image" as const,
                    data: screenshot.image.data,
                    mimeType: screenshot.image.mimeType,
                  },
                ],
              };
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
    const config = stagehandFacadeConfigFromEnv(env);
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
      toolLogger.emit("browser.ready", {
        provider: browser.provider,
        sessionId: browser.sessionId,
      });
      return { browser, tools };
    } catch (error) {
      await browser.close().catch(() => undefined);
      throw error;
    }
  }

  async function close() {
    const resources = await Promise.race([
      resourcesPromise?.catch(() => undefined),
      setTimeout(5_000, undefined, { ref: false }),
    ]);
    const clean = await closeCodeModeStdio([...(resources ? [resources.tools] : []), server]);
    toolLogger.close();
    return clean;
  }

  return { server, close };
}

export async function serveFacadeStdio(options: FacadeServerOptions) {
  const { server, close } = createFacadeServer(options);
  let closing = false;
  async function shutdown(code: number): Promise<void> {
    if (closing) return;
    closing = true;
    const clean = await close();
    if (!clean) process.stderr.write("Failed to close Stagehand facade cleanly.\n");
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
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text: transportSafeText(text) }] };
}

function errorResult(error: unknown) {
  const message = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
  return { ...textResult(message), isError: true };
}

function stringifyResult(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
