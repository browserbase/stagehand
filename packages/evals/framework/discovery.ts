import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BenchTaskMeta, DiscoveredTask, TaskDefinition, TaskRegistry, Tier } from "./types.js";
import { listBenchSuiteTaskNames } from "./benchSuites.js";

const TIERS = ["core", "bench"] as const satisfies readonly Tier[];

const EXTRA_CATEGORIES: Record<string, string[]> = {
  instructions: ["regression"],
  ionwave: ["regression"],
  wichita: ["regression"],
  extract_memorial_healthcare: ["regression"],
  observe_main_frame_element_ids: ["regression"],
  observe_github: ["regression"],
  observe_vantechjournal: ["regression"],
  observe_iframes1: ["regression"],
  observe_iframes2: ["regression"],
  extract_hamilton_weather: ["regression", "targeted_extract"],
  scroll_50: ["regression"],
  scroll_75: ["regression"],
  next_chunk: ["regression"],
  prev_chunk: ["regression"],
  login: ["regression"],
  no_js_click: ["regression"],
  heal_simple_google_search: ["regression"],
  extract_aigrant_companies: ["regression"],
  extract_regulations_table: ["targeted_extract"],
  extract_recipe: ["targeted_extract"],
  extract_aigrant_targeted: ["targeted_extract"],
  extract_aigrant_targeted_2: ["targeted_extract"],
  extract_geniusee: ["targeted_extract"],
  extract_geniusee_2: ["targeted_extract"],
  get_by_prompt_checkboxes: ["regression"],
  get_by_prompt_checkboxes_click: ["regression"],
  get_by_prompt_custom_dropdown: ["regression"],
  get_by_prompt_dropdown: ["regression"],
  get_by_prompt_hidden_input_dropdown: ["regression"],
  get_by_prompt_login: ["regression"],
  get_by_prompt_login_fill: ["regression"],
  get_by_prompt_namespace_xpath: ["regression"],
  get_by_prompt_no_js_click: ["regression"],
  get_by_prompt_no_match: ["regression"],
  get_by_prompt_os_dropdown: ["regression"],
  get_by_prompt_radio_btn: ["regression"],
  get_by_prompt_shadow_dom: ["regression"],
  get_by_prompt_csr_in_oopif: ["regression"],
  get_by_prompt_csr_in_spif: ["regression"],
  get_by_prompt_osr_in_oopif: ["regression"],
  get_by_prompt_osr_in_spif: ["regression"],
  get_by_prompt_spif_in_csr: ["regression"],
  get_by_prompt_spif_in_osr: ["regression"],
  get_by_prompt_oopif_in_csr: ["regression"],
  get_by_prompt_oopif_in_osr: ["regression"],
  get_by_prompt_iframe_same_proc: ["regression"],
  get_by_prompt_iframes_nested: ["regression"],
  get_by_prompt_nested_iframes_2: ["regression"],
  get_by_prompt_iframe_form_filling: ["regression"],
  get_by_prompt_tab_handling: ["regression"],
  get_by_prompt_large_table_edit_first: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_edit_middle: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_edit_last: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_delete: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_hover_row: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_fill_search: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_type_search: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_select_plan: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_send_click_event: ["regression", "get_by_prompt_stress"],
  get_by_prompt_large_table_no_match: ["regression", "get_by_prompt_stress"],
  get_by_prompt_oversized_page_add_to_cart: ["get_by_prompt_stress"],
  get_by_prompt_oversized_page_scoped_add_to_cart: ["regression", "get_by_prompt_stress"],
  get_by_prompt_oversized_page_icon_button: ["regression", "get_by_prompt_stress"],
  get_by_prompt_oversized_page_fill_email: ["regression", "get_by_prompt_stress"],
  get_by_prompt_oversized_page_fill_quantity: ["regression", "get_by_prompt_stress"],
  get_by_prompt_oversized_page_select_delivery: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_files: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_server_logs: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_deploy_logs: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_usage: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_refresh: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_open_file: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_no_match: ["regression", "get_by_prompt_stress"],
  get_by_prompt_multi_scroll_page: ["regression", "get_by_prompt_stress"],
  get_by_prompt_file_upload: ["regression", "get_by_prompt_stress"],
  get_by_prompt_wikipedia_baseball: ["get_by_prompt_stress"],
  get_by_prompt_ambiguity_absent: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_anchor: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_bare_save: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_color: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_landmark: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_ordinal: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_ordinal_reordered: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_position: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_row: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_scenario: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_section: ["get_by_prompt_ambiguity"],
  get_by_prompt_ambiguity_unique_text: ["get_by_prompt_ambiguity"],
};

const CATEGORY_OVERRIDES: Record<string, string[]> = {
  "agent/webvoyager": ["external_agent_benchmarks"],
  "agent/onlineMind2Web": ["external_agent_benchmarks"],
  "agent/webtailbench": ["external_agent_benchmarks"],
  "agent/hardbenchmark": ["external_agent_benchmarks"],
  "agent/odysseysbench": ["external_agent_benchmarks"],
};

function getTaskBasename(taskName: string): string {
  if (!taskName.includes("/")) return taskName;
  const parts = taskName.split("/");
  return parts[parts.length - 1] ?? taskName;
}

function getExtraCategories(taskName: string): string[] {
  return EXTRA_CATEGORIES[taskName] ?? EXTRA_CATEGORIES[getTaskBasename(taskName)] ?? [];
}

type ParsedTaskPath = {
  tier: Tier;
  category: string;
  name: string;
};

function walkDir(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkDir(fullPath));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".js")) &&
      !entry.name.endsWith(".d.ts")
    ) {
      results.push(fullPath);
    }
  }

  return results;
}

function getTierRoots(tasksRoot: string, tier: Tier): string[] {
  if (tier === "bench") {
    return [path.join(tasksRoot, "bench")];
  }

  const packageRoot = path.dirname(tasksRoot);
  return [path.join(packageRoot, "core", "tasks")];
}

function parseTaskPath(filePath: string, tierRoot: string, tier: Tier): ParsedTaskPath | null {
  const relative = path.relative(tierRoot, filePath);
  const parts = relative.replace(/\\/g, "/").split("/");

  if (parts.length < 2) return null;

  const category = parts[0];
  const fileName = parts[parts.length - 1].replace(/\.(ts|js)$/, "");

  const nameParts = parts.slice(0, -1);
  const name =
    nameParts.length > 1 ? `${nameParts.join("/")}/${fileName}` : `${category}/${fileName}`;

  const simpleName = category === fileName ? fileName : name;

  return {
    tier,
    category,
    name: simpleName,
  };
}

async function loadTaskModule(
  filePath: string,
  expectedName: string,
): Promise<{ isLegacy: boolean; definition?: TaskDefinition }> {
  const moduleUrl = pathToFileURL(filePath).href;
  const taskModule = await import(moduleUrl);

  const defaultExport = taskModule.default;
  if (defaultExport && defaultExport.__taskDefinition === true) {
    return { isLegacy: false, definition: defaultExport as TaskDefinition };
  }

  const baseName = expectedName.includes("/") ? expectedName.split("/").pop() : expectedName;

  if (baseName && typeof taskModule[baseName] === "function") {
    return { isLegacy: true };
  }

  return { isLegacy: false };
}

const AGENT_SUITE_NAMES = listBenchSuiteTaskNames();

export async function discoverTasks(tasksRoot: string, eager = false): Promise<TaskRegistry> {
  const tasks: DiscoveredTask[] = [];
  const byName = new Map<string, DiscoveredTask>();
  const byTier = new Map<Tier, DiscoveredTask[]>();
  const byCategory = new Map<string, DiscoveredTask[]>();

  for (const name of AGENT_SUITE_NAMES) {
    const task: DiscoveredTask = {
      name,
      tier: "bench",
      primaryCategory: "external_agent_benchmarks",
      categories: ["external_agent_benchmarks"],
      tags: [],
      filePath: "",
      isLegacy: false,
    };
    tasks.push(task);
    byName.set(task.name, task);
    if (!byTier.has("bench")) byTier.set("bench", []);
    byTier.get("bench")!.push(task);
    if (!byCategory.has("external_agent_benchmarks")) {
      byCategory.set("external_agent_benchmarks", []);
    }
    byCategory.get("external_agent_benchmarks")!.push(task);
  }

  for (const tier of TIERS) {
    const tierRoots = getTierRoots(tasksRoot, tier);

    for (const tierRoot of tierRoots) {
      const files = walkDir(tierRoot);

      for (const filePath of files) {
        const parsed = parseTaskPath(filePath, tierRoot, tier);
        if (!parsed) continue;

        let isLegacy = true;
        let extraCategories: string[] = [];
        let tags: string[] = [];
        let models: string[] | undefined;
        let taskName = parsed.name;

        if (eager) {
          try {
            const result = await loadTaskModule(filePath, parsed.name);
            isLegacy = result.isLegacy;

            if (result.definition) {
              const meta = result.definition.meta;
              if (meta.name) taskName = meta.name;
              if (meta.categories) extraCategories = meta.categories;
              if (meta.tags) tags = meta.tags;
              if ("models" in meta && (meta as BenchTaskMeta).models) {
                models = (meta as BenchTaskMeta).models;
              }
            }
          } catch (err) {
            console.warn(
              `[discovery] Failed to load task module ${filePath}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            continue;
          }
        }

        const override = CATEGORY_OVERRIDES[taskName];
        const baseCategories = override
          ? [...override]
          : [parsed.category, ...extraCategories.filter((c) => c !== parsed.category)];

        const hardcodedExtras = getExtraCategories(taskName);
        const categories = [...baseCategories];
        for (const extra of hardcodedExtras) {
          if (!categories.includes(extra)) categories.push(extra);
        }

        const task: DiscoveredTask = {
          name: taskName,
          tier: parsed.tier,
          primaryCategory: override ? override[0] : parsed.category,
          categories,
          tags,
          filePath,
          isLegacy,
          models,
        };

        tasks.push(task);
        byName.set(task.name, task);

        if (!byTier.has(parsed.tier)) byTier.set(parsed.tier, []);
        byTier.get(parsed.tier)!.push(task);

        for (const cat of categories) {
          if (!byCategory.has(cat)) byCategory.set(cat, []);
          byCategory.get(cat)!.push(task);
        }
      }
    }
  }

  return { tasks, byName, byTier, byCategory };
}

export function resolveTarget(registry: TaskRegistry, target?: string): DiscoveredTask[] {
  if (!target) {
    return registry.byTier.get("bench") ?? [];
  }

  if (target.includes(":")) {
    const [tierPart, categoryPart] = target.split(":", 2);
    const tier = tierPart as Tier;

    if (!TIERS.includes(tier)) {
      throw new Error(`Unknown tier "${tierPart}". Valid tiers: ${TIERS.join(", ")}`);
    }

    const tierTasks = registry.byTier.get(tier) ?? [];
    const matches = tierTasks.filter((t) => t.categories.includes(categoryPart));
    if (matches.length === 0) {
      throw new Error(
        `No tasks found matching "${target}". Run "evals list" to see available tasks.`,
      );
    }
    return matches;
  }

  if (TIERS.includes(target as Tier)) {
    return registry.byTier.get(target as Tier) ?? [];
  }

  const categoryTasks = registry.byCategory.get(target);
  if (categoryTasks && categoryTasks.length > 0) {
    const tiers = new Set(categoryTasks.map((t) => t.tier));
    if (tiers.size > 1) {
      const tierList = [...tiers].map((t) => `${t}:${target}`).join(" or ");
      throw new Error(`"${target}" exists in both ${[...tiers].join(" and ")}. Use ${tierList}.`);
    }
    return categoryTasks;
  }

  const task = registry.byName.get(target);
  if (task) {
    return [task];
  }

  const partial = registry.tasks.filter((t) => t.name.endsWith(`/${target}`) || t.name === target);
  if (partial.length > 0) {
    return partial;
  }

  throw new Error(`No tasks found matching "${target}". Run "evals list" to see available tasks.`);
}
