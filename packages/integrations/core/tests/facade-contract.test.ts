import { describe, expect, it } from "vitest";
import {
  browserSessionLostError,
  CodeModeRunInputSchema,
  DEFAULT_ARTIFACT_DIRECTORY,
  FACADE_AGENT_INSTRUCTIONS,
  FACADE_LEGACY_TOOLS,
  FACADE_TOOLS,
  FACADE_TOOLS_EXPLICIT_SNAPSHOT,
  facadeSurfaceFromArgs,
  facadeToolsFor,
  facadeToolsForSurface,
  LEGACY_FACADE_AGENT_INSTRUCTIONS,
  NAVIGATED_SNAPSHOT_ERROR,
  NO_HYDRATED_SNAPSHOT_ERROR,
  STALE_SNAPSHOT_ID_ERROR,
  explicitSnapshotActionsEnabled,
  facadeAgentInstructions,
  screenshotArtifactWriteError,
  staleSnapshotIdError,
} from "../src/facade/contract.js";
import { StagehandFacadeConfigError, stagehandFacadeConfigFromEnv } from "../src/facade/config.js";

describe("Stagehand facade contract", () => {
  it("defaults local browser launches to headless mode", () => {
    expect(stagehandFacadeConfigFromEnv({}).browser).toStrictEqual({
      type: "local",
      launchOptions: { headless: true },
    });
  });

  it("lets local browser launches opt into headed mode", () => {
    expect(stagehandFacadeConfigFromEnv({ STAGEHAND_HEADLESS: "false" }).browser).toStrictEqual({
      type: "local",
      launchOptions: { headless: false },
    });
    expect(() => stagehandFacadeConfigFromEnv({ STAGEHAND_HEADLESS: "maybe" })).toThrow(
      /STAGEHAND_HEADLESS must be a boolean/,
    );
  });

  it("reads STAGEHAND_FACADE_QUIET_WAIT, off by default", () => {
    expect(stagehandFacadeConfigFromEnv({}).quietWait).toBe(false);
    for (const on of ["1", "true", "YES", " on "]) {
      expect(stagehandFacadeConfigFromEnv({ STAGEHAND_FACADE_QUIET_WAIT: on }).quietWait).toBe(
        true,
      );
    }
    for (const off of ["", "0", "false", "off"]) {
      expect(stagehandFacadeConfigFromEnv({ STAGEHAND_FACADE_QUIET_WAIT: off }).quietWait).toBe(
        false,
      );
    }
    expect(() => stagehandFacadeConfigFromEnv({ STAGEHAND_FACADE_QUIET_WAIT: "maybe" })).toThrow(
      new StagehandFacadeConfigError(
        'STAGEHAND_FACADE_QUIET_WAIT must be a boolean (got "maybe").',
      ),
    );
  });

  it("reads STAGEHAND_FACADE_ARTIFACT_ROOT only when it is set", () => {
    expect(stagehandFacadeConfigFromEnv({})).not.toHaveProperty("artifactRoot");
    expect(stagehandFacadeConfigFromEnv({ STAGEHAND_FACADE_ARTIFACT_ROOT: " out " })).toMatchObject(
      { artifactRoot: "out" },
    );
    expect(
      stagehandFacadeConfigFromEnv({ STAGEHAND_FACADE_ARTIFACT_ROOT: "  " }),
    ).not.toHaveProperty("artifactRoot");
  });

  it("ignores malformed Browserbase-only options in local mode", () => {
    expect(
      stagehandFacadeConfigFromEnv({
        STAGEHAND_BROWSER: "local",
        STAGEHAND_BROWSERBASE_SESSION_TIMEOUT_SECONDS: "invalid",
        STAGEHAND_BROWSERBASE_PROXIES: "invalid",
        STAGEHAND_BROWSERBASE_VERIFIED: "invalid",
      }).browser.type,
    ).toBe("local");
  });

  it("creates Browserbase sessions with an explicit timeout and keep-alive", () => {
    const env = { BROWSERBASE_API_KEY: "bb-key", BROWSERBASE_PROJECT_ID: "proj" };
    expect(stagehandFacadeConfigFromEnv(env).browser).toStrictEqual({
      type: "browserbase",
      launchOptions: { apiKey: "bb-key", projectId: "proj", timeout: 3600, keepAlive: true },
    });
    expect(
      stagehandFacadeConfigFromEnv({
        ...env,
        STAGEHAND_BROWSERBASE_SESSION_TIMEOUT_SECONDS: "21600",
      }).browser.launchOptions,
    ).toMatchObject({ timeout: 21_600 });
    for (const invalid of ["0", "1", "59", "-1", "90.5", "soon", "21601"]) {
      expect(() =>
        stagehandFacadeConfigFromEnv({
          ...env,
          STAGEHAND_BROWSERBASE_SESSION_TIMEOUT_SECONDS: invalid,
        }),
      ).toThrow(StagehandFacadeConfigError);
    }
  });

  it("ignores the local headless setting for Browserbase", () => {
    const env = { BROWSERBASE_API_KEY: "bb-key" };
    expect(stagehandFacadeConfigFromEnv({ ...env, STAGEHAND_HEADLESS: "invalid" }).browser).toEqual(
      stagehandFacadeConfigFromEnv(env).browser,
    );
  });

  it("passes proxies/verified through to the Browserbase session when configured", () => {
    const env = { BROWSERBASE_API_KEY: "bb-key" };
    expect(stagehandFacadeConfigFromEnv(env).browser.launchOptions).not.toHaveProperty("proxies");
    expect(
      stagehandFacadeConfigFromEnv({
        ...env,
        STAGEHAND_BROWSERBASE_PROXIES: "1",
        STAGEHAND_BROWSERBASE_VERIFIED: "true",
      }).browser.launchOptions,
    ).toMatchObject({ proxies: true, browserSettings: { verified: true } });
    expect(
      stagehandFacadeConfigFromEnv({ ...env, STAGEHAND_BROWSERBASE_PROXIES: "off" }).browser
        .launchOptions,
    ).toMatchObject({ proxies: false });
    expect(() =>
      stagehandFacadeConfigFromEnv({ ...env, STAGEHAND_BROWSERBASE_VERIFIED: "maybe" }),
    ).toThrow(/STAGEHAND_BROWSERBASE_VERIFIED must be a boolean/);
  });

  it("uses a host-provided extension id instead of uploading per session", () => {
    const env = { BROWSERBASE_API_KEY: "bb-key" };
    expect(stagehandFacadeConfigFromEnv(env).browser.launchOptions).not.toHaveProperty(
      "extensionId",
    );
    expect(
      stagehandFacadeConfigFromEnv({ ...env, STAGEHAND_BROWSERBASE_EXTENSION_ID: " ext_shared " })
        .browser.launchOptions,
    ).toMatchObject({ extensionId: "ext_shared" });
  });

  it("adds snapshot/screenshot routing guidance only when EXPLICIT_SNAPSHOT_ACTIONS is on", () => {
    expect(explicitSnapshotActionsEnabled({})).toBe(false);
    expect(explicitSnapshotActionsEnabled({ EXPLICIT_SNAPSHOT_ACTIONS: "1" })).toBe(true);
    expect(facadeAgentInstructions({})).toBe(FACADE_AGENT_INSTRUCTIONS);
    const explicit = facadeAgentInstructions({ EXPLICIT_SNAPSHOT_ACTIONS: "1" });
    expect(explicit.startsWith(FACADE_AGENT_INSTRUCTIONS)).toBe(true);
    expect(explicit).toContain("act by snapshot ID");
    expect(explicit).toContain("Call screenshot before declaring success");
    expect(facadeToolsFor("playwright", {})).toBe(FACADE_TOOLS);
    const tools = facadeToolsFor("playwright", { EXPLICIT_SNAPSHOT_ACTIONS: "true" });
    expect(tools.map((t) => t.name)).toEqual(["run", "snapshot", "screenshot"]);
    expect(tools[0].description).toContain('Prefer "actions" with snapshot IDs');
    expect(tools[1].description).toContain("before acting by ID");
    expect(tools[2].description).toContain("before reporting done");
    expect(tools.map((t) => t.inputSchema)).toEqual(FACADE_TOOLS.map((t) => t.inputSchema));
    expect(facadeToolsFor("legacy", { EXPLICIT_SNAPSHOT_ACTIONS: "1" })).toBe(FACADE_LEGACY_TOOLS);
  });

  it("pins the three tool names and descriptions", () => {
    expect(FACADE_TOOLS.map((tool) => tool.name)).toStrictEqual(["run", "snapshot", "screenshot"]);
    expect(FACADE_TOOLS[0].description).toContain("Browse and automate websites");
    expect(FACADE_TOOLS[0].description).toContain('await page.goto("https://example.com")');
    expect(FACADE_TOOLS[0].description).toContain("no separate navigate or start tool");
    expect(FACADE_TOOLS[0].description).toContain('"op" (never "kind")');
    expect(FACADE_TOOLS[0].description).toContain('"id" (never "ref")');
    expect(FACADE_TOOLS[0].description).toContain('{"actions":[{"op":"click","id":"1-42"}]}');
    expect(FACADE_TOOLS[0].description).toContain(
      '{"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}',
    );
    expect(FACADE_TOOLS[0].description).toContain(
      '{"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}',
    );
    expect(FACADE_TOOLS[2].description).toContain('{"type":"jpeg","quality":40,"fullPage":false}');
  });

  it("tells the agent where page.screenshot({ path }) files land", () => {
    for (const tool of [
      FACADE_TOOLS[0],
      FACADE_LEGACY_TOOLS[0],
      FACADE_TOOLS_EXPLICIT_SNAPSHOT[0],
    ]) {
      expect(tool.description).toContain(
        `page.screenshot({ path }) saves a .png, .jpg or .jpeg file relative to the host's artifact directory (./${DEFAULT_ARTIFACT_DIRECTORY} under`,
      );
    }
  });

  it("advertises the Playwright idiom and no Stagehand AI methods", () => {
    expect(FACADE_TOOLS[0].description).toContain("page, context, and browser in scope");
    expect(FACADE_TOOLS[0].description).toContain("Playwright-shaped API");
    expect(FACADE_AGENT_INSTRUCTIONS).toContain("Playwright page, context, and browser");
    expect(FACADE_AGENT_INSTRUCTIONS).toContain("page.getByRole(");
    for (const text of [FACADE_TOOLS[0].description, FACADE_AGENT_INSTRUCTIONS]) {
      expect(text).not.toMatch(/\b(act|extract|observe)\(/u);
      expect(text).not.toContain("stagehand.");
    }
  });

  it("keeps the legacy surface byte-identical except for the run description", () => {
    expect(FACADE_LEGACY_TOOLS.map((tool) => tool.name)).toStrictEqual([
      "run",
      "snapshot",
      "screenshot",
    ]);
    expect(FACADE_LEGACY_TOOLS[0].description).toBe(
      'Browse and automate websites in the persistent Stagehand browser. Navigate with JavaScript such as await page.goto("https://example.com"); there is no separate navigate or start tool. page.screenshot({ path }) saves a .png, .jpg or .jpeg file relative to the host\'s artifact directory (./stagehand-artifacts under the host\'s working directory unless the host configures another). Execute either a JavaScript workflow against the Stagehand Playwright facade or a batch of actions using IDs from the latest snapshot. Provide exactly one of code or actions. Each action must use "op" (never "kind") and "id" (never "ref"). Copy the bracketed snapshot ID as a string. Examples: {"actions":[{"op":"click","id":"1-42"}]}, {"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}, {"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}.',
    );
    expect(FACADE_LEGACY_TOOLS[0].inputSchema).toBe(FACADE_TOOLS[0].inputSchema);
    expect(FACADE_LEGACY_TOOLS[1]).toBe(FACADE_TOOLS[1]);
    expect(FACADE_LEGACY_TOOLS[2]).toBe(FACADE_TOOLS[2]);
    expect(LEGACY_FACADE_AGENT_INSTRUCTIONS).toContain(
      "Use snapshot actions for simple interactions",
    );
    expect(LEGACY_FACADE_AGENT_INSTRUCTIONS).not.toBe(FACADE_AGENT_INSTRUCTIONS);
  });

  it("selects the surface from --surface", () => {
    expect(facadeSurfaceFromArgs([])).toBe("playwright");
    expect(facadeSurfaceFromArgs(["--max-screenshot-base64-bytes=4096"])).toBe("playwright");
    expect(facadeSurfaceFromArgs(["--surface=legacy"])).toBe("legacy");
    expect(facadeSurfaceFromArgs(["--surface=playwright"])).toBe("playwright");
    expect(() => facadeSurfaceFromArgs(["--surface=codemode"])).toThrow("--surface=");
    expect(facadeToolsForSurface("legacy")).toBe(FACADE_LEGACY_TOOLS);
    expect(facadeToolsForSurface("playwright")).toBe(FACADE_TOOLS);
  });

  it("pins snapshot error punctuation", () => {
    expect(NO_HYDRATED_SNAPSHOT_ERROR).toBe(
      "No hydrated snapshot exists for the active page; call snapshot first.",
    );
    expect(NAVIGATED_SNAPSHOT_ERROR).toBe(
      "The active page navigated after its snapshot; call snapshot again.",
    );
    expect(STALE_SNAPSHOT_ID_ERROR).toBe(
      'Snapshot ID "${id}" is stale or not actionable; call snapshot again.',
    );
  });

  it("inserts facade error values literally", () => {
    const value = "$'$`$&$$";

    expect(staleSnapshotIdError(value)).toBe(
      `Snapshot ID "${value}" is stale or not actionable; call snapshot again.`,
    );
    expect(screenshotArtifactWriteError(value)).toBe(
      `Screenshot artifact could not be written (${value}).`,
    );
    expect(browserSessionLostError(value)).toBe(
      `Browser session lost (${value}). The task cannot continue; report your final result now.`,
    );
  });

  it("pins the run JSON schema", () => {
    const runSchema = FACADE_TOOLS[0].inputSchema;
    expect(Object.keys(runSchema.properties)).toStrictEqual(["code", "actions"]);
    // Deliberate deviation from the reference: no top-level oneOf — AI-SDK
    // based MCP clients reject it. Exclusivity is enforced at runtime by
    // CodeModeRunInputSchema instead (asserted below).
    expect("oneOf" in runSchema).toBe(false);
    expect(runSchema.additionalProperties).toBe(false);
    expect(CodeModeRunInputSchema.safeParse({ code: "return 1;" }).success).toBe(true);
    expect(CodeModeRunInputSchema.safeParse({}).success).toBe(false);
    expect(
      CodeModeRunInputSchema.safeParse({
        code: "return 1;",
        actions: [{ op: "click", id: "1-1" }],
      }).success,
    ).toBe(false);

    const actions = runSchema.properties.actions.items.oneOf;
    expect(actions.map((action) => Object.keys(action.properties))).toStrictEqual([
      ["op", "id"],
      ["op", "id"],
      ["op", "id", "value"],
      ["op", "id", "text", "delay"],
      ["op", "id", "key"],
      ["op", "id", "values"],
    ]);
    expect(actions.map((action) => action.required)).toStrictEqual([
      ["op", "id"],
      ["op", "id"],
      ["op", "id", "value"],
      ["op", "id", "text"],
      ["op", "id", "key"],
      ["op", "id", "values"],
    ]);
    expect(actions.every((action) => action.additionalProperties === false)).toBe(true);
    expect(actions[0].properties.op.description).toContain('never use a "kind" field');
    expect(actions[0].properties.id.description).toContain('never use "ref"');
  });

  it("pins snapshot and screenshot JSON schema properties", () => {
    expect(Object.keys(FACADE_TOOLS[1].inputSchema.properties)).toStrictEqual(["includeIframes"]);
    expect(Object.keys(FACADE_TOOLS[2].inputSchema.properties)).toStrictEqual([
      "fullPage",
      "type",
      "quality",
    ]);
    expect(FACADE_TOOLS[1].inputSchema.additionalProperties).toBe(false);
    expect(FACADE_TOOLS[2].inputSchema.additionalProperties).toBe(false);
  });

  it("requires exactly one of code or actions", () => {
    expect(CodeModeRunInputSchema.safeParse({ code: "return 1" }).success).toBe(true);
    expect(
      CodeModeRunInputSchema.safeParse({ actions: [{ op: "click", id: "1-42" }] }).success,
    ).toBe(true);
    expect(CodeModeRunInputSchema.safeParse({}).success).toBe(false);
    expect(
      CodeModeRunInputSchema.safeParse({
        code: "return 1",
        actions: [{ op: "click", id: "1-42" }],
      }).success,
    ).toBe(false);
  });
});
