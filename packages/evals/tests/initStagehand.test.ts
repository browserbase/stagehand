import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupActiveRunResources } from "../framework/activeRunCleanup.js";
import { EVAL_SYSTEM_PROMPT } from "../framework/evalSystemPrompt.js";
import { initStagehand } from "../initStagehand.js";
import type { EvalLogger } from "../logger.js";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  connectBrowserbase: vi.fn(),
  launchLocal: vi.fn(),
  launchRemote: vi.fn(),
  resolveKey: vi.fn(),
}));

vi.mock("@browserbasehq/stagehand", () => ({
  Stagehand: { create: mocks.create },
  browserbase: { connect: mocks.connectBrowserbase },
  localBrowser: { launch: mocks.launchLocal },
}));
vi.mock("../core/targets/browserbase.js", () => ({
  launchRunnerProvidedBrowserbaseChrome: mocks.launchRemote,
}));
vi.mock("../tui/welcomeStatus.js", () => ({ resolveKey: mocks.resolveKey }));

describe("native Stagehand evaluation initialization", () => {
  const page = { id: "test-page" };
  const browser = { close: vi.fn() };
  const stagehand = {
    close: vi.fn(),
    browser: { context: { activePage: vi.fn() } },
  };
  const releaseSession = vi.fn();
  const logger = { log: vi.fn() } as unknown as EvalLogger;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.resolveKey.mockImplementation((name: string) => ({
      value:
        name === "OPENAI_API_KEY"
          ? "test-model-key"
          : name === "BROWSERBASE_API_KEY"
            ? "test-browser-key"
            : "",
      source: "process-env",
    }));
    mocks.launchLocal.mockResolvedValue(browser);
    mocks.connectBrowserbase.mockResolvedValue(browser);
    mocks.launchRemote.mockResolvedValue({
      sessionId: "test-session",
      sessionUrl: "https://browserbase.test/sessions/test-session",
      debugUrl: "https://browserbase.test/debug/test-session",
      cleanup: releaseSession,
    });
    mocks.create.mockResolvedValue(stagehand);
    stagehand.browser.context.activePage.mockResolvedValue(page);
    stagehand.close.mockResolvedValue(undefined);
    browser.close.mockResolvedValue(undefined);
    releaseSession.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await cleanupActiveRunResources();
  });

  it.each(["LOCAL", "BROWSERBASE"] as const)(
    "passes the shared system prompt through %s initialization and preserves cleanup",
    async (environment) => {
      const result = await initStagehand({
        logger,
        modelName: "openai/gpt-6-astra",
        environment,
      });

      expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
        browser,
        selfHeal: true,
        model: { modelName: "openai/gpt-6-astra", apiKey: "test-model-key" },
        systemPrompt: EVAL_SYSTEM_PROMPT,
        logging: { onLog: expect.any(Function) },
      });
      expect(result.stagehand).toBe(stagehand);
      expect(result.page).toBe(page);
      expect(stagehand.browser.context.activePage).toHaveBeenCalledOnce();
      if (environment === "LOCAL") {
        expect(mocks.launchLocal).toHaveBeenCalledExactlyOnceWith({ headless: false });
        expect(mocks.launchRemote).not.toHaveBeenCalled();
        expect(mocks.connectBrowserbase).not.toHaveBeenCalled();
        expect(result.sessionUrl).toBe("");
        expect(result.debugUrl).toBe("");
      } else {
        expect(mocks.launchLocal).not.toHaveBeenCalled();
        expect(mocks.launchRemote).toHaveBeenCalledOnce();
        expect(mocks.connectBrowserbase).toHaveBeenCalledExactlyOnceWith({
          apiKey: "test-browser-key",
          sessionId: "test-session",
        });
        expect(result.sessionUrl).toBe("https://browserbase.test/sessions/test-session");
        expect(result.debugUrl).toBe("https://browserbase.test/debug/test-session");
      }

      await result.cleanup();
      await result.cleanup();
      await cleanupActiveRunResources();
      expect(stagehand.close).toHaveBeenCalledOnce();
      expect(browser.close).toHaveBeenCalledOnce();
      expect(releaseSession).toHaveBeenCalledTimes(environment === "BROWSERBASE" ? 1 : 0);
    },
  );

  it.each([false, true])(
    "releases the remote session after create failure even if browser close fails (%s)",
    async (closeFails) => {
      if (closeFails) browser.close.mockRejectedValue(new Error("close failed"));
      const error = new Error("synthetic initialization failure");
      mocks.create.mockRejectedValue(error);

      await expect(
        initStagehand({ logger, modelName: "openai/gpt-6-astra", environment: "BROWSERBASE" }),
      ).rejects.toBe(error);

      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({ systemPrompt: EVAL_SYSTEM_PROMPT }),
      );
      expect(browser.close).toHaveBeenCalledOnce();
      expect(releaseSession).toHaveBeenCalledOnce();
      expect(stagehand.close).not.toHaveBeenCalled();
      expect(stagehand.browser.context.activePage).not.toHaveBeenCalled();
    },
  );

  describe("EVAL_DECISIONS decision model", () => {
    const keys: Record<string, string> = {
      OPENAI_API_KEY: "test-model-key",
      TYPESAFE_API_KEY: "test-typesafe-key",
    };
    const init = () =>
      initStagehand({ logger, modelName: "openai/gpt-6-astra", environment: "LOCAL" });
    const sentModel = async () => {
      mocks.create.mockResolvedValue({
        ...stagehand,
        act: vi.fn(),
        experimentalDecisions: { act: vi.fn() },
      });
      await init();
      return mocks.create.mock.calls[0][0].decisionModel as Record<string, unknown> | undefined;
    };

    beforeEach(() => {
      mocks.resolveKey.mockImplementation((name: string) => ({
        value: keys[name] ?? "",
        source: "process-env",
      }));
      vi.stubEnv("EVAL_DECISIONS", "1");
      vi.stubEnv("EVAL_DECISION_MODEL", undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      delete process.env.STAGEHAND_EXPERIMENTAL_DECISIONS;
    });

    it("defaults to TypeSafe Jev", async () => {
      expect(await sentModel()).toEqual({
        modelName: "typesafe-ai/jev-latest",
        apiKey: "test-typesafe-key",
      });
    });

    it("sends the named model its provider's key", async () => {
      vi.stubEnv("EVAL_DECISION_MODEL", "openai/gpt-6-luna");
      expect(await sentModel()).toEqual({
        modelName: "openai/gpt-6-luna",
        apiKey: "test-model-key",
      });
    });

    it("names the key a model is missing, before anything is launched", async () => {
      vi.stubEnv("EVAL_DECISION_MODEL", "google/gemini-3.8-flash");
      await expect(init()).rejects.toThrow(
        'decision model "google/gemini-3.8-flash" requires GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY',
      );
      expect(mocks.launchLocal).not.toHaveBeenCalled();
    });

    it("rejects a provider prefix it has no key for", async () => {
      vi.stubEnv("EVAL_DECISION_MODEL", "nope/model");
      await expect(init()).rejects.toThrow("requires a supported provider prefix");
      expect(mocks.launchLocal).not.toHaveBeenCalled();
    });
  });
});
