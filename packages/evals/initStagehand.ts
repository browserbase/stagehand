import {
  Stagehand,
  browserbase,
  localBrowser,
  type Page,
  type StagehandClientLoggingConfig,
  type StagehandCreateOptions,
} from "@browserbasehq/stagehand";
import type { EvalLogger } from "./logger.js";
import { launchRunnerProvidedBrowserbaseChrome } from "./core/targets/browserbase.js";
import { onceAsync, registerActiveRunCleanup } from "./framework/activeRunCleanup.js";
import { EVAL_SYSTEM_PROMPT } from "./framework/evalSystemPrompt.js";
import { resolveKey } from "./tui/welcomeStatus.js";

export type InitStagehandArgs = {
  logger: EvalLogger;
  modelName: string;
  /** A decision model answers prompt locators, & cannot run `act`, `extract` or `observe`. */
  modelRole?: "language" | "decision";
  environment: "LOCAL" | "BROWSERBASE";
};

export type StagehandInitResult = {
  stagehand: Stagehand;
  page: Page;
  sessionUrl: string;
  debugUrl: string;
  cleanup: () => Promise<void>;
};

const PROVIDER_API_KEY_ENV: Record<string, string[]> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  "typesafe-ai": ["TYPESAFE_AI_API_KEY"],
};

type StagehandLogEvent = Parameters<NonNullable<StagehandClientLoggingConfig["onLog"]>>[0];

function createStagehandOnLog(logger: EvalLogger): (event: StagehandLogEvent) => void {
  return (event) => {
    // Debug lines are dropped rather than bridged: bridging them produces
    // ~18MB Braintrust payloads that the API rejects.
    if (event.level === "debug") return;

    const level = event.level === "error" ? 0 : event.level === "warn" ? 1 : 2;
    const auxiliary =
      Object.keys(event.data).length > 0
        ? {
            data: { value: JSON.stringify(event.data), type: "object" as const },
          }
        : undefined;

    logger.log({
      category: "stagehand-sdk",
      message: event.message,
      level,
      ...(auxiliary ? { auxiliary } : {}),
    });
  };
}

let decisionsBridgeSetByEvals = false;

const DECISION_MODEL_API_KEY_ENV: Record<string, string[]> = {
  "typesafe-ai": ["TYPESAFE_API_KEY"],
  openai: PROVIDER_API_KEY_ENV.openai!,
  google: PROVIDER_API_KEY_ENV.google!,
  anthropic: PROVIDER_API_KEY_ENV.anthropic!,
};

export async function initStagehand({
  logger,
  modelName,
  modelRole = "language",
  environment,
}: InitStagehandArgs): Promise<StagehandInitResult> {
  const provider = modelName.includes("/") ? modelName.split("/")[0].toLowerCase() : undefined;
  const keyEnvVars = provider ? (PROVIDER_API_KEY_ENV[provider] ?? []) : [];
  const apiKey = keyEnvVars.map((name) => resolveKey(name).value).find(Boolean);
  if (!apiKey) {
    throw new Error(
      `Stagehand init: no API key found for model "${modelName}". ` +
        `Stagehand requires an explicit model API key ` +
        `(checked: ${keyEnvVars.join(", ") || "no known provider prefix"}).`,
    );
  }

  let experimentalDecisions: Record<string, unknown> | undefined;
  if (process.env.EVAL_DECISIONS !== "1" && process.env.EVAL_DECISIONS_INSTRUMENT === "1") {
    experimentalDecisions = { enabled: false };
  }
  if (process.env.EVAL_DECISIONS === "1") {
    const actConfidence = Number(process.env.EVAL_DECISIONS_CONFIDENCE);
    experimentalDecisions = {
      ...(Number.isFinite(actConfidence) && process.env.EVAL_DECISIONS_CONFIDENCE
        ? { actConfidence }
        : {}),
      ...(process.env.EVAL_DECISIONS_VERIFY === "0"
        ? { verify: "off" }
        : process.env.EVAL_DECISIONS_VERIFY === "full"
          ? { verify: "full" }
          : {}),
      ...(process.env.EVAL_DECISIONS_LLM_FALLBACK === "0" ? { llmFallback: false } : {}),
      ...(process.env.EVAL_DECISIONS_ARG_LLM === "0" ? { argumentLlm: false } : {}),
      ...(process.env.EVAL_DECISIONS_OBSERVE === "1" ? { observe: true } : {}),
      ...(process.env.EVAL_DECISIONS_TOOLS === "1" ? { tools: true } : {}),
      ...(process.env.EVAL_DECISIONS_EXTRACT === "pick" ||
      process.env.EVAL_DECISIONS_EXTRACT === "judge"
        ? { extract: process.env.EVAL_DECISIONS_EXTRACT }
        : {}),
      ...(process.env.EVAL_DECISIONS_CACHE_CHECK === "1" ? { cacheCheck: true } : {}),
      ...(process.env.EVAL_DECISIONS_RETRY === "1" ? { retryNoEffect: true } : {}),
      ...(process.env.EVAL_DECISIONS_FOCUS === "1" ? { focusFallback: true } : {}),
    };
  }

  const decisionModelName =
    process.env.EVAL_DECISION_MODEL ??
    (process.env.EVAL_DECISIONS === "1" ? "typesafe-ai/jev-latest" : undefined);
  let decisionModel: StagehandCreateOptions["decisionModel"];
  if (decisionModelName) {
    const keyNames = DECISION_MODEL_API_KEY_ENV[decisionModelName.split("/")[0]!] ?? [];
    const decisionApiKey = keyNames.map((name) => resolveKey(name).value).find(Boolean);
    if (!decisionApiKey) {
      throw new Error(
        `Stagehand init: decision model "${decisionModelName}" requires ${keyNames.join(" or ") || "a supported provider prefix"}`,
      );
    }
    decisionModel = { modelName: decisionModelName, apiKey: decisionApiKey } as NonNullable<
      StagehandCreateOptions["decisionModel"]
    >;
  }

  if (experimentalDecisions) {
    process.env.STAGEHAND_EXPERIMENTAL_DECISIONS = JSON.stringify(experimentalDecisions);
    decisionsBridgeSetByEvals = true;
  } else if (decisionsBridgeSetByEvals) {
    delete process.env.STAGEHAND_EXPERIMENTAL_DECISIONS;
    decisionsBridgeSetByEvals = false;
  }

  let browser;
  let sessionUrl = "";
  let debugUrl = "";
  let endSession: () => Promise<void> = async () => {};
  if (environment === "BROWSERBASE") {
    const browserbaseApiKey =
      resolveKey("BROWSERBASE_API_KEY").value || resolveKey("BB_API_KEY").value;
    if (!browserbaseApiKey) {
      throw new Error(
        "Stagehand init: BROWSERBASE_API_KEY or BB_API_KEY is required for BROWSERBASE runs",
      );
    }
    const session = await launchRunnerProvidedBrowserbaseChrome();
    sessionUrl = session.sessionUrl;
    debugUrl = session.debugUrl ?? "";
    endSession = session.cleanup;
    try {
      browser = await browserbase.connect({
        apiKey: browserbaseApiKey,
        sessionId: session.sessionId,
      });
    } catch (error) {
      await endSession().catch(() => {});
      throw error;
    }
  } else {
    browser = await localBrowser.launch({ headless: false });
  }

  let stagehand: Stagehand | undefined;
  const cleanupOwnedResources = onceAsync(async () => {
    await stagehand?.close().catch(() => {});
    await browser.close().catch(() => {});
    await endSession().catch(() => {});
  });
  const unregisterCleanup = registerActiveRunCleanup(cleanupOwnedResources);
  const cleanup = async (): Promise<void> => {
    await cleanupOwnedResources();
    unregisterCleanup();
  };

  try {
    stagehand = await Stagehand.create({
      browser,
      ...(modelRole === "decision"
        ? {
            decisionModel: { modelName, apiKey } as NonNullable<
              StagehandCreateOptions["decisionModel"]
            >,
          }
        : {
            systemPrompt: EVAL_SYSTEM_PROMPT,
            selfHeal: true,
            model: { modelName, apiKey } as NonNullable<StagehandCreateOptions["model"]>,
          }),
      logging: { onLog: createStagehandOnLog(logger) },
      ...(decisionModel ? { decisionModel } : {}),
    });
  } catch (error) {
    await cleanup();
    throw error;
  }

  let page: Page | null;
  try {
    page = await stagehand.browser.context.activePage();
    if (!page) {
      throw new Error("Stagehand init: Stagehand initialized without an active page");
    }
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    stagehand,
    page,
    sessionUrl,
    debugUrl,
    cleanup,
  };
}
