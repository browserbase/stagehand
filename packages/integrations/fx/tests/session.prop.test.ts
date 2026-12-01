import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessAdapterError } from "@browserbasehq/stagehand-integrations/harness";
import {
  buildFxTranscript,
  createFxProcessRunner,
  extractFxFinalAssistant,
  extractFxRecoverySteps,
  extractFxTokenUsage,
  extractFxToolSteps,
  FX_REASONING_EFFORTS,
  hydrateFxToolResults,
  logFxEvent,
  normalizeFxModel,
  parseFxAskOutput,
  parseFxEventsJsonl,
  parseFxReasoningEffort,
  resolveFxStatus,
  runFxSession,
  stringifyError,
  summarizeFxEvent,
  type FxEvent,
  type FxLogEvent,
  type FxToolCallRecord,
  type FxToolResultRecord,
  type FxToolStep,
} from "../src/index.js";

const DEFAULT_SEED = 20261201;

function fcParams(defaultRuns = 100): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  return process.env.FC_UNSEEDED === "1" ? { numRuns } : { numRuns, seed: DEFAULT_SEED };
}

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

const safeKeyArb = fc.string({ minLength: 1, maxLength: 16 });
const jsonPrimitiveArb = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.string({ maxLength: 40 }),
);
const plainObjectArb: fc.Arbitrary<Record<string, unknown>> = fc.dictionary(
  safeKeyArb,
  jsonPrimitiveArb,
  { maxKeys: 6 },
);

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
    .map((val) => ({ raw: `https://x.test?apiKey=${val}`, leak: val })),
);

describe("fx session formal properties", () => {
  it("parseFxEventsJsonl is total, rejects non-plain-object JSON values, and tolerates BOM/CRLF/garbage", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            plainObjectArb.map((obj) => JSON.stringify(obj)),
            fc.constant("[]"),
            fc.constant("[1,2,3]"),
            fc.constant("null"),
            fc.constant("42"),
            fc.constant('"hello"'),
            fc.constant("true"),
            fc.constant('{"__proto__":{"polluted":true},"kind":"x"}'),
            fc.constant('{"constructor":{"prototype":{"polluted":true}}}'),
            fc.string({ maxLength: 50 }),
            fc.constant(""),
            fc.constant("   \t  "),
          ),
          { maxLength: 20 },
        ),
        fc.constantFrom("\n", "\r\n"),
        fc.boolean(),
        (lines, sep, withBom) => {
          const raw = `${withBom ? "\uFEFF" : ""}${lines.join(sep)}`;
          const parsed = parseFxEventsJsonl(raw);
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
          for (const event of parsed) {
            expect(typeof event).toBe("object");
            expect(event).not.toBeNull();
            expect(Array.isArray(event)).toBe(false);
          }
        },
      ),
      fcParams(150),
    );
  });

  it("parseFxEventsJsonl preserves valid object sequences identically across LF, CRLF, blank lines, and BOM", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.dictionary(
            fc.stringMatching(/^[a-zA-Z0-9_]{1,10}$/),
            fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.boolean(), fc.constant(null)),
            { minKeys: 1, maxKeys: 4 },
          ),
          { maxLength: 15 },
        ),
        fc.constantFrom("\n", "\r\n"),
        fc.boolean(),
        (objs, sep, withBom) => {
          const text = `${withBom ? "\uFEFF" : ""}${objs.map((o) => JSON.stringify(o)).join(`${sep}${sep}`)}${sep}`;
          const parsed = parseFxEventsJsonl(text);
          expect(parsed).toEqual(objs);
        },
      ),
      fcParams(100),
    );
  });

  it("parseFxAskOutput accepts only plain objects and tolerates leading BOM and whitespace", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          plainObjectArb.map((obj) => ({ kind: "object" as const, raw: JSON.stringify(obj), obj })),
          fc
            .oneof(
              fc.array(jsonPrimitiveArb, { maxLength: 5 }),
              fc.integer(),
              fc.boolean(),
              fc.constant(null),
              fc.string({ maxLength: 30 }),
            )
            .map((val) => ({ kind: "non-object" as const, raw: JSON.stringify(val) })),
          fc.constant({ kind: "invalid" as const, raw: "{truncated" }),
          fc.constant({ kind: "invalid" as const, raw: "   \n\t  " }),
        ),
        fc.boolean(),
        (sample, withBom) => {
          const input = `${withBom ? "\uFEFF" : ""}  ${sample.raw}  `;
          const parsed = parseFxAskOutput(input);
          if (sample.kind === "object") {
            expect(parsed).toBeDefined();
            expect(Array.isArray(parsed)).toBe(false);
          } else {
            expect(parsed).toBeUndefined();
          }
        },
      ),
      fcParams(150),
    );
  });

  it("extractFxTokenUsage always returns finite non-negative counts (never -0) and valid optional total_cost", () => {
    const weirdValArb = fc.oneof(
      fc.integer({ min: -10_000, max: 10_000 }),
      fc.double({ min: -1000, max: 1000, noNaN: false }),
      fc.constant(-0),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.string({ maxLength: 12 }),
      fc.constant(null),
      fc.constant(undefined),
      fc.boolean(),
      fc.array(fc.integer(), { maxLength: 3 }),
    );
    const usageRecordArb = fc.record(
      {
        input_tokens: weirdValArb,
        output_tokens: weirdValArb,
        cache_read_tokens: weirdValArb,
        reasoning_tokens: weirdValArb,
        total_cost: weirdValArb,
      },
      { requiredKeys: [] },
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("history_turn_committed"),
              payload: fc.record(
                {
                  total_input_tokens: weirdValArb,
                  total_output_tokens: weirdValArb,
                },
                { requiredKeys: [] },
              ),
            }),
            fc.record({
              kind: fc.constant("usage_checkpointed"),
              payload: fc.record({ usage: usageRecordArb }),
            }),
          ),
          { maxLength: 5 },
        ),
        fc.oneof(
          fc.constant(undefined),
          usageRecordArb,
          fc.record({ snapshot: usageRecordArb }),
          fc.constant([] as unknown as Record<string, unknown>),
        ),
        (events, snapshot) => {
          const usage = extractFxTokenUsage(events as FxLogEvent[], snapshot);
          for (const key of [
            "input_tokens",
            "cached_input_tokens",
            "output_tokens",
            "reasoning_output_tokens",
          ] as const) {
            expect(Number.isFinite(usage[key])).toBe(true);
            expect(usage[key]).toBeGreaterThanOrEqual(0);
            expect(Object.is(usage[key], -0)).toBe(false);
          }
          if (usage.total_cost !== undefined) {
            expect(Number.isFinite(usage.total_cost)).toBe(true);
            expect(usage.total_cost).toBeGreaterThanOrEqual(0);
            expect(Object.is(usage.total_cost, -0)).toBe(false);
          }
        },
      ),
      fcParams(200),
    );
  });

  it("normalizeFxModel is idempotent, maps fx/default and blank strings to undefined, and converts dashed Anthropic versions", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("fx/default"),
          fc.constant(""),
          fc.constant("   \t  "),
          fc
            .tuple(
              fc.constantFrom("sonnet", "opus", "haiku"),
              fc.integer({ min: 1, max: 9 }),
              fc.integer({ min: 0, max: 9 }),
            )
            .map(([family, maj, min]) => `anthropic/claude-${family}-${maj}-${min}`),
          fc.string({ maxLength: 40 }),
        ),
        (raw) => {
          const first = normalizeFxModel(raw);
          if (raw.trim() === "" || raw.trim() === "fx/default") {
            expect(first).toBeUndefined();
          } else {
            expect(first).toBeDefined();
            expect(first).toBe(first!.trim());
            expect(normalizeFxModel(first!)).toBe(first);
          }
        },
      ),
      fcParams(150),
    );
  });

  it("parseFxReasoningEffort accepts known efforts case/whitespace-insensitively and rejects unknown strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), (raw) => {
        const normalized = raw.trim().toLowerCase();
        if (!normalized) {
          expect(parseFxReasoningEffort(raw)).toBeUndefined();
        } else if ((FX_REASONING_EFFORTS as readonly string[]).includes(normalized)) {
          expect(parseFxReasoningEffort(raw)).toBe(normalized);
        } else {
          expect(() => parseFxReasoningEffort(raw, "TEST_SRC")).toThrow(HarnessAdapterError);
        }
      }),
      fcParams(150),
    );
  });

  it("extractFxToolSteps & extractFxFinalAssistant handle arbitrary stream event orders without throwing", () => {
    const streamEventArb: fc.Arbitrary<FxLogEvent> = fc.oneof(
      fc.record({ event: fc.record({ user: fc.record({ text: fc.string({ maxLength: 20 }) }) }) }),
      fc.record({
        event: fc.record({ assistant: fc.record({ text: fc.string({ maxLength: 30 }) }) }),
      }),
      fc.record({
        event: fc.record({
          tool_call: fc.record({
            call_id: fc.constantFrom("c1", "c2", "c3", ""),
            tool_name: fc.constantFrom("mcp_stagehand_run", "mcp_stagehand_snapshot", "read_file"),
            arguments_json: fc.constant("{}"),
          }),
        }),
      }),
      fc.record({
        event: fc.record({
          tool_result: fc.record({
            call_id: fc.constantFrom("c1", "c2", "c3", "unknown", ""),
            tool_name: fc.constantFrom("mcp_stagehand_run", "read_file"),
            status: fc.constantFrom("success", "error"),
            output: fc.string({ maxLength: 20 }),
            completeness: fc.constantFrom("complete", "truncated"),
          }),
        }),
      }),
      fc.record({ event: fc.record({ turn_completed: fc.constant({}) }) }),
      fc.constant({ event: [] as unknown as Record<string, unknown> }),
    );

    fc.assert(
      fc.property(fc.array(streamEventArb, { maxLength: 25 }), (events) => {
        const steps = extractFxToolSteps(events);
        const totalCallsInEvents = events.filter(
          (e) =>
            typeof e.event === "object" &&
            e.event !== null &&
            !Array.isArray(e.event) &&
            "tool_call" in e.event,
        ).length;
        const totalCallsInSteps = steps.reduce((acc, s) => acc + s.tool_calls.length, 0);
        expect(totalCallsInSteps).toBe(totalCallsInEvents);
        const finalAssistant = extractFxFinalAssistant(events);
        expect(finalAssistant === undefined || typeof finalAssistant === "string").toBe(true);
      }),
      fcParams(150),
    );
  });

  it("extractFxRecoverySteps is total on arbitrary nested malformed shapes", () => {
    fc.assert(
      fc.property(fc.anything(), (raw) => {
        const steps = extractFxRecoverySteps(raw as Record<string, unknown> | undefined);
        expect(Array.isArray(steps)).toBe(true);
        for (const step of steps) {
          expect(typeof step.assistant).toBe("string");
          expect(Array.isArray(step.tool_calls)).toBe(true);
          expect(Array.isArray(step.tool_results)).toBe(true);
        }
      }),
      fcParams(150),
    );
  });

  it("hydrateFxToolResults is idempotent and resilient to corrupt or missing image/text artifacts", async () => {
    const resultArb: fc.Arbitrary<FxToolResultRecord> = fc.record(
      {
        tool_call_id: fc.constantFrom("c1", "c2"),
        tool_name: fc.constantFrom("mcp_stagehand_run", "mcp_stagehand_screenshot"),
        status: fc.constant("success"),
        output: fc.oneof(
          fc.constant(""),
          fc.constant("inline-output"),
          fc.constant(
            JSON.stringify({
              content: [
                { type: "text", text: "ok" },
                { type: "image", mimeType: "image/png" },
              ],
            }),
          ),
        ),
        output_handle: fc.oneof(fc.constant("a.txt"), fc.constant("missing.txt")),
        tool_image_handle: fc.oneof(
          fc.constant("img-valid.txt"),
          fc.constant("img-corrupt.txt"),
          fc.constant("img-missing.txt"),
        ),
        preview: fc.constantFrom("preview-text", ""),
      },
      { requiredKeys: ["status"] },
    );

    const stepArb: fc.Arbitrary<FxToolStep> = fc.record({
      assistant: fc.string({ maxLength: 20 }),
      tool_calls: fc.constant([] as FxToolCallRecord[]),
      tool_results: fc.array(resultArb, { maxLength: 4 }),
    });

    const artifacts = new Map<string, string>([
      [
        "a.txt",
        JSON.stringify({
          content: [{ type: "image", mimeType: "image/jpeg" }],
        }),
      ],
      ["img-valid.txt", JSON.stringify([{ type: "image", mimeType: "image/png", data: "BASE64" }])],
      ["img-corrupt.txt", "{not valid json"],
    ]);

    const readArtifact = async (ref: string) => artifacts.get(ref);

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { maxLength: 4 }), async (steps) => {
        const once = await hydrateFxToolResults(steps, readArtifact);
        const twice = await hydrateFxToolResults(once, readArtifact);
        expect(twice).toEqual(once);
        for (const step of once) {
          for (const res of step.tool_results) {
            expect(typeof res.output).toBe("string");
          }
        }
      }),
      fcParams(80),
    );
  });

  it("default session store blocks path traversal refs (.., ., slashes, backslashes, NUL) in tool-results", async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "fx-prop-traversal-"));
    tempDirs.push(home);
    const sessionDir = path.join(home, ".fx", "sessions", "sess-1");
    await fsp.mkdir(path.join(sessionDir, "tool-results"), { recursive: true });
    await fsp.writeFile(path.join(sessionDir, "secret.txt"), "TOP_SECRET_VALUE");
    await fsp.writeFile(path.join(home, "outside.txt"), "OUTSIDE_SECRET");

    const traversalRefs = [
      "..",
      ".",
      "../secret.txt",
      "../../outside.txt",
      "..\\secret.txt",
      "/etc/passwd",
      "sub/file.txt",
      "result.txt\0.png",
      "",
    ];

    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...traversalRefs), async (badRef) => {
        const recovery = {
          checkpoint: {
            execution: {
              tool_steps: [
                {
                  assistant: "",
                  tool_calls: [{ id: "c1", name: "mcp_stagehand_run", arguments_json: "{}" }],
                  tool_results: [
                    {
                      tool_call_id: "c1",
                      tool_name: "mcp_stagehand_run",
                      status: "success",
                      output: "",
                      output_handle: badRef,
                    },
                  ],
                },
              ],
            },
          },
        };
        await fsp.writeFile(path.join(sessionDir, "recovery.json"), JSON.stringify(recovery));
        const result = await runFxSession({
          prompt: "test",
          cwd: home,
          home,
          env: {},
          logger: silentLogger,
          runProcess: async () => ({
            stdout: JSON.stringify({ output: "ok", exit_code: 0 }),
            stderr: "",
            exitCode: 0,
          }),
        });
        const step = result.events.find(
          (e): e is Extract<FxEvent, { type: "tool_step" }> => e.type === "tool_step",
        );
        expect(step?.tool_results[0]?.output).toBe("");
        expect(step?.tool_results[0]?.output).not.toContain("TOP_SECRET_VALUE");
        expect(step?.tool_results[0]?.output).not.toContain("OUTSIDE_SECRET");
      }),
      fcParams(traversalRefs.length),
    );
  });

  it("resolveFxStatus always yields a non-empty stopReason for non-completed statuses and obeys precedence", () => {
    fc.assert(
      fc.property(
        fc.record({
          exitCode: fc.oneof(fc.constant(null), fc.constantFrom(0, 1, 2, 130)),
          signal: fc.oneof(fc.constant(null), fc.constant(undefined), fc.constant("SIGTERM")),
          ask: fc.oneof(
            fc.constant(undefined),
            fc.record(
              {
                output: fc.oneof(
                  fc.constant("ok"),
                  fc.constant("Agent step limit reached"),
                  fc.constant(""),
                ),
                error: fc.oneof(
                  fc.constant(undefined),
                  fc.constant("MissingCredentials"),
                  fc.constant("step limit exceeded"),
                ),
                exit_code: fc.oneof(fc.constant(undefined), fc.constantFrom(0, 1, 2)),
              },
              { requiredKeys: [] },
            ),
          ),
          terminalReason: fc.oneof(
            fc.constant(undefined),
            fc.constantFrom("completed", "step_limit", "cancelled", "timeout"),
          ),
          observedToolSteps: fc.integer({ min: 0, max: 10 }),
          maxAgentSteps: fc.oneof(fc.constant(undefined), fc.integer({ min: -2, max: 5 })),
          aborted: fc.boolean(),
          stderr: fc.string({ maxLength: 30 }),
        }),
        (input) => {
          const res = resolveFxStatus(input);
          if (input.aborted) {
            expect(res).toEqual({ status: "sdk_error", stopReason: "aborted" });
          } else if (input.exitCode === 130 || input.signal) {
            expect(res).toEqual({ status: "sdk_error", stopReason: "interrupted" });
          }
          if (res.status !== "completed") {
            expect(typeof res.stopReason).toBe("string");
            expect(res.stopReason!.length).toBeGreaterThan(0);
          }
        },
      ),
      fcParams(250),
    );
  });

  it("summarizeFxEvent, logFxEvent, and buildFxTranscript redact secrets even across the 500-char clip boundary", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.integer({ min: 485, max: 505 }),
        fc.constantFrom("assistant", "stderr", "tool_step", "ask_result"),
        ({ raw, leak }, prefixLen, eventKind) => {
          const text = `${"a".repeat(prefixLen)} ${raw} tail`;
          let event: FxEvent;
          if (eventKind === "assistant") {
            event = { type: "assistant", text };
          } else if (eventKind === "stderr") {
            event = { type: "stderr", line: text };
          } else if (eventKind === "tool_step") {
            event = {
              type: "tool_step",
              assistant: text,
              tool_calls: [{ id: "1", name: "mcp_stagehand_run", arguments_json: text }],
              tool_results: [{ tool_call_id: "1", status: "success", output: text }],
            };
          } else {
            event = { type: "ask_result", ask: { output: text, error: text } };
          }

          const summary = summarizeFxEvent(event);
          expect(summary.message).not.toContain(leak);
          if (summary.detail) expect(summary.detail).not.toContain(leak);

          const transcript = buildFxTranscript([event]);
          expect(transcript).not.toContain(leak);

          const logged: string[] = [];
          logFxEvent(
            {
              log: (entry) => logged.push(JSON.stringify(entry)),
              warn: () => {},
              error: () => {},
            },
            event,
          );
          for (const entry of logged) {
            expect(entry).not.toContain(leak);
          }
        },
      ),
      fcParams(100),
    );
  });

  it("stringifyError never throws on exotic JS values", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.self = nullProto;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const samples: unknown[] = [
      null,
      undefined,
      "",
      0,
      false,
      new Error("boom"),
      new Error(""),
      Symbol("sym"),
      BigInt(42),
      nullProto,
      circular,
    ];
    for (const sample of samples) {
      expect(typeof stringifyError(sample)).toBe("string");
    }
  });

  it("chunked JSONL streaming in runFxSession matches single-shot parsing and deduplicates observedToolCallKeys", async () => {
    const callIdArb = fc.constantFrom("c1", "c2", "c3", "c4");
    const toolNameArb = fc.constantFrom("mcp_stagehand_run", "mcp_stagehand_snapshot", "read_file");

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(callIdArb, toolNameArb), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 80, max: 350 }),
        async (calls, chunkSize) => {
          const logLines: string[] = [
            JSON.stringify({ event: { user: { text: "go" } } }),
            JSON.stringify({ event: { assistant: { text: "working" } } }),
          ];
          for (const [id, name] of calls) {
            logLines.push(
              JSON.stringify({
                event: {
                  tool_call: { call_id: id, tool_name: name, arguments_json: "{}" },
                },
              }),
            );
            logLines.push(
              JSON.stringify({
                event: {
                  tool_result: {
                    call_id: id,
                    tool_name: name,
                    status: "success",
                    output: `out-${id}`,
                    completeness: "complete",
                  },
                },
              }),
            );
          }
          logLines.push(JSON.stringify({ event: { assistant: { text: "final answer" } } }));
          logLines.push(JSON.stringify({ event: { turn_completed: {} } }));
          const fullText = `${logLines.join("\n")}\n`;

          let cursor = 0;
          let release!: () => void;
          const doneStreaming = new Promise<void>((resolve) => {
            release = resolve;
          });
          const seenInCallback: string[] = [];

          const result = await runFxSession({
            prompt: "go",
            cwd: "/fake/cwd",
            home: "/fake/home",
            env: {},
            logger: silentLogger,
            pollIntervalMs: 0,
            onToolStep: (call) => {
              if (typeof call.id === "string") seenInCallback.push(call.id);
            },
            runProcess: async () => {
              await doneStreaming;
              return {
                stdout: JSON.stringify({ final_output: "final answer", exit_code: 0 }),
                stderr: "",
                exitCode: 0,
              };
            },
            store: {
              waitForSessionDir: async () => "/fake/session",
              readEventsJsonl: async () => fullText,
              readEventsJsonlChunk: async (_dir, offset) => {
                const next = Math.min(fullText.length, offset + chunkSize);
                cursor = next;
                if (cursor >= fullText.length) release();
                return { text: fullText.slice(offset, next), nextOffset: next };
              },
            },
          });

          // Deduplication invariant: observedToolCallKeys has no duplicates
          expect(new Set(result.observedToolCallKeys).size).toBe(
            result.observedToolCallKeys.length,
          );
          expect(seenInCallback).toEqual(result.observedToolCallKeys);

          // Every call from fullText is reconstructed identically to single-shot parse
          const expectedSteps = extractFxToolSteps(parseFxEventsJsonl(fullText));
          const actualSteps = result.events
            .filter((e): e is Extract<FxEvent, { type: "tool_step" }> => e.type === "tool_step")
            .map(({ assistant, tool_calls, tool_results }) => ({
              assistant,
              tool_calls,
              tool_results,
            }));
          expect(actualSteps).toEqual(expectedSteps);
          expect(result.finalMessage).toBe("final answer");
          expect(result.status).toBe("completed");
        },
      ),
      fcParams(40),
    );
  });

  it("createFxProcessRunner preserves CRLF/LF stderr lines across arbitrary chunk splits and survives stdin EPIPE", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-zA-Z0-9 _:-]{1,16}$/), { minLength: 1, maxLength: 6 }),
        fc.constantFrom("\n", "\r\n"),
        fc.integer({ min: 1, max: 10 }),
        fc.boolean(),
        async (lines, sep, chunkSize, emitEpipe) => {
          const hooks = new EventEmitter();
          const tracked = new Set<ChildProcess>();
          const runner = createFxProcessRunner(
            {
              spawnProcess: (() => {
                const child = new EventEmitter() as unknown as ChildProcess;
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                const stdin = new PassThrough();
                Object.assign(child, {
                  pid: 9999,
                  stdout,
                  stderr,
                  stdin,
                  kill: () => true,
                });
                queueMicrotask(() => {
                  if (emitEpipe) stdin.emit("error", new Error("EPIPE"));
                  const payload = lines.join(sep);
                  for (let i = 0; i < payload.length; i += chunkSize) {
                    stderr.write(payload.slice(i, i + chunkSize));
                  }
                  stderr.end();
                  stdout.end('{"output":"ok","exit_code":0}');
                  child.emit("close", 0, null);
                });
                return child;
              }) as unknown as typeof spawn,
              killProcess: (() => true) as unknown as typeof process.kill,
              processHooks: hooks as unknown as Pick<NodeJS.Process, "on">,
            },
            tracked,
          );

          const received: string[] = [];
          const res = await runner({
            bin: "fx",
            args: ["ask"],
            cwd: "/fake",
            env: {},
            stdin: "prompt",
            signal: new AbortController().signal,
            onStderrLine: (line) => received.push(line),
          });
          expect(res.exitCode).toBe(0);
          expect(received).toEqual(lines);
          expect(tracked.size).toBe(0);
        },
      ),
      fcParams(60),
    );
  });
});
