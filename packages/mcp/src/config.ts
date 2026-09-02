import {
  StagehandClientCreateConfigSchema,
  type BrowserbaseLaunchOptions,
  type LocalBrowserLaunchOptions,
  type StagehandClientCreateConfig,
} from "@browserbasehq/stagehand";
import { MIN_SCREENSHOT_BASE64_BUDGET } from "./tools.js";

export class StagehandMcpConfigError extends Error {
  override readonly name = "StagehandMcpConfigError";
}

export type StagehandBrowserConfig = {
  browser:
    | { type: "local"; launchOptions: LocalBrowserLaunchOptions }
    | { type: "browserbase"; launchOptions: BrowserbaseLaunchOptions };
  stagehand: StagehandClientCreateConfig;
  /**
   * Present whenever BROWSERBASE_API_KEY is set, including alongside a local
   * browser. Its presence is what enables the `search` and `fetch` tools,
   * which reach the Browserbase API directly and never open a page.
   */
  browserbaseApiKey: string | undefined;
};

export type StagehandMcpTransport = "stdio" | "http";

export type StagehandMcpConfig = {
  transport: StagehandMcpTransport;
  host: string;
  port: number;
  /**
   * Accepted `Authorization: Bearer` values. Empty means unauthenticated,
   * which is only safe when the listener is not reachable from the network.
   */
  authTokens: readonly string[];
  allowedOrigins: readonly string[] | undefined;
  allowedHosts: readonly string[] | undefined;
  maxSessions: number;
  sessionIdleTimeoutMs: number;
  maxScreenshotBase64Bytes: number | undefined;
  browserConfig: StagehandBrowserConfig;
};

const DEFAULTS = {
  host: "127.0.0.1",
  port: 8931,
  maxSessions: 8,
  sessionIdleTimeoutMs: 600_000,
} as const;

export function stagehandMcpConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = [],
): StagehandMcpConfig {
  const flags = parseFlags(argv);
  const transport = flags.get("transport") ?? nonEmpty(env.STAGEHAND_MCP_TRANSPORT) ?? "stdio";
  if (transport !== "stdio" && transport !== "http") {
    throw new StagehandMcpConfigError('--transport must be either "stdio" or "http".');
  }

  return {
    transport,
    host: flags.get("host") ?? nonEmpty(env.STAGEHAND_MCP_HOST) ?? DEFAULTS.host,
    port:
      integer(flags.get("port"), "--port") ?? integer(nonEmpty(env.PORT), "PORT") ?? DEFAULTS.port,
    authTokens: list(nonEmpty(env.STAGEHAND_MCP_AUTH_TOKEN)),
    allowedOrigins: optionalList(
      flags.getAll("allowed-origin"),
      nonEmpty(env.STAGEHAND_MCP_ALLOWED_ORIGINS),
    ),
    allowedHosts: optionalList(
      flags.getAll("allowed-host"),
      nonEmpty(env.STAGEHAND_MCP_ALLOWED_HOSTS),
    ),
    maxSessions:
      integer(flags.get("max-sessions"), "--max-sessions") ??
      integer(nonEmpty(env.STAGEHAND_MCP_MAX_SESSIONS), "STAGEHAND_MCP_MAX_SESSIONS") ??
      DEFAULTS.maxSessions,
    sessionIdleTimeoutMs:
      integer(flags.get("session-idle-timeout-ms"), "--session-idle-timeout-ms") ??
      integer(
        nonEmpty(env.STAGEHAND_MCP_SESSION_IDLE_TIMEOUT_MS),
        "STAGEHAND_MCP_SESSION_IDLE_TIMEOUT_MS",
      ) ??
      DEFAULTS.sessionIdleTimeoutMs,
    maxScreenshotBase64Bytes: screenshotBudget(flags, env),
    browserConfig: stagehandBrowserConfigFromEnv(env),
  };
}

function screenshotBudget(flags: Flags, env: NodeJS.ProcessEnv): number | undefined {
  const flagName = "--max-screenshot-base64-bytes";
  const envName = "STAGEHAND_MCP_MAX_SCREENSHOT_BASE64_BYTES";
  const budget =
    integer(flags.get("max-screenshot-base64-bytes"), flagName) ??
    integer(nonEmpty(env[envName]), envName);
  if (budget === undefined) return undefined;
  if (budget < MIN_SCREENSHOT_BASE64_BUDGET) {
    throw new StagehandMcpConfigError(
      `${flagName} must be at least ${MIN_SCREENSHOT_BASE64_BUDGET}.`,
    );
  }
  return budget;
}

export function stagehandBrowserConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): StagehandBrowserConfig {
  const browserbaseApiKey = nonEmpty(env.BROWSERBASE_API_KEY);
  const browserbaseProjectId = nonEmpty(env.BROWSERBASE_PROJECT_ID);
  const requestedBrowser = nonEmpty(env.STAGEHAND_BROWSER);
  if (requestedBrowser && requestedBrowser !== "local" && requestedBrowser !== "browserbase") {
    throw new StagehandMcpConfigError('STAGEHAND_BROWSER must be either "local" or "browserbase".');
  }

  const browserType = requestedBrowser ?? (browserbaseApiKey ? "browserbase" : "local");
  if (browserType === "browserbase" && !browserbaseApiKey) {
    throw new StagehandMcpConfigError(
      'BROWSERBASE_API_KEY is required when STAGEHAND_BROWSER="browserbase".',
    );
  }

  const explicitModelName = nonEmpty(env.STAGEHAND_MODEL_NAME);
  const explicitModelApiKey = nonEmpty(env.STAGEHAND_MODEL_API_KEY);
  if (explicitModelApiKey && !explicitModelName) {
    throw new StagehandMcpConfigError(
      "STAGEHAND_MODEL_NAME is required when STAGEHAND_MODEL_API_KEY is set.",
    );
  }

  const inferredGoogleKey = providerApiKey("google", env);
  const modelName =
    explicitModelName ?? (inferredGoogleKey ? "google/gemini-3.6-flash" : undefined);
  const modelProvider = modelName ? providerName(modelName) : undefined;
  const modelApiKey = explicitModelApiKey ?? providerApiKey(modelProvider, env);
  const parsed = StagehandClientCreateConfigSchema.safeParse({
    logging: { level: "off" },
    ...(modelName
      ? {
          model: {
            modelName,
            ...(modelApiKey ? { apiKey: modelApiKey } : {}),
            ...(modelProvider === "anthropic"
              ? { headers: { "anthropic-dangerous-direct-browser-access": "true" } }
              : {}),
          },
        }
      : {}),
  });
  if (!parsed.success) {
    throw new StagehandMcpConfigError(
      `Unsupported STAGEHAND_MODEL_NAME "${modelName}": ${parsed.error.issues[0]?.message ?? "invalid model configuration"}`,
    );
  }

  return {
    browser:
      browserType === "browserbase"
        ? {
            type: "browserbase",
            launchOptions: {
              apiKey: browserbaseApiKey!,
              ...(browserbaseProjectId ? { projectId: browserbaseProjectId } : {}),
            },
          }
        : { type: "local", launchOptions: localLaunchOptions(env) },
    stagehand: parsed.data,
    browserbaseApiKey,
  };
}

function localLaunchOptions(env: NodeJS.ProcessEnv): LocalBrowserLaunchOptions {
  const chromiumSandbox = boolean(env.STAGEHAND_CHROME_SANDBOX, "STAGEHAND_CHROME_SANDBOX");
  const extraArgs = list(nonEmpty(env.STAGEHAND_CHROME_ARGS));
  const executablePath = nonEmpty(env.STAGEHAND_CHROME_PATH);
  return {
    headless: boolean(env.STAGEHAND_HEADLESS, "STAGEHAND_HEADLESS") ?? false,
    ...(chromiumSandbox === undefined ? {} : { chromiumSandbox }),
    ...(executablePath ? { executablePath } : {}),
    ...(extraArgs.length > 0 ? { args: [...extraArgs] } : {}),
  };
}

type Flags = {
  get(name: string): string | undefined;
  getAll(name: string): string[];
};

/** Supports both `--flag value` and `--flag=value`, repeated flags included. */
function parseFlags(argv: readonly string[]): Flags {
  const values = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) continue;
    const separator = token.indexOf("=");
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);
    let value: string | undefined;
    if (separator !== -1) {
      value = token.slice(separator + 1);
    } else if (argv[index + 1] !== undefined && !argv[index + 1]!.startsWith("--")) {
      value = argv[index + 1];
      index += 1;
    }
    if (value === undefined) continue;
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  return {
    get: (name) => values.get(name)?.at(-1),
    getAll: (name) => values.get(name) ?? [],
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function list(value: string | undefined): readonly string[] {
  return value === undefined ? [] : value.split(",").flatMap((entry) => nonEmpty(entry) ?? []);
}

function optionalList(
  flagValues: readonly string[],
  envValue: string | undefined,
): readonly string[] | undefined {
  const merged = [...flagValues.flatMap((value) => list(value)), ...list(envValue)];
  return merged.length === 0 ? undefined : merged;
}

function integer(value: string | undefined, source: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new StagehandMcpConfigError(`${source} must be a non-negative integer.`);
  }
  return parsed;
}

function boolean(value: string | undefined, source: string): boolean | undefined {
  const normalized = nonEmpty(value)?.toLowerCase();
  if (normalized === undefined) return undefined;
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  throw new StagehandMcpConfigError(`${source} must be a boolean.`);
}

function providerName(modelName: string): string {
  return modelName.split("/", 1)[0] ?? "";
}

function providerApiKey(provider: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  switch (provider) {
    case "google":
      return (
        nonEmpty(env.GOOGLE_GENERATIVE_AI_API_KEY) ??
        nonEmpty(env.GEMINI_API_KEY) ??
        nonEmpty(env.GOOGLE_API_KEY)
      );
    case "openai":
      return nonEmpty(env.OPENAI_API_KEY);
    case "anthropic":
      return nonEmpty(env.ANTHROPIC_API_KEY);
    case "groq":
      return nonEmpty(env.GROQ_API_KEY);
    case "cerebras":
      return nonEmpty(env.CEREBRAS_API_KEY);
    default:
      return undefined;
  }
}
