import fs from "fs";
import path from "path";
import {
  AgentProvider,
  AVAILABLE_CUA_MODELS,
  type AgentToolMode,
  type AvailableCuaModel,
  type AvailableModel,
  providerEnvVarMap,
} from "stagehand-v3";
import { AgentModelEntry } from "./types/evals.js";
import { getCurrentDirPath } from "./runtimePaths.js";

const ALL_EVAL_MODELS = [
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
  "gemini-1.5-flash",
  "gemini-2.5-pro-exp-03-25",
  "gemini-1.5-pro",
  "gemini-1.5-flash-8b",
  "gemini-2.5-flash-preview-04-17",
  "gemini-2.5-pro-preview-03-25",
  "claude-sonnet-4-6",
  "gpt-4o-mini",
  "gpt-4o",
  "gpt-4.5-preview",
  "o3",
  "o3-mini",
  "o4-mini",
  "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
  "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  "meta-llama/Llama-4-Scout-17B-16E-Instruct",
  "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8",
  "deepseek-ai/DeepSeek-V3",
  "Qwen/Qwen2.5-7B-Instruct-Turbo",
  "groq/meta-llama/llama-4-scout-17b-16e-instruct",
  "groq/llama-3.3-70b-versatile",
  "groq/llama3-70b-8192",
  "groq/qwen-qwq-32b",
  "groq/qwen-2.5-32b",
  "groq/deepseek-r1-distill-qwen-32b",
  "groq/deepseek-r1-distill-llama-70b",
  "cerebras/llama3.3-70b",
];

const moduleDir = getCurrentDirPath();
const tasksRoot = path.join(moduleDir, "tasks");

type TaskConfig = {
  name: string;
  categories: string[];
};

function findTaskFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findTaskFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".js")) &&
      !entry.name.endsWith(".d.ts")
    ) {
      results.push(full);
    }
  }
  return results;
}

const EXTRA_CATEGORIES: Record<string, string[]> = {
  instructions: ["regression"],
  ionwave: ["regression"],
  wichita: ["regression"],
  extract_memorial_healthcare: ["regression"],
  observe_github: ["regression"],
  observe_main_frame_element_ids: ["regression"],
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

function buildTasksConfigFromFS(): TaskConfig[] {
  const configs: TaskConfig[] = [];
  const benchDir = path.join(tasksRoot, "bench");

  if (!fs.existsSync(benchDir)) return configs;

  const categories = fs
    .readdirSync(benchDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  for (const category of categories) {
    const catDir = path.join(benchDir, category);
    const files = findTaskFiles(catDir);

    for (const filePath of files) {
      const baseName = path.basename(filePath).replace(/\.(ts|js)$/, "");
      const name = category === "agent" ? `agent/${baseName}` : baseName;

      const override = CATEGORY_OVERRIDES[name];
      if (override) {
        configs.push({ name, categories: [...override] });
        continue;
      }

      const taskCategories = [category];
      const extras = EXTRA_CATEGORIES[name];
      if (extras) {
        for (const extra of extras) {
          if (!taskCategories.includes(extra)) {
            taskCategories.push(extra);
          }
        }
      }

      configs.push({ name, categories: taskCategories });
    }
  }

  return configs;
}

const tasksConfig = buildTasksConfigFromFS();

const tasksByName = tasksConfig.reduce<Record<string, { categories: string[] }>>((acc, task) => {
  acc[task.name] = {
    categories: task.categories,
  };
  return acc;
}, {});

export function validateEvalName(evalName: string): void {
  if (evalName && !tasksByName[evalName]) {
    console.error(`Error: Evaluation "${evalName}" does not exist.`);
    console.error(`Available tasks: ${Object.keys(tasksByName).slice(0, 20).join(", ")}...`);
    process.exit(1);
  }
}

const DEFAULT_EVAL_MODELS = process.env.EVAL_MODELS
  ? process.env.EVAL_MODELS.split(",")
  : ["google/gemini-2.5-flash", "openai/gpt-4.1-mini", "anthropic/claude-haiku-4-5"];

const DEFAULT_AGENT_MODELS_STANDARD = [
  "anthropic/claude-haiku-4-5",
  "openai/gpt-5.4-mini",
  "google/gemini-3-flash-preview",
];

const DEFAULT_AGENT_MODELS_CUA = [
  "anthropic/claude-haiku-4-5",
  "openai/gpt-5.4-mini",
  "google/gemini-3-flash-preview",
] satisfies readonly AvailableCuaModel[];

const DEFAULT_AGENT_MODEL_MODES = ["dom", "hybrid"] as const satisfies readonly AgentToolMode[];

const isCuaModel = (modelName: string): boolean =>
  (AVAILABLE_CUA_MODELS as readonly string[]).includes(modelName);

function parseModelList(raw: string): string[] {
  return raw
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
}

function hasProviderEnvSupport(modelName: string): boolean {
  try {
    const provider = AgentProvider.getAgentProvider(modelName);
    return provider in providerEnvVarMap;
  } catch {
    return false;
  }
}

function getConfiguredAgentModels(): string[] {
  return process.env.EVAL_AGENT_MODELS
    ? parseModelList(process.env.EVAL_AGENT_MODELS)
    : [...DEFAULT_AGENT_MODELS_STANDARD];
}

function getConfiguredCuaAgentModels(): string[] {
  return process.env.EVAL_AGENT_MODELS_CUA
    ? parseModelList(process.env.EVAL_AGENT_MODELS_CUA)
    : DEFAULT_AGENT_MODELS_CUA.filter(hasProviderEnvSupport);
}

function uniqueAgentEntries(entries: AgentModelEntry[]): AgentModelEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.modelName}:${entry.mode}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildAgentModelEntries(): AgentModelEntry[] {
  return uniqueAgentEntries([
    ...getConfiguredAgentModels().flatMap((modelName) =>
      DEFAULT_AGENT_MODEL_MODES.map((mode) => ({
        modelName,
        mode,
        cua: false,
      })),
    ),
    ...getConfiguredCuaAgentModels()
      .filter(isCuaModel)
      .map((modelName) => ({
        modelName,
        mode: "cua" as const,
        cua: true,
      })),
  ]);
}

function getDefaultAgentModels(): string[] {
  return [...new Set(buildAgentModelEntries().map((entry) => entry.modelName))];
}

/** `get_by_prompt` tasks run against decision models, which `act` & the rest cannot use. */
const getDecisionModelList = (): string[] => {
  const models = (process.env.EVAL_DECISION_MODELS ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return models.length ? models : ["openai/gpt-6-luna"];
};

const getModelList = (category?: string): string[] => {
  if (category === "agent" || category === "external_agent_benchmarks") {
    return getDefaultAgentModels();
  }

  return DEFAULT_EVAL_MODELS;
};

const MODELS: AvailableModel[] = getModelList().map((model) => {
  return model as AvailableModel;
});

const getAgentModelEntries = (): AgentModelEntry[] => buildAgentModelEntries();

export {
  tasksByName,
  MODELS,
  tasksConfig,
  getModelList,
  getDecisionModelList,
  getAgentModelEntries,
};
export type { AgentModelEntry };
