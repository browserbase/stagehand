import { z } from "zod";
import type { AgentToolMode, AvailableModel } from "stagehand-v3";
import type { LogLine } from "stagehand-v3";
import type { AgentInstance } from "stagehand-v3";
import type { EvalCase } from "braintrust";
import type { V3 } from "stagehand-v3";
import { EvalLogger } from "../logger.js";

export type StagehandInitResult = {
  v3?: V3;
  v3Agent?: AgentInstance;
  logger: EvalLogger;
  debugUrl: string;
  sessionUrl: string;
  modelName: AvailableModel;
  agent: AgentInstance;
};

export type EvalFunction = (taskInput: StagehandInitResult & { input: EvalInput }) => Promise<{
  _success: boolean;
  logs: LogLine[];
  debugUrl: string;
  sessionUrl: string;
  error?: unknown;
}>;

export const EvalCategorySchema = z.enum([
  "observe",
  "act",
  "extract",
  "get_by_prompt",
  "targeted_extract",
  "regression",
  "regression_llm_providers",
  "agent",
  "external_agent_benchmarks",
]);

export type EvalCategory = z.infer<typeof EvalCategorySchema>;
export interface EvalInput {
  name: string;
  modelName: AvailableModel;
  agentMode?: AgentToolMode;
  isCUA?: boolean;
  params?: Record<string, unknown>;
}

export interface Testcase extends EvalCase<
  EvalInput,
  unknown,
  {
    model: AvailableModel;
    test: string;
    tier?: "core" | "bench";
    task?: string;
    categories?: string[];
    category?: string;
    dataset?: string;
    task_id?: string;
    source_suite?: string;
    failure_mode?: string;
    capability_axis?: string;
    verdict_review?: string;
    slug?: string;
    track?: "A" | "B";
    kind?: "pilot" | "variant";
    parent?: string;
    bench_tier?: string;
    environment_sensitive?: boolean;
    rubric_version?: string;
    clarifications?: string[];
    website?: string;
    difficulty?: string;
    harness?: string;
    environment?: "LOCAL" | "BROWSERBASE";
    api?: boolean;
    provider?: string;
    toolSurface?: string;
    promptVariant?: string;
    startupProfile?: string;
    toolCommand?: string;
    browseCliVersion?: string;
    browseCliEntrypoint?: string;
    agentMode?: AgentToolMode;
  }
> {
  input: EvalInput;
  name: string;
  tags: string[];
  metadata: {
    model: AvailableModel;
    test: string;
    tier?: "core" | "bench";
    task?: string;
    categories?: string[];
    category?: string;
    dataset?: string;
    task_id?: string;
    source_suite?: string;
    failure_mode?: string;
    capability_axis?: string;
    verdict_review?: string;
    slug?: string;
    track?: "A" | "B";
    kind?: "pilot" | "variant";
    parent?: string;
    bench_tier?: string;
    environment_sensitive?: boolean;
    rubric_version?: string;
    clarifications?: string[];
    website?: string;
    difficulty?: string;
    task_category?: string;
    harness?: string;
    environment?: "LOCAL" | "BROWSERBASE";
    api?: boolean;
    provider?: string;
    toolSurface?: string;
    promptVariant?: string;
    startupProfile?: string;
    toolCommand?: string;
    browseCliVersion?: string;
    browseCliEntrypoint?: string;
    agentMode?: AgentToolMode;
  };
  expected: unknown;
}

export interface SummaryResult {
  input: EvalInput;
  output: {
    _success: boolean;
    outcome?: string;
    promptMs?: number;
    matchProbability?: number;
    failedStep?: number;
    error?: unknown;
  };
  name: string;
  score: number;
  categories?: string[];
}

export interface EvalArgs<TInput, TOutput, TExpected> {
  input: TInput;
  output: TOutput;
  expected: TExpected;
  metadata?: { model: AvailableModel; test: string };
}

export interface EvalResult {
  name: string;
  score: number;
}

export type LogLineEval = LogLine & {
  parsedAuxiliary?: string | object;
};

export type AgentModelEntry = {
  modelName: string;
  mode: AgentToolMode;
  /** @deprecated Use mode === "cua". */
  cua: boolean;
};
