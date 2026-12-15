import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ProbeEvidence } from "stagehand-v3";
import { EvalsError } from "../../errors.js";
import { getPackageRootDir } from "../../runtimePaths.js";
import type { TargetKind } from "../contracts/targets.js";
import type {
  CoreCapability,
  CoreTool,
  StartupProfile,
  ToolStartInput,
  ToolStartResult,
} from "../contracts/tool.js";
import { CdpSession } from "./cdp_code.js";
import { DEFAULT_V2_API_BASE_URL, V2ApiClient } from "./v2ApiClient.js";

export const V2_API_MCP_SERVER_NAME = "v2_api";

export interface V2ApiSettings {
  baseUrl: string;
  apiKey?: string;
  browserbaseApiKey?: string;
}

export function readV2ApiSettings(env: NodeJS.ProcessEnv = process.env): V2ApiSettings {
  return {
    baseUrl: env.V2_API_BASE_URL || DEFAULT_V2_API_BASE_URL,
    ...(env.V2_API_KEY && { apiKey: env.V2_API_KEY }),
    ...(env.BROWSERBASE_API_KEY && { browserbaseApiKey: env.BROWSERBASE_API_KEY }),
  };
}

export function buildV2ApiMcpServerSpec(input: {
  settings: V2ApiSettings;
  browserbaseSessionId: string;
  initialPageId?: string;
  activePageFile?: string;
  env?: NodeJS.ProcessEnv;
}): { command: string; args: string[]; env: Record<string, string> } {
  const env = input.env ?? process.env;
  const requireFromHere = createRequire(import.meta.url);
  const tsxLoader = pathToFileURL(requireFromHere.resolve("tsx/esm")).href;
  const serverPath = path.join(getPackageRootDir(), "core", "tools", "v2ApiMcpServer.ts");
  const passthrough = Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "V2_API_REQUEST_TIMEOUT_MS"]
      .map((key) => [key, env[key]] as const)
      .filter((entry): entry is readonly [string, string] => Boolean(entry[1])),
  );
  return {
    command: process.execPath,
    args: ["--import", tsxLoader, serverPath],
    env: {
      ...passthrough,
      V2_API_BASE_URL: input.settings.baseUrl,
      V2_API_BROWSERBASE_SESSION_ID: input.browserbaseSessionId,
      ...(input.settings.apiKey && { V2_API_KEY: input.settings.apiKey }),
      ...(input.settings.browserbaseApiKey && {
        BROWSERBASE_API_KEY: input.settings.browserbaseApiKey,
      }),
      ...(input.initialPageId && { V2_API_PAGE_ID: input.initialPageId }),
      ...(input.activePageFile && { V2_API_ACTIVE_PAGE_FILE: input.activePageFile }),
    },
  };
}

export function buildV2ApiMcpPromptInstructions(): string {
  return [
    "Browser tool surface: v2_api_mcp.",
    `Browser automation runs through the \`${V2_API_MCP_SERVER_NAME}\` MCP server, which is already attached to the task's browser.`,
    "goto, click, fill, select and wait take a natural-language instruction; get_page returns the active tab's URL, title and interactive elements; screenshot returns an image of the active tab.",
    "The first browser action should usually be goto with the start URL.",
    "On a 409 (ambiguous) response, retry with a more specific instruction using the candidates. On a 422 (no match) response, call get_page before retrying.",
    "Tools act on the active tab. When a click opens a new tab, use list_pages and switch_page to act on it.",
    "Never launch your own browser process or call the v2 API directly; the MCP server is the only browser access.",
    "Do not edit repository files.",
  ].join("\n");
}

function describeV2ApiFailure(body: Record<string, unknown>): string {
  const error = body.error;
  if (error && typeof error === "object") {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return [code, message].filter((part) => typeof part === "string").join(": ");
  }
  return JSON.stringify(body).slice(0, 500);
}

function readActivePageFile(file: string): string | null | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { page_id?: unknown };
    if (parsed.page_id === null) return null;
    return typeof parsed.page_id === "string" ? parsed.page_id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Points the observer at the tab the agent's MCP server acts on: its tracked page_id, or the
 * browser's first tab, which v2-api uses when no page_id is set. v2-api navigates over its own
 * CDP connection, so the URL is read from the page rather than the observer's cache.
 */
async function captureV2ApiEvidence(
  session: CdpSession,
  activePageFile: string,
): Promise<ProbeEvidence> {
  try {
    const pages = await session.listPages();
    const pageId = readActivePageFile(activePageFile) ?? pages[0]?.id;
    if (pageId && pages.some((page) => page.id === pageId)) {
      await session.selectPage(pageId);
    }
  } catch {}
  const page = await session.activePage().catch((): undefined => undefined);
  if (!page) return {};

  const evidence: ProbeEvidence = {};
  try {
    evidence.screenshot = await page.screenshot();
  } catch {}
  try {
    evidence.url = await page.evaluate<string>("window.location.href");
  } catch {
    evidence.url = page.url();
  }
  try {
    evidence.ariaTree = (await page.represent?.())?.content;
  } catch {}
  return evidence;
}

export class V2ApiMcpTool implements CoreTool {
  readonly id = "v2_api_mcp";
  readonly surface = "mcp";
  readonly family = "v2_api";
  readonly supportedStartupProfiles: StartupProfile[] = ["runner_provided_browserbase_cdp"];
  readonly supportedCapabilities: CoreCapability[] = [
    "session",
    "navigation",
    "screenshot",
    "wait",
    "click",
    "type",
    "tabs",
    "representation",
  ];
  readonly supportedTargetKinds: TargetKind[] = [];

  async start(input: ToolStartInput): Promise<ToolStartResult> {
    const browserbaseSessionId = input.browserbase?.sessionId;
    if (input.startupProfile !== "runner_provided_browserbase_cdp" || !browserbaseSessionId) {
      throw new EvalsError(
        "v2_api_mcp needs the runner's Browserbase session; run with -e browserbase.",
      );
    }
    if (!input.providedEndpoint) {
      throw new EvalsError("v2_api_mcp requires the runner's CDP endpoint.");
    }

    const settings = readV2ApiSettings();
    const client = new V2ApiClient({ ...settings, browserbaseSessionId });
    const attached = await client.attach().catch((error: unknown) => {
      throw new EvalsError(
        `v2_api_mcp could not reach v2-api at ${settings.baseUrl}: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      );
    });
    if (!attached.ok) {
      throw new EvalsError(
        `v2_api_mcp failed to attach v2-api to Browserbase session ${browserbaseSessionId} (${attached.status}): ${describeV2ApiFailure(attached.body)}`,
      );
    }

    let stateDir: string | undefined;
    let observer: CdpSession | undefined;
    try {
      const firstPage = await client.page("get_page", {});
      const initialPageId =
        firstPage.ok && typeof firstPage.body.page_id === "string"
          ? firstPage.body.page_id
          : undefined;
      stateDir = await mkdtemp(path.join(os.tmpdir(), "stagehand-evals-v2-api-"));
      const activePageFile = path.join(stateDir, "active-page.json");
      await writeFile(activePageFile, JSON.stringify({ page_id: initialPageId ?? null }));
      observer = await CdpSession.connect({ providedEndpoint: input.providedEndpoint });

      const session = observer;
      const cleanupDir = stateDir;
      return {
        session,
        agentMount: {
          via: "mcp",
          promptInstructions: buildV2ApiMcpPromptInstructions(),
          mcpServers: {
            [V2_API_MCP_SERVER_NAME]: buildV2ApiMcpServerSpec({
              settings,
              browserbaseSessionId,
              initialPageId,
              activePageFile,
            }),
          },
        },
        captureEvidence: () => captureV2ApiEvidence(session, activePageFile),
        cleanup: async () => {
          try {
            await client.detach().catch((): undefined => undefined);
            await session.close();
          } finally {
            await rm(cleanupDir, { recursive: true, force: true });
          }
        },
        metadata: {
          environment: "browserbase",
          browserOwnership: "runner",
          connectionMode: input.providedEndpoint.kind === "http" ? "attach_http" : "attach_ws",
          startupProfile: input.startupProfile,
          v2ApiBaseUrl: settings.baseUrl,
          v2ApiSessionId: client.sessionId,
        },
      };
    } catch (error) {
      await client.detach().catch((): undefined => undefined);
      await observer?.close().catch((): undefined => undefined);
      if (stateDir) await rm(stateDir, { recursive: true, force: true });
      throw error;
    }
  }
}
