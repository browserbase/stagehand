import {
  clip,
  HarnessAdapterError,
  harnessEventLogLevel,
  type HarnessLogger,
  isRecord,
  isTokenCount,
  positiveInteger,
  safeJson,
  sanitizeErrorMessage,
  stringifyError,
} from "@browserbasehq/stagehand-integrations/harness";

export type ClaudeSdkMessage = Record<string, unknown>;
type ClaudeQuery = AsyncIterable<ClaudeSdkMessage>;

export type ClaudeAgentSdk = {
  query: (input: { prompt: string; options?: Record<string, unknown> }) => ClaudeQuery;
};

export type ClaudeSessionConfig = {
  cwd?: string;
  env?: Record<string, string>;
  allowedTools?: string[];
  maxTurns?: number;
  permissionMode?: string;
  pathToClaudeCodeExecutable?: string;
  settingSources?: string[];
  mcpServers?: Record<string, unknown>;
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  systemPromptPreset?: { preset: "claude_code"; append?: string } | string;
};

export type ClaudeCodeTokenUsage = {
  /** Whether token counters were observed; false distinguishes missing telemetry from zero. */
  reported?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  totalTokens: number;
};

export type ClaudeSessionResult = {
  messages: ClaudeSdkMessage[];
  resultMessage?: ClaudeSdkMessage;
  resultText: string;
  status: "completed" | "max_turns" | "sdk_error";
  stopReason?: string;
  tokenUsage: ClaudeCodeTokenUsage;
  iterationError?: unknown;
};

export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

export async function loadClaudeAgentSdk(): Promise<ClaudeAgentSdk> {
  try {
    const specifier = CLAUDE_AGENT_SDK_PACKAGE;
    const mod = (await import(specifier)) as Partial<ClaudeAgentSdk>;
    if (typeof mod.query !== "function") {
      throw new Error("query export missing");
    }
    return { query: mod.query };
  } catch (error) {
    const detail = sanitizeErrorMessage(stringifyError(error));
    throw new HarnessAdapterError(
      `Claude Agent SDK harness requires ${CLAUDE_AGENT_SDK_PACKAGE}. Install it in the consuming workspace.${detail ? ` ${detail}` : ""}`,
      { cause: error },
    );
  }
}

export function normalizeClaudeModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
}

export async function runClaudeAgentSession(input: {
  prompt: string;
  model: string;
  sdk?: ClaudeAgentSdk;
  signal?: AbortSignal;
  logger: HarnessLogger;
  session: ClaudeSessionConfig;
  onToolResult?: (toolName: string) => void | Promise<void>;
}): Promise<ClaudeSessionResult> {
  const sdk = input.sdk ?? (await loadClaudeAgentSdk());
  const abortController = new AbortController();
  const forwardAbort = (): void => abortController.abort(input.signal?.reason);
  if (input.signal) {
    if (input.signal.aborted) abortController.abort(input.signal.reason);
    else input.signal.addEventListener("abort", forwardAbort, { once: true });
  }

  const messages: ClaudeSdkMessage[] = [];
  let resultText = "";
  let resultMessage: ClaudeSdkMessage | undefined;
  let iterationError: unknown;
  const toolUseNames = new Map<string, string>();
  const systemPrompt =
    typeof input.session.systemPromptPreset === "string"
      ? input.session.systemPromptPreset
      : input.session.systemPromptPreset
        ? { type: "preset", ...input.session.systemPromptPreset }
        : undefined;

  try {
    for await (const message of sdk.query({
      prompt: input.prompt,
      options: {
        abortController,
        allowedTools: input.session.allowedTools ?? [],
        ...(input.session.canUseTool && { canUseTool: input.session.canUseTool }),
        ...(input.session.cwd && { cwd: input.session.cwd }),
        ...(input.session.env && { env: input.session.env }),
        maxTurns: positiveInteger(input.session.maxTurns, 50),
        ...(input.session.mcpServers && { mcpServers: input.session.mcpServers }),
        model: normalizeClaudeModel(input.model),
        pathToClaudeCodeExecutable: input.session.pathToClaudeCodeExecutable,
        permissionMode: input.session.permissionMode ?? "default",
        settingSources: input.session.settingSources ?? [],
        stderr: (data: string) => {
          input.logger.log({
            category: "claude_code",
            message: sanitizeErrorMessage(data),
            level: /\b(?:error|fatal|failed)\b/iu.test(data) ? 1 : 2,
          });
        },
        ...(systemPrompt !== undefined && { systemPrompt }),
      },
    })) {
      messages.push(message);
      logClaudeCodeMessage(input.logger, message);
      await notifyToolResults(message, toolUseNames, input.onToolResult);
      if (message.type === "result") {
        resultMessage = message;
        if (typeof message.result === "string") {
          resultText = message.result;
        } else if (Array.isArray(message.errors)) {
          resultText = message.errors.map((error) => safeString(error, "")).join("\n");
        } else {
          resultText = "";
        }
      }
    }
  } catch (error) {
    iterationError = error;
    input.logger.warn({
      category: "claude_code",
      message: `Claude Code stopped before a normal result: ${sanitizeErrorMessage(stringifyError(error))}`,
      level: 0,
      auxiliary: {
        error: { value: sanitizeErrorMessage(stringifyError(error)), type: "string" },
      },
    });
  } finally {
    input.signal?.removeEventListener("abort", forwardAbort);
  }

  const effectiveError =
    iterationError !== undefined
      ? iterationError
      : abortController.signal.aborted && resultMessage?.subtype !== "success"
        ? (abortController.signal.reason ?? new Error("aborted"))
        : undefined;

  return {
    messages,
    resultMessage,
    resultText,
    status: resolveClaudeCodeStatus(resultMessage, effectiveError),
    stopReason: buildClaudeCodeStopReason(resultMessage, effectiveError),
    tokenUsage: extractClaudeCodeTokenUsage(resultMessage),
    ...(iterationError !== undefined && { iterationError }),
  };
}

async function notifyToolResults(
  message: ClaudeSdkMessage,
  toolUseNames: Map<string, string>,
  onToolResult?: (toolName: string) => void | Promise<void>,
): Promise<void> {
  const type = safeString(message.type, "");
  const inner = message.message;
  if (!isPlainObject(inner) || !Array.isArray(inner.content)) return;

  if (type === "assistant") {
    for (const block of inner.content) {
      if (!isPlainObject(block) || block.type !== "tool_use") continue;
      if (
        typeof block.id === "string" &&
        block.id.length > 0 &&
        typeof block.name === "string" &&
        block.name.length > 0
      ) {
        toolUseNames.set(block.id, block.name);
      }
    }
    return;
  }

  if (type === "user" && onToolResult) {
    for (const block of inner.content) {
      if (!isPlainObject(block) || block.type !== "tool_result") continue;
      const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (!toolUseId) continue;
      const name = toolUseNames.get(toolUseId);
      if (name) await onToolResult(name);
    }
  }
}

export function isClaudeCodeMaxTurnsError(value: unknown): boolean {
  const message = stringifyError(value);
  return /(?:maximum number of turns|max(?:imum)? turns|turn limit)/i.test(message);
}

function isClaudeErrorSubtype(resultMessage: ClaudeSdkMessage | undefined): boolean {
  return typeof resultMessage?.subtype === "string" && resultMessage.subtype.startsWith("error_");
}

export function resolveClaudeCodeStatus(
  resultMessage: ClaudeSdkMessage | undefined,
  iterationError: unknown,
): "completed" | "max_turns" | "sdk_error" {
  // The SDK reports turn exhaustion structurally on the result message; the
  // prose regex stays only for errors thrown before a result arrives.
  if (resultMessage?.subtype === "error_max_turns") return "max_turns";
  if (isClaudeCodeMaxTurnsError(iterationError)) return "max_turns";
  if (
    (iterationError !== undefined && iterationError !== null) ||
    resultMessage?.is_error === true ||
    isClaudeErrorSubtype(resultMessage)
  ) {
    return "sdk_error";
  }
  return "completed";
}

export function buildClaudeCodeStopReason(
  resultMessage: ClaudeSdkMessage | undefined,
  iterationError: unknown,
): string | undefined {
  if (iterationError !== undefined && iterationError !== null) {
    return sanitizeErrorMessage(stringifyError(iterationError) || "Claude Code session failed");
  }
  if (resultMessage?.is_error === true || isClaudeErrorSubtype(resultMessage)) {
    if (typeof resultMessage.result === "string" && resultMessage.result.trim()) {
      return sanitizeErrorMessage(resultMessage.result.trim());
    }
    if (Array.isArray(resultMessage.errors) && resultMessage.errors.length > 0) {
      const joined = resultMessage.errors
        .map((error) => safeString(error, ""))
        .filter((item) => item.length > 0)
        .join("\n")
        .trim();
      if (joined) return sanitizeErrorMessage(joined);
    }
    if (resultMessage.is_error === true) return "Claude Code returned an error result";
    return typeof resultMessage.subtype === "string" ? resultMessage.subtype : undefined;
  }
  return undefined;
}

export function extractClaudeCodeTokenUsage(
  resultMessage: ClaudeSdkMessage | undefined,
): ClaudeCodeTokenUsage {
  const usage = isPlainObject(resultMessage?.usage) ? resultMessage.usage : undefined;
  const inputTokens =
    readNumber(usage, "input_tokens") ?? sumModelUsage(resultMessage, "inputTokens");
  const outputTokens =
    readNumber(usage, "output_tokens") ?? sumModelUsage(resultMessage, "outputTokens");
  const cacheCreationInputTokens =
    readNumber(usage, "cache_creation_input_tokens") ??
    sumModelUsage(resultMessage, "cacheCreationInputTokens");
  const cacheReadInputTokens =
    readNumber(usage, "cache_read_input_tokens") ??
    sumModelUsage(resultMessage, "cacheReadInputTokens");
  const reported =
    [
      "input_tokens",
      "output_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
    ].some((key) => isTokenCount(usage?.[key])) ||
    (isPlainObject(resultMessage?.modelUsage) &&
      Object.values(resultMessage.modelUsage).some(
        (value) =>
          isPlainObject(value) &&
          ["inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens"].some(
            (key) => isTokenCount(value[key]),
          ),
      ));
  return {
    reported,
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    totalTokens: inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens,
  };
}

function sumModelUsage(resultMessage: ClaudeSdkMessage | undefined, key: string): number {
  if (!isPlainObject(resultMessage?.modelUsage)) return 0;
  let total = 0;
  for (const usage of Object.values(resultMessage.modelUsage)) {
    if (isPlainObject(usage)) total += readNumber(usage, key) ?? 0;
  }
  return total;
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  if (!record || !isTokenCount(record[key])) return undefined;
  return Number(record[key]) || 0;
}

export function buildClaudeCodeTranscript(messages: ClaudeSdkMessage[]): string {
  return messages
    .map((message) => summarizeClaudeCodeMessage(message).detail)
    .filter((detail): detail is string => Boolean(detail))
    .join("\n");
}

export function logClaudeCodeMessage(logger: HarnessLogger, message: ClaudeSdkMessage): void {
  const type = safeString(message.type, "unknown");
  const level = harnessEventLogLevel(type, {
    isError:
      (type === "result" && message.subtype !== undefined && message.subtype !== "success") ||
      message.is_error === true ||
      (type === "user" &&
        isPlainObject(message.message) &&
        Array.isArray(message.message.content) &&
        message.message.content.some(
          (block) =>
            isPlainObject(block) && block.type === "tool_result" && block.is_error === true,
        )),
    hasContent: type === "assistant" || type === "user" || type === "result",
  });
  if (level === undefined) return;
  const summary = summarizeClaudeCodeMessage(message);
  logger.log({
    category: "claude_code",
    message: summary.message,
    level,
    auxiliary: {
      type: { value: type, type: "string" },
      ...(summary.detail && { detail: { value: summary.detail, type: "string" } }),
    },
  });
}

export function summarizeClaudeCodeMessage(message: ClaudeSdkMessage): {
  message: string;
  detail?: string;
} {
  const type = safeString(message.type, "unknown");
  if (type === "assistant") {
    const rawText = extractText(message);
    const text = rawText !== undefined ? sanitizeErrorMessage(rawText) : undefined;
    return { message: text ? `assistant: ${clip(text, 500)}` : "assistant message", detail: text };
  }
  if (type === "user") {
    const rawText = extractText(message);
    const text = rawText !== undefined ? sanitizeErrorMessage(rawText) : undefined;
    return { message: text ? `user/tool: ${clip(text, 500)}` : "user/tool message", detail: text };
  }
  if (type === "result") {
    const detail =
      typeof message.result === "string" ? sanitizeErrorMessage(message.result) : undefined;
    return {
      message: sanitizeErrorMessage(`result: ${safeString(message.subtype, "done")}`),
      detail,
    };
  }
  const rawDetail = safeJson(message);
  return {
    message: sanitizeErrorMessage(`${type} message`),
    detail: rawDetail !== undefined ? sanitizeErrorMessage(rawDetail) : undefined,
  };
}

export function extractText(message: ClaudeSdkMessage): string | undefined {
  const content = message.message;
  if (!isPlainObject(content)) return undefined;
  const rawContent = content.content;
  if (typeof rawContent === "string") return rawContent;
  if (!Array.isArray(rawContent)) return undefined;
  const parts: string[] = [];
  for (const block of rawContent) {
    if (!isPlainObject(block)) continue;
    if (typeof block.text === "string") parts.push(block.text);
    else if (typeof block.name === "string") {
      parts.push(`[tool:${block.name}] ${safeJson(block.input) ?? ""}`.trim());
    } else if (typeof block.type === "string") {
      parts.push(`[${block.type}] ${safeJson(block) ?? ""}`.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

function safeString(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return safeJson(value) ?? Object.prototype.toString.call(value);
}
