import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FACADE_TOOLS } from "@browserbasehq/stagehand-integrations/facade";
import { STAGEHAND_TOOL_NAMES } from "../src/agent.js";
import {
  buildClaudeCodeStopReason,
  buildClaudeCodeTranscript,
  extractClaudeCodeTokenUsage,
  extractText,
  logClaudeCodeMessage,
  normalizeClaudeModel,
  resolveClaudeCodeStatus,
  runClaudeAgentSession,
  summarizeClaudeCodeMessage,
  type ClaudeAgentSdk,
  type ClaudeSdkMessage,
} from "../src/index.js";

const DEFAULT_SEED = 20261203;

function fcParams(defaultRuns = 100): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  return process.env.FC_UNSEEDED === "1" ? { numRuns } : { numRuns, seed: DEFAULT_SEED };
}

const secretArb = fc.oneof(
  fc
    .stringMatching(/^[A-Za-z0-9_-]{12,24}$/)
    .map((suffix) => ({ raw: `sk-${suffix}`, leak: suffix.slice(6) })),
  fc
    .stringMatching(/^[A-Za-z0-9]{10,20}$/)
    .map((suffix) => ({ raw: `bb_live_${suffix}`, leak: suffix.slice(4) })),
  fc
    .stringMatching(/^[A-Za-z0-9_-]{32,40}$/)
    .map((suffix) => ({ raw: `AIza${suffix}`, leak: suffix })),
  fc
    .stringMatching(/^[A-Za-z0-9._~+/=-]{12,24}$/)
    .map((token) => ({ raw: `Bearer ${token}`, leak: token })),
  fc
    .stringMatching(/^[A-Za-z0-9]{10,20}$/)
    .map((val) => ({ raw: `https://x.test?signingKey=${val}`, leak: val })),
);

describe("claude-code formal properties", () => {
  it("normalizeClaudeModel trims whitespace and strips a single leading provider prefix", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9._-]{1,20}$/),
        fc.option(fc.stringMatching(/^[a-z0-9_-]{1,12}$/), { nil: undefined }),
        fc.constantFrom("", " ", "  \t"),
        (modelId, provider, pad) => {
          const input = provider ? `${pad}${provider}/${modelId}${pad}` : `${pad}${modelId}${pad}`;
          expect(normalizeClaudeModel(input)).toBe(modelId);
        },
      ),
      fcParams(150),
    );
  });

  it("extractClaudeCodeTokenUsage guarantees finite non-negative counts (never -0) and exact totalTokens sum", () => {
    const weirdValArb = fc.oneof(
      fc.integer({ min: -5000, max: 5000 }),
      fc.double({ min: -100, max: 100, noNaN: false }),
      fc.constant(-0),
      fc.constant("-0"),
      fc.constant("0"),
      fc.constant("42"),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.constant(null),
      fc.constant(undefined),
      fc.string({ maxLength: 8 }),
    );

    const modelEntryArb = fc.record(
      {
        inputTokens: weirdValArb,
        outputTokens: weirdValArb,
        cacheCreationInputTokens: weirdValArb,
        cacheReadInputTokens: weirdValArb,
      },
      { requiredKeys: [] },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.record(
            {
              usage: fc.oneof(
                fc.constant(undefined),
                fc.constant([] as unknown),
                fc.record(
                  {
                    input_tokens: weirdValArb,
                    output_tokens: weirdValArb,
                    cache_creation_input_tokens: weirdValArb,
                    cache_read_input_tokens: weirdValArb,
                  },
                  { requiredKeys: [] },
                ),
              ),
              modelUsage: fc.oneof(
                fc.constant(undefined),
                fc.constant([] as unknown),
                fc.dictionary(fc.constantFrom("m1", "m2"), modelEntryArb),
              ),
            },
            { requiredKeys: [] },
          ),
        ),
        (msg) => {
          const usage = extractClaudeCodeTokenUsage(msg as ClaudeSdkMessage | undefined);
          for (const key of [
            "inputTokens",
            "outputTokens",
            "cacheCreationInputTokens",
            "cacheReadInputTokens",
            "totalTokens",
          ] as const) {
            expect(Number.isFinite(usage[key])).toBe(true);
            expect(usage[key]).toBeGreaterThanOrEqual(0);
            expect(Object.is(usage[key], -0)).toBe(false);
          }
          expect(usage.totalTokens).toBe(
            usage.inputTokens +
              usage.outputTokens +
              usage.cacheCreationInputTokens +
              usage.cacheReadInputTokens,
          );
        },
      ),
      fcParams(250),
    );
  });

  it("resolveClaudeCodeStatus and buildClaudeCodeStopReason handle error subtypes, falsy errors, and redact secrets", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.constantFrom(
          undefined,
          "success",
          "error_max_turns",
          "error_during_execution",
          "error_max_budget_usd",
        ),
        fc.boolean(),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.constant(""),
          fc.constant(0),
          fc.constant(false),
          fc.constant("max_turns_err"),
          fc.constant("plain_err"),
        ),
        ({ raw, leak }, subtype, isError, errMode) => {
          const iterationError =
            errMode === "max_turns_err"
              ? new Error(`Reached maximum number of turns ${raw}`)
              : errMode === "plain_err"
                ? new Error(`boom ${raw}`)
                : errMode;

          const resultMessage: ClaudeSdkMessage | undefined =
            subtype === undefined && !isError
              ? undefined
              : {
                  type: "result",
                  ...(subtype !== undefined && { subtype }),
                  is_error: isError,
                  result: `result text ${raw} turn limit`,
                  errors: [`err item ${raw}`],
                };

          const status = resolveClaudeCodeStatus(resultMessage, iterationError);
          const stopReason = buildClaudeCodeStopReason(resultMessage, iterationError);

          if (subtype === "error_max_turns" || errMode === "max_turns_err") {
            expect(status).toBe("max_turns");
          } else if (
            (iterationError !== undefined && iterationError !== null) ||
            isError ||
            (typeof subtype === "string" && subtype.startsWith("error_"))
          ) {
            expect(status).toBe("sdk_error");
          } else {
            expect(status).toBe("completed");
          }

          if (stopReason !== undefined) {
            expect(stopReason).not.toContain(leak);
          }
        },
      ),
      fcParams(200),
    );
  });

  it("summarizeClaudeCodeMessage, logClaudeCodeMessage, and buildClaudeCodeTranscript redact secrets across the 500-char boundary", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.integer({ min: 480, max: 505 }),
        fc.constantFrom("assistant", "user", "result", "system"),
        ({ raw, leak }, prefixLen, type) => {
          const text = `${"a".repeat(prefixLen)} ${raw} end`;
          const msg: ClaudeSdkMessage =
            type === "result"
              ? { type: "result", subtype: "success", result: text }
              : type === "system"
                ? { type: "system", detail: text }
                : { type, message: { content: [{ type: "text", text }] } };

          const summary = summarizeClaudeCodeMessage(msg);
          expect(summary.message).not.toContain(leak);
          if (summary.detail) expect(summary.detail).not.toContain(leak);

          const transcript = buildClaudeCodeTranscript([msg]);
          expect(transcript).not.toContain(leak);

          const logged: string[] = [];
          logClaudeCodeMessage(
            {
              log: (entry) => logged.push(JSON.stringify(entry)),
              warn: () => {},
              error: () => {},
            },
            msg,
          );
          for (const entry of logged) {
            expect(entry).not.toContain(leak);
          }
        },
      ),
      fcParams(120),
    );
  });

  it("extractText, summarizeClaudeCodeMessage, and buildClaudeCodeStopReason never throw on exotic values", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.self = nullProto;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const exotics: unknown[] = [
      null,
      undefined,
      "",
      0,
      Symbol("x"),
      BigInt(5),
      nullProto,
      circular,
    ];
    for (const val of exotics) {
      expect(() => extractText({ type: val, message: val })).not.toThrow();
      expect(() =>
        summarizeClaudeCodeMessage({ type: val, subtype: val, result: val, message: val }),
      ).not.toThrow();
      expect(() =>
        buildClaudeCodeStopReason({ type: "result", is_error: true, errors: [val] }, undefined),
      ).not.toThrow();
    }
  });

  it("runClaudeAgentSession enforces positive maxTurns, accurate tool_use attribution (no empty-id collision), abort cleanup, and stderr redaction", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            id: fc.constantFrom("", "t1", "t2", "t3"),
            name: fc.constantFrom("mcp__stagehand__run", "mcp__stagehand__snapshot"),
          }),
          { maxLength: 6 },
        ),
        fc.array(fc.constantFrom("", "t1", "t2", "t3", "unknown"), { maxLength: 6 }),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(0),
          fc.constant(-5),
          fc.constant(0.5),
          fc.constant(Number.NaN),
          fc.integer({ min: 1, max: 30 }),
        ),
        fc.boolean(),
        secretArb,
        async (toolUses, resultIds, maxTurns, preAborted, { raw, leak }) => {
          let capturedOptions: Record<string, unknown> | undefined;
          const stderrLogs: string[] = [];
          const observedTools: string[] = [];

          const controller = new AbortController();
          if (preAborted) controller.abort("stop-now");
          const attachedAbortListeners = new Set<EventListenerOrEventListenerObject>();
          let addedAbortListeners = 0;
          const origAdd = controller.signal.addEventListener.bind(controller.signal);
          const origRemove = controller.signal.removeEventListener.bind(controller.signal);
          controller.signal.addEventListener = ((
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            options?: boolean | AddEventListenerOptions,
          ) => {
            if (type === "abort" && listener) {
              addedAbortListeners += 1;
              attachedAbortListeners.add(listener);
            }
            return origAdd(type, listener, options);
          }) as typeof controller.signal.addEventListener;
          controller.signal.removeEventListener = ((
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            options?: boolean | EventListenerOptions,
          ) => {
            if (type === "abort" && listener) {
              attachedAbortListeners.delete(listener);
            }
            return origRemove(type, listener, options);
          }) as typeof controller.signal.removeEventListener;

          const sdk: ClaudeAgentSdk = {
            query: async function* (input) {
              capturedOptions = input.options;
              const stderrCb = input.options?.stderr as ((data: string) => void) | undefined;
              stderrCb?.(`stderr leak ${raw}`);
              if (preAborted) return;

              yield {
                type: "assistant",
                message: {
                  content: toolUses.map((tu) => ({
                    type: "tool_use",
                    id: tu.id,
                    name: tu.name,
                  })),
                },
              };
              yield {
                type: "user",
                message: {
                  content: resultIds.map((id) => ({
                    type: "tool_result",
                    ...(id ? { tool_use_id: id } : {}),
                  })),
                },
              };
              yield {
                type: "result",
                subtype: "success",
                result: "done",
                usage: { input_tokens: 5, output_tokens: 2 },
              };
            },
          };

          const result = await runClaudeAgentSession({
            prompt: "go",
            model: "anthropic/claude-sonnet-4-5",
            sdk,
            signal: controller.signal,
            logger: {
              log: (entry) => stderrLogs.push(JSON.stringify(entry)),
              warn: () => {},
              error: () => {},
            },
            session: { maxTurns },
            onToolResult: (name) => {
              observedTools.push(name);
            },
          });

          // maxTurns passed to SDK is always a positive integer
          const sentMaxTurns = capturedOptions?.maxTurns;
          expect(typeof sentMaxTurns).toBe("number");
          expect(Number.isInteger(sentMaxTurns)).toBe(true);
          expect(sentMaxTurns as number).toBeGreaterThanOrEqual(1);

          // Stderr logs never leak secrets
          for (const line of stderrLogs) {
            expect(line).not.toContain(leak);
          }

          if (preAborted) {
            expect(addedAbortListeners).toBe(0);
            expect(attachedAbortListeners.size).toBe(0);
            expect(result.status).toBe("sdk_error");
            expect(result.stopReason).toContain("stop-now");
          } else {
            // Abort forwarder was registered and detached after completion
            expect(addedAbortListeners).toBe(1);
            expect(attachedAbortListeners.size).toBe(0);
            const sdkAbortController = capturedOptions?.abortController as
              | AbortController
              | undefined;
            controller.abort("post-completion");
            expect(sdkAbortController?.signal.aborted).toBe(false);

            // Exact non-empty id -> last name attribution
            const expectedMap = new Map<string, string>();
            for (const tu of toolUses) {
              if (tu.id.length > 0) expectedMap.set(tu.id, tu.name);
            }
            const expectedObserved = resultIds
              .filter((id) => id.length > 0 && expectedMap.has(id))
              .map((id) => expectedMap.get(id)!);
            expect(observedTools).toEqual(expectedObserved);
            expect(result.status).toBe("completed");
          }
        },
      ),
      fcParams(80),
    );
  });

  it("STAGEHAND_TOOL_NAMES stays in exact parity with FACADE_TOOLS", () => {
    expect(STAGEHAND_TOOL_NAMES).toEqual(FACADE_TOOLS.map((t) => `mcp__stagehand__${t.name}`));
  });
});
