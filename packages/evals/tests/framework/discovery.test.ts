import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverTasks, resolveTarget } from "../../framework/discovery.js";
import { tasksByName } from "../../taskConfig.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evals-discovery-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, contents = "export default {};\n"): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("discovery", () => {
  it("registers HardBench as a virtual external agent suite", async () => {
    const registry = await discoverTasks(path.join(makeTempRoot(), "tasks"));
    const [task] = resolveTarget(registry, "hardbenchmark");
    expect(task).toMatchObject({
      name: "agent/hardbenchmark",
      tier: "bench",
      primaryCategory: "external_agent_benchmarks",
      filePath: "",
    });
  });
  it("discovers core tasks from core/tasks", async () => {
    const root = makeTempRoot();
    const tasksRoot = path.join(root, "tasks");

    writeFile(path.join(root, "core", "tasks", "navigation", "open.ts"));
    writeFile(path.join(tasksRoot, "bench", "act", "dropdown.ts"));

    const registry = await discoverTasks(tasksRoot, false);
    const openTasks = registry.tasks.filter((task) => task.name === "navigation/open");

    expect(openTasks).toHaveLength(1);
    expect(openTasks[0].tier).toBe("core");
    expect(openTasks[0].filePath).toContain(`${path.sep}core${path.sep}tasks${path.sep}`);
  });

  it("does not discover legacy tasks/core anymore", async () => {
    const root = makeTempRoot();
    const tasksRoot = path.join(root, "tasks");

    writeFile(path.join(tasksRoot, "core", "navigation", "open.ts"));

    const registry = await discoverTasks(tasksRoot, false);
    const openTask = registry.byName.get("navigation/open");

    expect(openTask).toBeUndefined();
  });

  it("still resolves short core task names via partial match", async () => {
    const root = makeTempRoot();
    const tasksRoot = path.join(root, "tasks");

    writeFile(path.join(root, "core", "tasks", "navigation", "open.ts"));

    const registry = await discoverTasks(tasksRoot, false);
    const tasks = resolveTarget(registry, "open");

    expect(tasks).toHaveLength(1);
    expect(tasks[0].name).toBe("navigation/open");
    expect(tasks[0].tier).toBe("core");
  });

  it("applies legacy cross-cutting categories to category-qualified bench names", async () => {
    const root = makeTempRoot();
    const tasksRoot = path.join(root, "tasks");

    writeFile(path.join(tasksRoot, "bench", "observe", "observe_github.ts"));
    writeFile(path.join(tasksRoot, "bench", "observe", "observe_main_frame_element_ids.ts"));

    const registry = await discoverTasks(tasksRoot, false);
    const tasks = resolveTarget(registry, "regression");

    expect(tasks.map((task) => task.name).sort()).toEqual([
      "observe/observe_github",
      "observe/observe_main_frame_element_ids",
    ]);
    expect(tasks.every((task) => task.categories.includes("regression"))).toBe(true);
  });

  it("puts the same get_by_prompt tasks in the regression target as the summary reports", async () => {
    const registry = await discoverTasks(path.resolve(__dirname, "../../tasks"), false);
    const inTarget = resolveTarget(registry, "regression")
      .filter((task) => task.primaryCategory === "get_by_prompt")
      .map((task) => path.basename(task.name))
      .sort();
    const inSummary = Object.entries(tasksByName)
      .filter(
        ([name, task]) =>
          name.startsWith("get_by_prompt_") && task.categories.includes("regression"),
      )
      .map(([name]) => name)
      .sort();

    expect(inTarget).toEqual(inSummary);
    expect(inTarget).toContain("get_by_prompt_no_match");
  });

  it("rejects empty tier-qualified category targets", async () => {
    const root = makeTempRoot();
    const tasksRoot = path.join(root, "tasks");

    writeFile(path.join(root, "core", "tasks", "navigation", "open.ts"));

    const registry = await discoverTasks(tasksRoot, false);

    expect(() => resolveTarget(registry, "core:not_real")).toThrow(
      /No tasks found matching "core:not_real"/,
    );
  });
});
