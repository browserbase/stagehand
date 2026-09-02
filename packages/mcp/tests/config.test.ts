import { describe, expect, it } from "vitest";
import {
  stagehandBrowserConfigFromEnv,
  stagehandMcpConfigFromEnv,
  StagehandMcpConfigError,
} from "../src/config.js";

describe("stagehandMcpConfigFromEnv", () => {
  it("defaults to stdio on a loopback port with no auth", () => {
    const config = stagehandMcpConfigFromEnv({}, []);
    expect(config).toMatchObject({
      transport: "stdio",
      host: "127.0.0.1",
      port: 8931,
      authTokens: [],
      allowedOrigins: undefined,
      allowedHosts: undefined,
      maxScreenshotBase64Bytes: undefined,
    });
  });

  it("reads PORT so platforms that assign one work unconfigured", () => {
    expect(stagehandMcpConfigFromEnv({ PORT: "3000" }, []).port).toBe(3000);
  });

  it("lets flags override the environment", () => {
    const config = stagehandMcpConfigFromEnv({ STAGEHAND_MCP_TRANSPORT: "stdio", PORT: "3000" }, [
      "--transport",
      "http",
      "--port=9000",
      "--host",
      "0.0.0.0",
    ]);
    expect(config).toMatchObject({ transport: "http", port: 9000, host: "0.0.0.0" });
  });

  it("accumulates repeated and comma-separated origin allowlists", () => {
    const config = stagehandMcpConfigFromEnv(
      { STAGEHAND_MCP_ALLOWED_ORIGINS: "https://c.example" },
      ["--allowed-origin", "https://a.example,https://b.example"],
    );
    expect(config.allowedOrigins).toStrictEqual([
      "https://a.example",
      "https://b.example",
      "https://c.example",
    ]);
  });

  it("splits multiple bearer tokens so credentials can be rotated", () => {
    const config = stagehandMcpConfigFromEnv({ STAGEHAND_MCP_AUTH_TOKEN: "old , new" }, []);
    expect(config.authTokens).toStrictEqual(["old", "new"]);
  });

  it("rejects an unknown transport", () => {
    expect(() => stagehandMcpConfigFromEnv({}, ["--transport", "grpc"])).toThrow(
      StagehandMcpConfigError,
    );
  });

  it("rejects a screenshot budget below the viewport-JPEG floor", () => {
    expect(() => stagehandMcpConfigFromEnv({}, ["--max-screenshot-base64-bytes", "512"])).toThrow(
      /at least 1024/u,
    );
    expect(
      stagehandMcpConfigFromEnv({}, ["--max-screenshot-base64-bytes", "2048"])
        .maxScreenshotBase64Bytes,
    ).toBe(2048);
  });

  it("rejects a non-numeric port", () => {
    expect(() => stagehandMcpConfigFromEnv({}, ["--port", "http"])).toThrow(
      /non-negative integer/u,
    );
  });
});

describe("stagehandBrowserConfigFromEnv", () => {
  it("launches a headed local browser by default", () => {
    expect(stagehandBrowserConfigFromEnv({}).browser).toStrictEqual({
      type: "local",
      launchOptions: { headless: false },
    });
  });

  it("applies the container-friendly local overrides", () => {
    expect(
      stagehandBrowserConfigFromEnv({
        STAGEHAND_HEADLESS: "true",
        STAGEHAND_CHROME_SANDBOX: "false",
        STAGEHAND_CHROME_PATH: "/usr/bin/chromium",
        STAGEHAND_CHROME_ARGS: "--disable-dev-shm-usage,--disable-gpu",
      }).browser,
    ).toStrictEqual({
      type: "local",
      launchOptions: {
        headless: true,
        chromiumSandbox: false,
        executablePath: "/usr/bin/chromium",
        args: ["--disable-dev-shm-usage", "--disable-gpu"],
      },
    });
  });

  it("prefers Browserbase when an API key is present", () => {
    expect(
      stagehandBrowserConfigFromEnv({
        BROWSERBASE_API_KEY: "bb_live_key",
        BROWSERBASE_PROJECT_ID: "project",
      }).browser,
    ).toStrictEqual({
      type: "browserbase",
      launchOptions: { apiKey: "bb_live_key", projectId: "project" },
    });
  });

  it("requires an API key when Browserbase is requested explicitly", () => {
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_BROWSER: "browserbase" })).toThrow(
      /BROWSERBASE_API_KEY is required/u,
    );
  });

  it("rejects an unknown browser and a bad boolean", () => {
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_BROWSER: "firefox" })).toThrow(
      StagehandMcpConfigError,
    );
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_HEADLESS: "maybe" })).toThrow(
      /must be a boolean/u,
    );
  });

  it("requires a model name whenever a model key is supplied", () => {
    expect(() => stagehandBrowserConfigFromEnv({ STAGEHAND_MODEL_API_KEY: "key" })).toThrow(
      /STAGEHAND_MODEL_NAME is required/u,
    );
  });
});
