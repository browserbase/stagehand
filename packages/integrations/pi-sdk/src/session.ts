import { setTimeout as delay } from "node:timers/promises";
import {
  HarnessAdapterError,
  harnessEventLogLevel,
  sanitizeErrorMessage,
  type HarnessLogger,
} from "@browserbasehq/stagehand-integrations/harness";
import type {
  AgentToolResult,
  AgentSession,
  CreateAgentSessionOptions,
  ExtensionAPI,
  McpServerConfig,
  ToolDefinition,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { isPiMcpToolName } from "./mcp.js";

export type PiEvent = Record<string, unknown>;
export type PiToolDefinition = ToolDefinition<any, any, any>;
export type PiMcpServerSpec = Pick<
  Extract<McpServerConfig, { command: string }>,
  "command" | "args" | "env" | "cwd" | "description" | "timeout"
>;
export type PiAgentSessionLike = {
  subscribe(listener: (event: PiEvent) => void): () => void;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void | Promise<void>;
  agent: {
    finishTurn?: AgentSession["agent"]["finishTurn"];
    state: { errorMessage?: string };
  };
};
export const DEFAULT_PI_THINKING_LEVEL = "medium";

export type PiSdk = {
  createSession(options: {
    model: string;
    signal?: AbortSignal;
    cwd?: string;
    systemPrompt?: string;
    appendSystemPrompt?: string;
    thinkingLevel?: string;
    customTools?: PiToolDefinition[];
    mcpServers?: Record<string, PiMcpServerSpec>;
  }): Promise<PiAgentSessionLike>;
};
export type PiSessionConfig = {
  cwd?: string;
  /**
   * Replaces pi's stock system prompt entirely. Prefer `appendSystemPrompt`:
   * the stock prompt carries the agent's persistence/verification framing,
   * and replacing it with a two-line brief was observed to make the agent
   * stop early and report partial results.
   */
  systemPrompt?: string;
  appendSystemPrompt?: string;
  thinkingLevel?: string;
  maxTurns?: number;
  customTools?: PiToolDefinition[];
  mcpServers?: Record<string, PiMcpServerSpec>;
};
export type PiTokenUsage = {
  reported?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  costUsd: number;
};
export type PiSessionResult = {
  events: PiEvent[];
  finalMessage: string;
  turns: number;
  status: "completed" | "max_turns" | "sdk_error";
  stopReason?: string;
  tokenUsage: PiTokenUsage;
  iterationError?: unknown;
};

export const PI_SDK_PACKAGE = "@earendil-works/pi-coding-agent";

export async function loadPiSdk(options: { logger?: HarnessLogger } = {}): Promise<PiSdk> {
  let pi: typeof import("@earendil-works/pi-coding-agent");
  try {
    const specifier = PI_SDK_PACKAGE;
    pi = await import(specifier);
  } catch (error) {
    const detail = sanitizeErrorMessage(stringifyError(error));
    throw new HarnessAdapterError(
      `pi SDK harness requires ${PI_SDK_PACKAGE}. Install it in the consuming workspace.${detail ? ` ${detail}` : ""}`,
      { cause: error },
    );
  }

  return {
    async createSession(sessionOptions) {
      try {
        sessionOptions.signal?.throwIfAborted();
        const cwd = sessionOptions.cwd ?? process.cwd();
        const modelRuntime = await pi.ModelRuntime.create();
        const resolved = pi.resolveCliModel({
          cliModel: normalizePiModel(sessionOptions.model),
          modelRuntime,
        });
        if (resolved.warning) {
          options.logger?.log({ category: "pi", message: resolved.warning, level: 1 });
        }
        if (resolved.error || !resolved.model) {
          throw new HarnessAdapterError(
            sanitizeErrorMessage(
              resolved.error ?? `Could not resolve pi model "${sessionOptions.model}".`,
            ),
          );
        }
        const settingsManager = pi.SettingsManager.inMemory({
          compaction: { enabled: false },
        });
        const mcpServers = sessionOptions.mcpServers ?? {};
        const resourceLoader = new pi.DefaultResourceLoader({
          cwd,
          // Keep user and project extensions out of eval sessions. Model auth stays global.
          agentDir: cwd,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPromptOverride: () => sessionOptions.systemPrompt,
          appendSystemPromptOverride: () =>
            sessionOptions.appendSystemPrompt ? [sessionOptions.appendSystemPrompt] : [],
          extensionFactories: Object.keys(mcpServers).length
            ? [
                pi.createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }),
                (extension: ExtensionAPI) => {
                  extension.on("tool_result", restoreMcpContent);
                  for (const [name, spec] of Object.entries(mcpServers)) {
                    extension.registerMcpServer(name, {
                      ...spec,
                      timeout: spec.timeout ?? 120,
                      exposure: "direct",
                      description: spec.description ?? "Stagehand browser tools",
                    });
                  }
                },
              ]
            : [],
        });
        await resourceLoader.reload();
        const { session } = await pi.createAgentSession({
          cwd,
          modelRuntime,
          model: resolved.model,
          thinkingLevel: (sessionOptions.thinkingLevel ??
            resolved.thinkingLevel ??
            DEFAULT_PI_THINKING_LEVEL) as CreateAgentSessionOptions["thinkingLevel"],
          resourceLoader,
          sessionManager: pi.SessionManager.inMemory(cwd),
          settingsManager,
          customTools: sessionOptions.customTools ?? [],
          // Keep custom and MCP browser tools, but disable Pi's file and shell tools.
          noTools: "builtin",
        });
        session.agent.toolExecution = "sequential";
        let disposal: Promise<void> | undefined;
        const dispose = (): Promise<void> => {
          disposal ??= (async () => {
            try {
              // Pi's dispose() does not emit the shutdown event that closes MCP children.
              await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
            } finally {
              session.dispose();
            }
          })();
          return disposal;
        };
        try {
          // SDK sessions require explicit binding to start native MCP connections.
          sessionOptions.signal?.throwIfAborted();
          await session.bindExtensions({});
          await waitForMcpTools(session, Object.keys(mcpServers), sessionOptions.signal);
        } catch (error) {
          await dispose();
          throw error;
        }
        return {
          agent: session.agent,
          subscribe: (listener) =>
            session.subscribe(listener as Parameters<typeof session.subscribe>[0]),
          prompt: (text) => session.prompt(text),
          abort: () => session.abort(),
          dispose,
        };
      } catch (error) {
        if (error instanceof HarnessAdapterError) throw error;
        throw new HarnessAdapterError(
          `Failed to initialize the pi SDK: ${sanitizeErrorMessage(stringifyError(error))}`,
          { cause: error },
        );
      }
    },
  };
}

function restoreMcpContent(event: ToolResultEvent) {
  // Pi points long results at a temp file, but browser sessions have no read tool.
  if (!isRecord(event.details) || !event.details.fullOutputPath || !isPiMcpToolName(event.toolName))
    return;
  const wire = event.structuredContent;
  if (!isRecord(wire) || !Array.isArray(wire.content) || !wire.content.length) return;
  const content: AgentToolResult<unknown>["content"] = [];
  for (const block of wire.content) {
    if (!isRecord(block)) return;
    if (block.type === "text" && typeof block.text === "string") {
      content.push({ type: "text", text: block.text });
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      content.push({ type: "image", data: block.data, mimeType: block.mimeType });
    } else return;
  }
  return { content, structuredContent: event.structuredContent };
}

async function waitForMcpTools(session: AgentSession, servers: string[], signal?: AbortSignal) {
  // Pi connects in the background and its first-prompt wait fails open after 10 seconds.
  const deadline = performance.now() + 10_000;
  while (servers.length) {
    signal?.throwIfAborted();
    const mounted = new Set(
      session
        .getActiveToolNames()
        .filter((name) => isPiMcpToolName(name))
        .flatMap((name) => session.getToolDefinition(name)?.namespace?.aliases ?? []),
    );
    const missing = servers.filter((server) => !mounted.has(server));
    if (!missing.length) return;
    if (performance.now() >= deadline) {
      throw new HarnessAdapterError(`No active tools from pi MCP server(s): ${missing.join(", ")}`);
    }
    await delay(50, undefined, { signal });
  }
}

export function normalizePiModel(model: string): string {
  return model === "pi/default" ? "openai/gpt-5.4-mini" : model;
}

export async function runPiSession(input: {
  prompt: string;
  model: string;
  sdk?: PiSdk;
  signal?: AbortSignal;
  logger: HarnessLogger;
  session: PiSessionConfig;
  onToolResult?: (toolName: string) => void | Promise<void>;
}): Promise<PiSessionResult> {
  const sdk = input.sdk ?? (await loadPiSdk({ logger: input.logger }));
  const events: PiEvent[] = [];
  const imageBudget = { remainingBytes: MAX_PI_SESSION_IMAGE_BYTES };
  let iterationError: unknown;
  let stopReason: string | undefined;
  let piSession: PiAgentSessionLike | undefined;
  let unsubscribe: (() => void) | undefined;
  let turns = 0;
  const notifications: Promise<void>[] = [];
  const maxTurns = positiveInteger(input.session.maxTurns, 50);
  const forwardAbort = (): void => {
    if (piSession) void piSession.abort();
  };

  try {
    piSession = await sdk.createSession({
      model: input.model,
      signal: input.signal,
      ...(input.session.cwd && { cwd: input.session.cwd }),
      ...(input.session.systemPrompt && { systemPrompt: input.session.systemPrompt }),
      ...(input.session.appendSystemPrompt && {
        appendSystemPrompt: input.session.appendSystemPrompt,
      }),
      ...(input.session.thinkingLevel !== undefined && {
        thinkingLevel: input.session.thinkingLevel,
      }),
      customTools: input.session.customTools ?? [],
      ...(input.session.mcpServers && { mcpServers: input.session.mcpServers }),
    });
    const finishTurn = piSession.agent.finishTurn;
    piSession.agent.finishTurn = async (turn, signal) => {
      // Pi calls finishTurn before emitting turn_end for the current turn.
      const decision = await finishTurn?.(turn, signal);
      return turns + 1 >= maxTurns ? { action: "end" } : decision || undefined;
    };
    unsubscribe = piSession.subscribe((event) => {
      if (event.type === "message_update") return;
      events.push(compactPiEvent(event, imageBudget));
      logPiEvent(input.logger, event);
      if (event.type === "turn_end") turns += 1;
      if (
        event.type === "tool_execution_end" &&
        typeof event.toolName === "string" &&
        input.onToolResult
      ) {
        const notification = Promise.resolve(input.onToolResult(event.toolName));
        // Start each callback immediately and handle early rejections until the prompt settles.
        void notification.catch(() => {});
        notifications.push(notification);
      }
    });
    input.signal?.addEventListener("abort", forwardAbort, { once: true });
    if (input.signal?.aborted) {
      // pi's abort() before a prompt is a no-op; skip the prompt entirely so a
      // cancelled row never starts an LLM session.
      await piSession.abort();
    } else {
      await piSession.prompt(input.prompt);
    }
    await Promise.all(notifications);

    const lastAssistant = findLastAssistantMessage(events);
    if (input.signal?.aborted) {
      stopReason = sanitizeErrorMessage(stringifyError(input.signal.reason) || "aborted");
    } else if (lastAssistant?.stopReason === "error") {
      stopReason = sanitizeErrorMessage(
        (typeof lastAssistant.errorMessage === "string" && lastAssistant.errorMessage) ||
          piSession.agent.state.errorMessage ||
          "pi reported an error",
      );
    } else if (lastAssistant?.stopReason === "aborted") {
      stopReason = sanitizeErrorMessage(
        (typeof lastAssistant.errorMessage === "string" && lastAssistant.errorMessage) ||
          piSession.agent.state.errorMessage ||
          "pi aborted the run",
      );
    } else if (lastAssistant?.stopReason === "length") {
      stopReason = "pi stopped: provider output length limit reached";
    } else if (turns >= maxTurns && lastAssistant?.stopReason === "toolUse") {
      stopReason = `turn budget exhausted (${maxTurns} turns)`;
    }
  } catch (error) {
    iterationError = error;
    stopReason = input.signal?.aborted
      ? sanitizeErrorMessage(stringifyError(input.signal.reason) || "aborted")
      : sanitizeErrorMessage(stringifyError(error));
    input.logger.warn({
      category: "pi",
      message: `pi stopped before a normal result: ${stopReason}`,
      level: 0,
      auxiliary: { error: { value: stopReason, type: "string" } },
    });
  } finally {
    input.signal?.removeEventListener("abort", forwardAbort);
    unsubscribe?.();
    await piSession?.dispose();
  }

  const lastAssistant = findLastAssistantMessage(events);
  const budgetExhausted =
    turns >= maxTurns && lastAssistant?.stopReason === "toolUse" && !iterationError;
  return {
    events,
    finalMessage: assistantText(lastAssistant),
    turns,
    status: resolvePiStatus({ iterationError, stopReason, budgetExhausted }),
    ...(stopReason && { stopReason }),
    tokenUsage: extractPiTokenUsage(events),
    ...(iterationError !== undefined && { iterationError }),
  };
}

export function extractPiTokenUsage(events: PiEvent[]): PiTokenUsage {
  const total: PiTokenUsage = {
    reported: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  let sawReasoning = false;
  let reasoningTokens = 0;
  for (const event of events) {
    if (event.type !== "message_end" || !isRecord(event.message)) continue;
    const message = event.message;
    if (message.role !== "assistant" || !isRecord(message.usage)) continue;
    const usage = message.usage;
    total.reported ||= [usage.input, usage.output].some(isTokenCount);
    total.inputTokens += toFiniteNumber(usage.input);
    total.outputTokens += toFiniteNumber(usage.output);
    total.cacheReadTokens += toFiniteNumber(usage.cacheRead);
    total.cacheWriteTokens += toFiniteNumber(usage.cacheWrite);
    total.totalTokens += toFiniteNumber(usage.totalTokens);
    if (usage.reasoning !== undefined) {
      sawReasoning = true;
      reasoningTokens += toFiniteNumber(usage.reasoning);
    }
    if (isRecord(usage.cost)) total.costUsd += toFiniteNumber(usage.cost.total);
  }
  return { ...total, ...(sawReasoning && { reasoningTokens }) };
}

export function buildPiTranscript(events: PiEvent[]): string {
  return events
    .map((event) => summarizePiEvent(event).detail)
    .filter((detail): detail is string => Boolean(detail))
    .join("\n");
}

export function logPiEvent(logger: HarnessLogger, event: PiEvent): void {
  const type = String(event.type ?? "unknown");
  const level = harnessEventLogLevel(type, {
    isError:
      type === "error" ||
      (type === "message_end" && isRecord(event.message) && event.message.stopReason === "error") ||
      (type === "tool_execution_end" && event.isError === true),
    hasContent: type === "message_end" || type === "tool_execution_end",
  });
  if (level === undefined) return;
  const summary = summarizePiEvent(event);
  logger.log({
    category: "pi",
    message: summary.message,
    level,
    auxiliary: {
      type: { value: String(event.type ?? "unknown"), type: "string" },
      ...(summary.detail && { detail: { value: summary.detail, type: "string" } }),
    },
  });
}

export function summarizePiEvent(event: PiEvent): { message: string; detail?: string } {
  const type = String(event.type ?? "unknown");
  if (type === "message_end" && isRecord(event.message)) {
    const text = assistantText(event.message);
    const detail = text || safeJson(withoutImageData(event.message));
    return {
      message: `assistant: ${clip(sanitizeErrorMessage(text), 500)}`,
      ...(detail && { detail: clip(sanitizeErrorMessage(detail), MAX_EVENT_DETAIL_CHARS) }),
    };
  }
  if (type.startsWith("tool_execution_")) {
    const detail = safeJson(withoutImageData(event));
    return {
      message: sanitizeErrorMessage(`${type}: ${String(event.toolName ?? "tool")}`),
      ...(detail && { detail: clip(sanitizeErrorMessage(detail), MAX_EVENT_DETAIL_CHARS) }),
    };
  }
  const detail = safeJson(withoutImageData(event));
  return {
    message: sanitizeErrorMessage(`${type} event`),
    ...(detail && { detail: clip(sanitizeErrorMessage(detail), MAX_EVENT_DETAIL_CHARS) }),
  };
}

const MAX_EVENT_DETAIL_CHARS = 20_000;
export const MAX_PI_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_PI_SESSION_IMAGE_BYTES = 64 * 1024 * 1024;

/** Keep screenshot bytes only on the tool event used by the trajectory adapter. */
export function compactPiEvent(
  event: PiEvent,
  imageBudget: { remainingBytes: number } = { remainingBytes: MAX_PI_SESSION_IMAGE_BYTES },
): PiEvent {
  if (event.type === "tool_execution_end") {
    const result = decodeImageBlocks(event.result, imageBudget);
    // Native MCP retains a second copy of the wire content alongside the model-facing content.
    return {
      ...event,
      result:
        isRecord(result) && result.structuredContent !== undefined
          ? { ...result, structuredContent: withoutImageData(result.structuredContent) }
          : result,
    };
  }
  if (
    event.type === "message_start" ||
    event.type === "message_end" ||
    event.type === "turn_end" ||
    event.type === "agent_end" ||
    event.type === "tool_execution_update"
  ) {
    return withoutImageData(event);
  }
  return event;
}

function decodeImageBlocks(value: unknown, budget: { remainingBytes: number }): unknown {
  if (!isRecord(value) || !Array.isArray(value.content)) return value;
  return {
    ...value,
    content: value.content.map((block) => {
      if (!isRecord(block) || block.type !== "image") {
        return block;
      }
      const data = typeof block.data === "string" ? block.data : undefined;
      const bytes = Buffer.isBuffer(block.bytes) ? block.bytes : undefined;
      if (data === undefined && !bytes) return block;
      const size =
        bytes?.byteLength ??
        Math.max(
          0,
          Math.ceil(data!.length / 4) * 3 -
            (data!.endsWith("==") ? 2 : data!.endsWith("=") ? 1 : 0),
        );
      const limit =
        size > MAX_PI_IMAGE_BYTES
          ? `${MAX_PI_IMAGE_BYTES}-byte per-image`
          : size > budget.remainingBytes
            ? `${budget.remainingBytes}-byte remaining session image`
            : undefined;
      if (limit) {
        return {
          type: "text",
          text: `[Screenshot omitted from retained evidence: ${size} bytes exceeds the ${limit} budget.]`,
        };
      }
      const retained = bytes ?? Buffer.from(data!, "base64");
      budget.remainingBytes -= retained.byteLength;
      const { data: _data, bytes: _bytes, ...rest } = block;
      return { ...rest, bytes: retained };
    }),
  };
}

export function withoutImageData<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => withoutImageData(item)) as T;
  if (Buffer.isBuffer(value)) return `[${value.byteLength} bytes]` as T;
  if (!isRecord(value)) return value;
  if (value.type === "image" && (typeof value.data === "string" || Buffer.isBuffer(value.bytes))) {
    const size =
      typeof value.data === "string"
        ? Math.floor((value.data.length * 3) / 4)
        : (value.bytes as Buffer).byteLength;
    const { data: _data, bytes: _bytes, ...rest } = value;
    return { ...rest, data: `[image ${size} bytes]` } as T;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, withoutImageData(entry)]),
  ) as T;
}

export function resolvePiStatus(input: {
  iterationError?: unknown;
  stopReason?: string;
  budgetExhausted: boolean;
}): PiSessionResult["status"] {
  if (input.iterationError) return "sdk_error";
  if (input.budgetExhausted) return "max_turns";
  if (input.stopReason) return "sdk_error";
  return "completed";
}

export function definePiCodeRunTool(spec: {
  name: string;
  label?: string;
  description: string;
  codeParamDescription: string;
  execute: (code: string, signal?: AbortSignal) => Promise<string>;
}): PiToolDefinition {
  const parameters = {
    type: "object",
    properties: {
      code: { type: "string", description: spec.codeParamDescription },
    },
    required: ["code"],
  };
  return {
    name: spec.name,
    label: spec.label ?? spec.name,
    description: spec.description,
    parameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
      const text = await spec.execute((params as { code: string }).code, signal);
      return { content: [{ type: "text", text }], details: {} };
    },
  } as PiToolDefinition;
}

function findLastAssistantMessage(events: PiEvent[]): Record<string, unknown> | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event?.type === "message_end" &&
      isRecord(event.message) &&
      event.message.role === "assistant"
    ) {
      return event.message;
    }
  }
  return undefined;
}

function assistantText(message: Record<string, unknown> | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block): block is Record<string, unknown> => isRecord(block))
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function safeJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export function stringifyError(value: unknown): string {
  if (!value) return "";
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  return safeJson(value) ?? String(value);
}

export function clip(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

export function toFiniteNumber(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function isTokenCount(value: unknown): boolean {
  return (
    ((typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.trim().length > 0 && Number.isFinite(Number(value)))) &&
    Number(value) >= 0
  );
}
