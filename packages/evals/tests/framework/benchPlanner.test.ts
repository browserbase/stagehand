import { describe, expect, it } from "vitest";
import type { AvailableModel } from "stagehand-v3";
import type { DiscoveredTask } from "../../framework/types.js";
import {
  buildBenchMatrixRow,
  defaultModelsEnvKey,
  generateBenchTestcases,
  generateSuiteTestcases,
  resolveBenchModelEntries,
} from "../../framework/benchPlanner.js";
import { registerBenchHarness } from "../../framework/benchHarness.js";
import { getModelList } from "../../taskConfig.js";
import { withEnvOverrides } from "../../tui/commands/parse.js";

function makeTask(overrides: Partial<DiscoveredTask> = {}): DiscoveredTask {
  return {
    name: "dropdown",
    tier: "bench",
    primaryCategory: "act",
    categories: ["act"],
    tags: [],
    filePath: "/fake.js",
    isLegacy: false,
    ...overrides,
  };
}

function makeSuiteTask(name: string): DiscoveredTask {
  return makeTask({
    name,
    primaryCategory: "agent",
    categories: ["external_agent_benchmarks"],
  });
}

describe("benchPlanner", () => {
  it("plans HardBench through the same suite and harness metadata path", async () => {
    await withEnvOverrides(
      {
        EVAL_HARDBENCHMARK_LIMIT: "2",
        EVAL_MAX_K: "2",
        EVAL_HARDBENCHMARK_SET: "core",
        EVAL_HARDBENCHMARK_IDS: "",
      },
      async () => {
        const result = generateSuiteTestcases(
          [makeSuiteTask("agent/hardbenchmark")],
          { harness: "codex", datasetFilter: "hardbenchmark" },
          [{ modelName: "openai/gpt-4.1-mini", mode: "hybrid", cua: false }],
        );
        expect(result.remainingTasks).toEqual([]);
        expect(result.testcases).toHaveLength(2);
        expect(result.testcases[0].metadata).toMatchObject({
          harness: "codex",
          dataset: "hardbenchmark",
          bench_tier: "core",
        });
        expect(result.testcases[0].input.params?.precomputed_rubric).toBeDefined();
      },
    );
  });
  it("uses the registry-derived Codex model override environment key", async () => {
    expect(defaultModelsEnvKey("codex")).toBe("EVAL_CODEX_MODELS");
    await withEnvOverrides({ EVAL_CODEX_MODELS: "openai/custom-codex" }, async () => {
      expect(resolveBenchModelEntries([makeTask()], { harness: "codex" }).modelEntries).toEqual([
        { modelName: "openai/custom-codex", mode: "hybrid", cua: false },
      ]);
    });
  });

  it("uses the registry-derived Mastra model override environment key", async () => {
    expect(defaultModelsEnvKey("mastra")).toBe("EVAL_MASTRA_MODELS");
    await withEnvOverrides({ EVAL_MASTRA_MODELS: "openai/custom-mastra" }, async () => {
      expect(resolveBenchModelEntries([makeTask()], { harness: "mastra" }).modelEntries).toEqual([
        { modelName: "openai/custom-mastra", mode: "hybrid", cua: false },
      ]);
    });
  });

  it("uses the registry-derived fx model override environment key", async () => {
    expect(defaultModelsEnvKey("fx")).toBe("EVAL_FX_MODELS");
    await withEnvOverrides({ EVAL_FX_MODELS: "openai/custom-fx" }, async () => {
      expect(resolveBenchModelEntries([makeTask()], { harness: "fx" }).modelEntries).toEqual([
        { modelName: "openai/custom-fx", mode: "hybrid", cua: false },
      ]);
    });
    await withEnvOverrides({ EVAL_FX_MODELS: "" }, async () => {
      expect(resolveBenchModelEntries([makeTask()], { harness: "fx" }).modelEntries).toEqual([
        { modelName: "openai/gpt-5.4-mini", mode: "hybrid", cua: false },
      ]);
    });
  });

  it("plans registered pass-through harness rows generically", () => {
    registerBenchHarness({
      harness: "fake_planner_harness",
      supportedTaskKinds: ["act", "extract", "observe"],
      supportsApi: false,
      supportedToolSurfaces: [],
      execute: async () => ({ _success: true }),
      start: async () => {
        throw new Error("n/a");
      },
    });

    const row = buildBenchMatrixRow(makeTask(), "openai/test" as AvailableModel, {
      harness: "fake_planner_harness",
      coreToolSurface: "understudy_code",
      coreStartupProfile: "tool_attach_local_cdp",
    });

    expect(row).toMatchObject({
      harness: "fake_planner_harness",
      toolSurface: "understudy_code",
      startupProfile: "tool_attach_local_cdp",
      config: { harness: "fake_planner_harness" },
    });
  });

  it("builds stagehand matrix rows by default", () => {
    const task = makeTask();
    const row = buildBenchMatrixRow(task, "openai/gpt-4.1-mini" as AvailableModel, {
      environment: "BROWSERBASE",
      useApi: true,
    });

    expect(row).toMatchObject({
      harness: "stagehand",
      task: "dropdown",
      category: "act",
      taskKind: "act",
      model: "openai/gpt-4.1-mini",
      provider: "openai",
      environment: "BROWSERBASE",
      useApi: true,
      config: {
        harness: "stagehand",
        model: "openai/gpt-4.1-mini",
        provider: "openai",
        environment: "BROWSERBASE",
        useApi: true,
      },
    });
  });

  it("annotates generated bench testcases with harness metadata", () => {
    const [testcase] = generateBenchTestcases([makeTask()], {
      modelOverride: "openai/gpt-4.1-mini",
      harness: "stagehand",
      environment: "LOCAL",
    });

    expect(testcase.input.modelName).toBe("openai/gpt-4.1-mini");
    expect(testcase.tags).toContain("harness/stagehand");
    expect(testcase.metadata.harness).toBe("stagehand");
    expect(testcase.metadata.environment).toBe("LOCAL");
  });

  it("runs get_by_prompt tasks against decision models, & the rest against language models", async () => {
    const tasks = [
      makeTask(),
      makeTask({
        name: "get_by_prompt_login_fill",
        primaryCategory: "get_by_prompt",
        categories: ["get_by_prompt", "regression"],
      }),
    ];
    const runs = (testcases: ReturnType<typeof generateBenchTestcases>) =>
      testcases.map(({ input }) => [input.name, input.modelName]);

    const mixed = await withEnvOverrides(
      { EVAL_DECISION_MODELS: "openai/gpt-6-luna, google/decider" },
      async () => generateBenchTestcases(tasks, { harness: "stagehand" }),
    );
    expect(runs(mixed).filter(([name]) => name === "get_by_prompt_login_fill")).toEqual([
      ["get_by_prompt_login_fill", "openai/gpt-6-luna"],
      ["get_by_prompt_login_fill", "google/decider"],
    ]);
    expect(
      runs(mixed)
        .filter(([name]) => name === "dropdown")
        .map(([, model]) => model),
    ).toEqual(getModelList());

    const fallback = await withEnvOverrides({ EVAL_DECISION_MODELS: "" }, async () =>
      generateBenchTestcases([tasks[1]!], { harness: "stagehand" }),
    );
    expect(runs(fallback)).toEqual([["get_by_prompt_login_fill", "openai/gpt-6-luna"]]);

    expect(
      runs(generateBenchTestcases(tasks, { harness: "stagehand", modelOverride: "openai/other" })),
    ).toEqual([
      ["dropdown", "openai/other"],
      ["get_by_prompt_login_fill", "openai/other"],
    ]);
  });

  it("rejects agent suites on the stagehand harness", async () => {
    const generate = () =>
      withEnvOverrides(
        {
          EVAL_MAX_K: "1",
          EVAL_WEBVOYAGER_LIMIT: "1",
        },
        async () =>
          generateBenchTestcases([makeSuiteTask("agent/webvoyager")], {
            modelOverride: "openai/gpt-4.1-mini",
            datasetFilter: "webvoyager",
            harness: "stagehand",
          }),
      );

    await expect(generate()).rejects.toThrow("Agent benchmark suites require an external harness");
  });

  it("omits planning-only harnesses from executable suite guidance", async () => {
    registerBenchHarness({
      harness: "planning_only_suite_guidance",
      supportedTaskKinds: ["suite"],
      supportsApi: false,
      supportedToolSurfaces: ["browse_cli"],
    });
    const generate = () =>
      withEnvOverrides({ EVAL_MAX_K: "1", EVAL_WEBVOYAGER_LIMIT: "1" }, async () =>
        generateBenchTestcases([makeSuiteTask("agent/webvoyager")], {
          modelOverride: "openai/gpt-4.1-mini",
          datasetFilter: "webvoyager",
          harness: "stagehand",
        }),
      );

    await expect(generate()).rejects.not.toThrow("planning_only_suite_guidance");
  });

  it("keeps claude_code as a harness-level matrix", async () => {
    const testcases = await withEnvOverrides(
      {
        EVAL_MAX_K: "1",
        EVAL_WEBVOYAGER_LIMIT: "1",
      },
      async () =>
        generateBenchTestcases([makeSuiteTask("agent/webvoyager")], {
          modelOverride: "anthropic/claude-sonnet-4-20250514",
          datasetFilter: "webvoyager",
          harness: "claude_code",
        }),
    );

    expect(testcases).toHaveLength(1);
    expect(testcases[0].input.modelName).toBe("anthropic/claude-sonnet-4-20250514");
    expect(testcases[0].input.agentMode).toBeUndefined();
    expect(testcases[0].input.isCUA).toBeUndefined();
    expect(testcases[0].tags).toContain("harness/claude_code");
    expect(testcases[0].metadata.harness).toBe("claude_code");
    expect(testcases[0].metadata.toolSurface).toBe("stagehand_facade");
    expect(testcases[0].metadata.startupProfile).toBe("tool_launch_local");
    expect(testcases[0].metadata.agentMode).toBeUndefined();
  });

  it("keeps codex as a harness-level matrix with facade metadata", async () => {
    const testcases = await withEnvOverrides(
      {
        EVAL_MAX_K: "1",
        EVAL_WEBVOYAGER_LIMIT: "1",
      },
      async () =>
        generateBenchTestcases([makeSuiteTask("agent/webvoyager")], {
          modelOverride: "openai/gpt-5.4-mini",
          datasetFilter: "webvoyager",
          harness: "codex",
        }),
    );

    expect(testcases).toHaveLength(1);
    expect(testcases[0].input.modelName).toBe("openai/gpt-5.4-mini");
    expect(testcases[0].input.agentMode).toBeUndefined();
    expect(testcases[0].input.isCUA).toBeUndefined();
    expect(testcases[0].tags).toContain("harness/codex");
    expect(testcases[0].metadata.harness).toBe("codex");
    expect(testcases[0].metadata.toolSurface).toBe("stagehand_facade");
    expect(testcases[0].metadata.startupProfile).toBe("tool_launch_local");
    expect(testcases[0].metadata.toolCommand).toBeUndefined();
    expect(testcases[0].metadata.agentMode).toBeUndefined();
  });

  it("rejects unsupported Claude Code tasks from broad targets", async () => {
    const generate = () =>
      withEnvOverrides(
        {
          EVAL_MAX_K: "1",
          EVAL_WEBVOYAGER_LIMIT: "1",
        },
        async () =>
          generateBenchTestcases([makeTask(), makeSuiteTask("agent/webvoyager")], {
            modelOverride: "anthropic/claude-sonnet-4-20250514",
            datasetFilter: "webvoyager",
            harness: "claude_code",
          }),
      );

    await expect(generate()).rejects.toThrow(
      'Harness "claude_code" only supports agent benchmark suites',
    );
    await expect(generate()).rejects.toThrow("Unsupported task(s): dropdown");
  });

  it("generates direct WebVoyager suite testcases from source datasets", async () => {
    const testcases = await withEnvOverrides(
      {
        EVAL_MAX_K: "1",
        EVAL_WEBVOYAGER_LIMIT: "1",
      },
      async () =>
        generateBenchTestcases([makeSuiteTask("agent/webvoyager")], {
          modelOverride: "openai/gpt-4.1-mini",
          datasetFilter: "webvoyager",
          harness: "claude_code",
        }),
    );

    expect(testcases).toHaveLength(1);
    expect(testcases[0].input.name).toBe("agent/webvoyager");
    expect(testcases[0].input.params?.id).toBeTruthy();
    expect(testcases[0].metadata.dataset).toBe("webvoyager");
    expect(testcases[0].metadata.categories).toEqual(["external_agent_benchmarks"]);
    expect(testcases[0].metadata.category).toBe("external_agent_benchmarks");
  });

  it("generates direct OnlineMind2Web suite testcases from source datasets", async () => {
    const testcases = await withEnvOverrides(
      {
        EVAL_MAX_K: "1",
        EVAL_ONLINEMIND2WEB_LIMIT: "1",
      },
      async () =>
        generateBenchTestcases([makeSuiteTask("agent/onlineMind2Web")], {
          modelOverride: "openai/gpt-4.1-mini",
          datasetFilter: "onlineMind2Web",
          harness: "claude_code",
        }),
    );

    expect(testcases).toHaveLength(1);
    expect(testcases[0].input.name).toBe("agent/onlineMind2Web");
    expect(testcases[0].input.params?.task_id).toBeTruthy();
    expect(testcases[0].metadata.dataset).toBe("onlineMind2Web");
  });

  it("generates direct WebTailBench suite testcases from source datasets", async () => {
    const testcases = await withEnvOverrides(
      {
        EVAL_MAX_K: "1",
        EVAL_WEBTAILBENCH_LIMIT: "1",
      },
      async () =>
        generateBenchTestcases([makeSuiteTask("agent/webtailbench")], {
          modelOverride: "openai/gpt-4.1-mini",
          datasetFilter: "webtailbench",
          harness: "claude_code",
        }),
    );

    expect(testcases).toHaveLength(1);
    expect(testcases[0].input.name).toBe("agent/webtailbench");
    expect(testcases[0].input.params?.id).toBeTruthy();
    expect(testcases[0].metadata.dataset).toBe("webtailbench");
    const rowCategory = testcases[0].input.params?.category as string;
    expect(rowCategory).toBeTruthy();
    expect(testcases[0].metadata.task_category).toBe(rowCategory);
    expect(testcases[0].metadata.task_category).not.toBe(testcases[0].metadata.category);
    expect(testcases[0].metadata.task_category).not.toBe("agent");
  });
});

it.each([
  ["1", "stagehand_facade", "explicit_snapshot_actions"],
  ["", "stagehand_facade", "default"],
  ["1", "playwright_mcp", undefined],
] as const)("records the prompt variant for %s on %s", async (enabled, toolSurface, expected) => {
  await withEnvOverrides(
    { EXPLICIT_SNAPSHOT_ACTIONS: enabled, EVAL_HARDBENCHMARK_LIMIT: "1", EVAL_MAX_K: "1" },
    async () => {
      const result = generateSuiteTestcases(
        [makeSuiteTask("agent/hardbenchmark")],
        { harness: "codex", datasetFilter: "hardbenchmark", coreToolSurface: toolSurface },
        [{ modelName: "openai/gpt-4.1-mini", mode: "hybrid", cua: false }],
      );
      expect(result.testcases.length).toBeGreaterThan(0);
      for (const testcase of result.testcases)
        expect(testcase.metadata.promptVariant).toBe(expected);
    },
  );
});
