import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { reportMastraResult } from "../src/agent.js";
import { facadeMcpServer } from "../src/facade.js";
import {
  buildMastraTranscript,
  compactMastraEvent,
  extractMastraTokenUsage,
  logMastraEvent,
  normalizeMastraModel,
  resolveMastraModel,
  resolveMastraStatus,
  runMastraSession,
  stringifyError,
  summarizeMastraEvent,
  type MastraEvent,
  type MastraSdk,
} from "../src/index.js";

const DEFAULT_SEED = 20261202;

function fcParams(defaultRuns = 100): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  return process.env.FC_UNSEEDED === "1" ? { numRuns } : { numRuns, seed: DEFAULT_SEED };
}

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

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

describe("mastra formal properties", () => {
  it("normalizeMastraModel is idempotent and handles default, bare, prefixed, and blank models", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("mastra/default"),
          fc.constant("  mastra/default  "),
          fc.constant(""),
          fc.constant("   "),
          fc.stringMatching(/^[a-z0-9._-]{1,20}$/),
          fc
            .tuple(
              fc.constantFrom("openai", "anthropic", "google", "xai", "gateway", "vercel", "other"),
              fc.stringMatching(/^[a-zA-Z0-9._:/-]{0,25}$/),
            )
            .map(([p, m]) => `${p}/${m}`),
          fc.string({ maxLength: 40 }),
        ),
        (raw) => {
          const normalized = normalizeMastraModel(raw);
          expect(normalized).toBe(normalized.trim());
          expect(normalizeMastraModel(normalized)).toBe(normalized);
          if (raw.trim() === "mastra/default") {
            expect(normalized).toBe("openai/gpt-5.4-mini");
          } else if (raw.trim() === "") {
            expect(normalized).toBe("");
          } else if (!raw.trim().includes("/")) {
            expect(normalized).toBe(`openai/${raw.trim()}`);
          }
        },
      ),
      fcParams(200),
    );
  });

  it("resolveMastraModel respects gateway overrides, empty-id guards, and non-empty API key fallback", () => {
    const providerArb = fc.constantFrom(
      "openai",
      "anthropic",
      "google",
      "xai",
      "vercel",
      "gateway",
      "mistral",
    );
    const idArb = fc.oneof(
      fc.constant(""),
      fc.constant("   "),
      fc.stringMatching(/^[a-z0-9._-]{1,20}$/),
    );
    const keyValArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(""),
      fc.constant("   "),
      fc.constant("valid-key"),
    );

    fc.assert(
      fc.property(
        providerArb,
        idArb,
        fc.record({
          MASTRA_FORCE_GATEWAY: fc.constantFrom(undefined, "", "0", "1", " 1 "),
          OPENAI_API_KEY: keyValArb,
          ANTHROPIC_API_KEY: keyValArb,
          GOOGLE_GENERATIVE_AI_API_KEY: keyValArb,
          GEMINI_API_KEY: keyValArb,
          GOOGLE_API_KEY: keyValArb,
          XAI_API_KEY: keyValArb,
        }),
        (provider, id, env) => {
          const model = `${provider}/${id}`;
          const resolved = resolveMastraModel(model, env);
          const normalized = normalizeMastraModel(model);
          const forcedGateway = (env.MASTRA_FORCE_GATEWAY ?? "").trim() === "1";
          const hasNonEmptyId = id.trim().length > 0;

          if (
            forcedGateway ||
            provider === "vercel" ||
            provider === "gateway" ||
            provider === "mistral" ||
            !hasNonEmptyId
          ) {
            expect(resolved).toBe(normalized);
            return;
          }

          const hasKey =
            provider === "openai"
              ? Boolean(env.OPENAI_API_KEY?.trim())
              : provider === "anthropic"
                ? Boolean(env.ANTHROPIC_API_KEY?.trim())
                : provider === "xai"
                  ? Boolean(env.XAI_API_KEY?.trim())
                  : Boolean(
                      env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
                      env.GEMINI_API_KEY?.trim() ||
                      env.GOOGLE_API_KEY?.trim(),
                    );

          if (hasKey) {
            expect(typeof resolved).toBe("object");
            expect((resolved as { modelId: string }).modelId).toBe(id.trim());
          } else {
            expect(resolved).toBe(normalized);
          }
        },
      ),
      fcParams(300),
    );
  });

  it("extractMastraTokenUsage always yields finite non-negative token counts (never -0) and valid totalTokens", () => {
    const weirdValArb = fc.oneof(
      fc.integer({ min: -10_000, max: 10_000 }),
      fc.double({ min: -1000, max: 1000, noNaN: false }),
      fc.constant(-0),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.string({ maxLength: 10 }),
      fc.constant(null),
      fc.constant(undefined),
      fc.boolean(),
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.record(
            {
              inputTokens: weirdValArb,
              outputTokens: weirdValArb,
              reasoningTokens: weirdValArb,
              cachedInputTokens: weirdValArb,
              totalTokens: weirdValArb,
            },
            { requiredKeys: [] },
          ),
        ),
        (raw) => {
          const usage = extractMastraTokenUsage(raw);
          for (const key of [
            "inputTokens",
            "outputTokens",
            "reasoningTokens",
            "cachedInputTokens",
            "totalTokens",
          ] as const) {
            expect(Number.isFinite(usage[key])).toBe(true);
            expect(usage[key]).toBeGreaterThanOrEqual(0);
            expect(Object.is(usage[key], -0)).toBe(false);
          }
          if (usage.totalTokens === 0) {
            expect(usage.inputTokens + usage.outputTokens).toBe(0);
          }
        },
      ),
      fcParams(250),
    );
  });

  it("compactMastraEvent is idempotent, strips large metadata on non-retained events, and never throws", () => {
    const eventArb: fc.Arbitrary<MastraEvent> = fc.record({
      type: fc.constantFrom(
        "tool-call",
        "tool-result",
        "tool-error",
        "text-delta",
        "reasoning-delta",
        "error",
        "abort",
        "step-start",
        "step-finish",
        "finish",
        "custom-unknown",
      ),
      runId: fc.option(fc.string({ maxLength: 12 }), { nil: undefined }),
      payload: fc.oneof(
        fc.constant(undefined),
        fc.constant([] as unknown),
        fc.record(
          {
            stepResult: fc.constant({ reason: "stop" }),
            reason: fc.constant("done"),
            toolName: fc.constant("stagehand_run"),
            toolCallId: fc.constant("c1"),
            output: fc.constant({
              usage: { inputTokens: 3, outputTokens: 2 },
              huge: "x".repeat(500),
            }),
            metadata: fc.constant({ request: { body: "BIG_BODY" } }),
            messages: fc.constant([{ role: "user", content: "BIG_MSG" }]),
          },
          { requiredKeys: [] },
        ),
      ),
    });

    fc.assert(
      fc.property(eventArb, (event) => {
        const once = compactMastraEvent(event);
        const twice = compactMastraEvent(once);
        expect(twice).toEqual(once);
        if (
          event.type === "step-start" ||
          event.type === "step-finish" ||
          event.type === "finish"
        ) {
          const serialized = JSON.stringify(once);
          expect(serialized).not.toContain("BIG_BODY");
          expect(serialized).not.toContain("BIG_MSG");
        }
      }),
      fcParams(150),
    );
  });

  it("summarizeMastraEvent, logMastraEvent, and buildMastraTranscript redact secrets even across the 500-char clip boundary", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.integer({ min: 480, max: 505 }),
        fc.constantFrom(
          "tool-call",
          "tool-result",
          "tool-error",
          "text-delta",
          "reasoning-delta",
          "error",
        ),
        ({ raw, leak }, prefixLen, type) => {
          const text = `${"x".repeat(prefixLen)} ${raw} tail`;
          const event: MastraEvent = {
            type,
            payload: {
              toolName: "stagehand_run",
              args: { text },
              result: { content: [{ type: "text", text }] },
              error: text,
              text,
            },
          };

          const summary = summarizeMastraEvent(event);
          expect(summary.message).not.toContain(leak);
          if (summary.detail) expect(summary.detail).not.toContain(leak);

          const transcript = buildMastraTranscript([event]);
          expect(transcript).not.toContain(leak);

          const logged: Array<{ auxiliary?: { detail?: { value?: string } } }> = [];
          logMastraEvent(
            {
              log: (entry) => logged.push(entry as { auxiliary?: { detail?: { value?: string } } }),
              warn: () => {},
              error: () => {},
            },
            event,
          );
          for (const entry of logged) {
            expect(JSON.stringify(entry)).not.toContain(leak);
            const detailVal = entry.auxiliary?.detail?.value;
            if (detailVal !== undefined) {
              expect(detailVal.length).toBeLessThanOrEqual(2_000);
            }
          }
        },
      ),
      fcParams(120),
    );
  });

  it("stringifyError and summarizeMastraEvent never throw on exotic values (null-proto, circular, Symbol)", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.self = nullProto;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const exotics: unknown[] = [
      null,
      undefined,
      "",
      0,
      false,
      Symbol("s"),
      BigInt(1),
      nullProto,
      circular,
    ];
    for (const val of exotics) {
      expect(typeof stringifyError(val)).toBe("string");
      expect(() =>
        summarizeMastraEvent({
          type: val,
          payload: { toolName: "t", result: val, error: val, stepResult: { reason: val } },
        }),
      ).not.toThrow();
    }
  });

  it("resolveMastraStatus classifies falsy thrown errors as sdk_error and enforces exact status precedence", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.constant(""),
          fc.constant(0),
          fc.constant(false),
          fc.constant(new Error("e")),
        ),
        fc.oneof(fc.constant(undefined), fc.constant(""), fc.constant("boom")),
        fc.oneof(fc.constant(undefined), fc.constantFrom("stop", "tool-calls", "length", "other")),
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 1, max: 10 }),
        (iterationError, stopReason, finishReason, stepCount, maxSteps) => {
          const status = resolveMastraStatus({
            iterationError,
            stopReason,
            finishReason,
            stepCount,
            maxSteps,
          });
          if (iterationError !== undefined && iterationError !== null) {
            expect(status).toBe("sdk_error");
          } else if (stopReason) {
            expect(status).toBe("sdk_error");
          } else if (
            finishReason === "tool-calls" ||
            (stepCount >= maxSteps && finishReason !== "stop")
          ) {
            expect(status).toBe("max_turns");
          } else {
            expect(status).toBe("completed");
          }
        },
      ),
      fcParams(200),
    );
  });

  it("reportMastraResult redacts secrets in stopReason, iterationError, and finalText", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.constantFrom("max_turns" as const, "sdk_error" as const),
        fc.boolean(),
        ({ raw, leak }, status, useStopReason) => {
          let thrown = "";
          try {
            reportMastraResult({
              status,
              finalText: `last ${raw}`,
              ...(useStopReason
                ? { stopReason: `reason ${raw}` }
                : { iterationError: new Error(`err ${raw}`) }),
            });
          } catch (error) {
            thrown = error instanceof Error ? error.message : String(error);
          }
          expect(thrown).toContain(`Agent did not finish (${status}):`);
          expect(thrown).not.toContain(leak);
        },
      ),
      fcParams(100),
    );
  });

  it("facadeMcpServer only forwards allowlisted STAGEHAND_/BROWSERBASE_ env vars", () => {
    const saved = { ...process.env };
    const envSafeValArb = fc.stringMatching(/^[ -~]{1,16}$/);
    try {
      fc.assert(
        fc.property(
          fc.stringMatching(/^[A-Z]{3,8}$/),
          envSafeValArb,
          envSafeValArb,
          (suffix, allowedVal, secretVal) => {
            const allowedKey = `STAGEHAND_PROP_${suffix}`;
            const secretKey = `SECRET_PROP_${suffix}`;
            process.env[allowedKey] = allowedVal;
            process.env[secretKey] = secretVal;
            try {
              const server = facadeMcpServer();
              expect(server.env?.[allowedKey]).toBe(allowedVal);
              expect(server.env).not.toHaveProperty(secretKey);
            } finally {
              delete process.env[allowedKey];
              delete process.env[secretKey];
            }
          },
        ),
        fcParams(50),
      );
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in saved)) delete process.env[k];
      }
      Object.assign(process.env, saved);
    }
  });

  it("runMastraSession stateful lifecycle: unique MCP IDs, guaranteed single disconnect, exact text/step/usage accounting, and no unhandledRejection on rejected stream.text", async () => {
    type Action =
      | { kind: "text"; text: string }
      | { kind: "tool-call"; name: string }
      | { kind: "tool-result"; name: string }
      | { kind: "tool-error"; name: string }
      | { kind: "step-finish"; inTok: number; outTok: number }
      | { kind: "finish"; reason: string; inTok?: number; outTok?: number }
      | { kind: "error"; msg: string };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({ kind: fc.constant("text" as const), text: fc.string({ maxLength: 15 }) }),
      fc.record({
        kind: fc.constant("tool-call" as const),
        name: fc.constantFrom("run", "snapshot"),
      }),
      fc.record({
        kind: fc.constant("tool-result" as const),
        name: fc.constantFrom("run", "snapshot"),
      }),
      fc.record({
        kind: fc.constant("tool-error" as const),
        name: fc.constantFrom("run", "snapshot"),
      }),
      fc.record({
        kind: fc.constant("step-finish" as const),
        inTok: fc.integer({ min: 0, max: 50 }),
        outTok: fc.integer({ min: 0, max: 50 }),
      }),
      fc.record({
        kind: fc.constant("finish" as const),
        reason: fc.constantFrom("stop", "tool-calls"),
        inTok: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
        outTok: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
      }),
      fc.record({ kind: fc.constant("error" as const), msg: fc.constantFrom("boom", "") }),
    );

    const seenIds = new Set<string>();

    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { maxLength: 15 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (actions, rejectStreamText, attachStreamEmptyError, disconnectFails, useMcp) => {
          let disconnects = 0;
          const observedTools: string[] = [];

          const events: MastraEvent[] = actions.map((a) => {
            switch (a.kind) {
              case "text":
                return { type: "text-delta", payload: { text: a.text } };
              case "tool-call":
                return { type: "tool-call", payload: { toolName: a.name, args: {} } };
              case "tool-result":
                return { type: "tool-result", payload: { toolName: a.name, result: "ok" } };
              case "tool-error":
                return { type: "tool-error", payload: { toolName: a.name, error: "err" } };
              case "step-finish":
                return {
                  type: "step-finish",
                  payload: { output: { usage: { inputTokens: a.inTok, outputTokens: a.outTok } } },
                };
              case "finish":
                return {
                  type: "finish",
                  payload: {
                    stepResult: { reason: a.reason },
                    output:
                      a.inTok !== undefined || a.outTok !== undefined
                        ? {
                            usage: {
                              ...(a.inTok !== undefined && { inputTokens: a.inTok }),
                              ...(a.outTok !== undefined && { outputTokens: a.outTok }),
                            },
                          }
                        : undefined,
                  },
                };
              case "error":
                return { type: "error", payload: { error: a.msg } };
              default: {
                const _exhaustive: never = a;
                return _exhaustive;
              }
            }
          });

          const sdk: MastraSdk = {
            createAgent: () => ({
              stream: async () => ({
                fullStream: (async function* () {
                  yield* events;
                })(),
                text: rejectStreamText
                  ? Promise.reject(new Error("stream.text rejected"))
                  : Promise.resolve("fallback"),
                ...(attachStreamEmptyError && { error: new Error("") }),
              }),
            }),
            createMcpClient: (options) => {
              if (options.id) {
                expect(seenIds.has(options.id)).toBe(false);
                seenIds.add(options.id);
              }
              return {
                listToolsWithErrors: async () => ({ tools: {}, errors: {} }),
                disconnect: async () => {
                  disconnects += 1;
                  if (disconnectFails) throw new Error("disconnect failed");
                },
              };
            },
            createTool: (o) => o,
          };

          const result = await runMastraSession({
            prompt: "go",
            model: "openai/gpt-5.4-mini",
            logger: silentLogger,
            sdk,
            session: {
              maxSteps: 10,
              ...(useMcp && { mcpServers: { stagehand: { command: "node" } } }),
            },
            onToolResult: (name) => {
              observedTools.push(name);
            },
          });

          expect(disconnects).toBe(useMcp ? 1 : 0);
          expect(result.stepCount).toBe(actions.filter((a) => a.kind === "step-finish").length);
          expect(observedTools).toEqual(
            actions
              .filter(
                (a): a is Extract<Action, { kind: "tool-result" | "tool-error" }> =>
                  a.kind === "tool-result" || a.kind === "tool-error",
              )
              .map((a) => a.name),
          );
          if (attachStreamEmptyError || actions.some((a) => a.kind === "error")) {
            expect(result.status).toBe("sdk_error");
          }
          expect(result.tokenUsage.inputTokens).toBeGreaterThanOrEqual(0);
          expect(result.tokenUsage.outputTokens).toBeGreaterThanOrEqual(0);
          expect(result.tokenUsage.totalTokens).toBeGreaterThanOrEqual(0);
        },
      ),
      fcParams(60),
    );
  });

  it("runMastraSession classifies thrown null, undefined, and other falsy values as sdk_error", async () => {
    for (const thrown of [null, undefined, "", 0, false] as unknown[]) {
      for (const phase of ["stream", "iterate"] as const) {
        const sdk: MastraSdk = {
          createAgent: () => ({
            stream: async () => {
              if (phase === "stream") {
                throw thrown;
              }
              return {
                fullStream: (async function* () {
                  yield { type: "text-delta", payload: { text: "partial" } };
                  throw thrown;
                })(),
              };
            },
          }),
          createMcpClient: () => ({
            listToolsWithErrors: async () => ({ tools: {}, errors: {} }),
            disconnect: async () => {},
          }),
          createTool: (o) => o,
        };

        const result = await runMastraSession({
          prompt: "go",
          model: "openai/gpt-5.4-mini",
          logger: silentLogger,
          sdk,
          session: {},
        });
        expect(result.status).toBe("sdk_error");
        expect(result.stopReason).toBeTruthy();
        expect(() => reportMastraResult(result)).toThrow("Agent did not finish (sdk_error):");
      }
    }
  });
});
