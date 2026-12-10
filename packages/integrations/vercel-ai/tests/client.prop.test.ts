import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { FACADE_TOOLS } from "@browserbasehq/stagehand-integrations/facade";

import "../src/agent.js";
import { buildFacadeClientEnv, createFacadeMCPClient } from "../src/client.js";

const DEFAULT_SEED = 20261205;

function fcParams(defaultRuns = 100): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  return process.env.FC_UNSEEDED === "1" ? { numRuns } : { numRuns, seed: DEFAULT_SEED };
}

type FacadeClient = Awaited<ReturnType<typeof createFacadeMCPClient>>;

describe("vercel-ai facade MCP client formal properties", () => {
  let client: FacadeClient | undefined;

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    client = undefined;
  });

  it("buildFacadeClientEnv enforces strict allowlist isolation, caller overrides, and prototype-pollution safety", () => {
    const varSuffixArb = fc.stringMatching(/^[A-Z0-9_]{1,10}$/);
    const valArb = fc.string({ minLength: 1, maxLength: 24 });

    fc.assert(
      fc.property(
        fc.dictionary(
          fc.oneof(
            varSuffixArb.map((s) => `STAGEHAND_${s}`),
            varSuffixArb.map((s) => `BROWSERBASE_${s}`),
            varSuffixArb.map((s) => `SECRET_${s}`),
            fc.constantFrom("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY"),
          ),
          fc.oneof(valArb, fc.constant(""), fc.constant(undefined)),
          { maxKeys: 12 },
        ),
        fc.dictionary(
          fc.oneof(
            varSuffixArb.map((s) => `STAGEHAND_${s}`),
            varSuffixArb.map((s) => `CUSTOM_${s}`),
            fc.constantFrom("__proto__", "constructor", "prototype"),
          ),
          fc.oneof(valArb, fc.constant(undefined as unknown as string)),
          { maxKeys: 8 },
        ),
        (hostEnv, overrideEnv) => {
          const jsonProto = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
            string,
            unknown
          >;
          const withProto = Object.assign(
            Object.create(null) as Record<string, string>,
            overrideEnv,
            jsonProto,
          );
          const merged = buildFacadeClientEnv({ env: withProto }, hostEnv);

          expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
          expect(Object.hasOwn(merged, "__proto__")).toBe(false);
          expect((merged as Record<string, unknown>).polluted).toBeUndefined();
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();

          for (const [key, value] of Object.entries(hostEnv)) {
            const allowlisted = /^(STAGEHAND_|BROWSERBASE_)/.test(key) && Boolean(value);
            const hasStringOverride =
              key !== "__proto__" &&
              key !== "constructor" &&
              key !== "prototype" &&
              Object.hasOwn(withProto, key) &&
              typeof withProto[key] === "string";

            if (hasStringOverride) {
              expect(merged[key]).toBe(withProto[key]);
            } else if (allowlisted) {
              expect(merged[key]).toBe(value);
            } else {
              expect(Object.hasOwn(merged, key)).toBe(false);
            }
          }

          for (const [key, value] of Object.entries(withProto)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") {
              expect(Object.hasOwn(merged, key)).toBe(false);
            } else if (typeof value === "string") {
              expect(merged[key]).toBe(value);
            }
          }
        },
      ),
      fcParams(200),
    );

    const parsedProtoPayload = JSON.parse(
      '{"__proto__":{"polluted":true},"STAGEHAND_OVERRIDE":"ok"}',
    ) as Record<string, string>;
    const mergedProto = buildFacadeClientEnv(
      { env: parsedProtoPayload },
      { STAGEHAND_BASE: "base" },
    );
    expect(Object.getPrototypeOf(mergedProto)).toBe(Object.prototype);
    expect(Object.hasOwn(mergedProto, "__proto__")).toBe(false);
    expect((mergedProto as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(mergedProto.STAGEHAND_OVERRIDE).toBe("ok");
    expect(mergedProto.STAGEHAND_BASE).toBe("base");
  });

  it("exposes exact FACADE_TOOLS surface, rejects invalid tool args cleanly, and supports idempotent double-close", async () => {
    client = await createFacadeMCPClient({
      env: { STAGEHAND_BROWSER: "invalid-prop-browser" },
    });
    const tools = await client.tools();
    const expectedNames = FACADE_TOOLS.map((t) => t.name).sort();
    expect(Object.keys(tools).sort()).toEqual(expectedNames);
    for (const contractTool of FACADE_TOOLS) {
      expect(tools[contractTool.name]?.description).toBe(contractTool.description);
    }

    const invalidRunInputs = [
      {},
      { code: "" },
      { actions: [] },
      { code: "1", actions: [{ op: "click", id: "1-1" }] },
      { actions: [{ kind: "click", ref: "1-1" }] },
    ];

    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...invalidRunInputs), async (input) => {
        const execute = tools.run?.execute;
        expect(execute).toBeDefined();
        const result = (await execute!(input as never, {
          toolCallId: "prop-call",
          messages: [],
          context: undefined,
        })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
        expect(result.isError).toBe(true);
        expect(result.content.length).toBeGreaterThan(0);
      }),
      fcParams(invalidRunInputs.length),
    );

    // Double close must be safe and idempotent
    await client.close();
    await client.close();
    client = undefined;
  });

  it("importing agent.ts does not auto-execute main or mutate process.exitCode", () => {
    expect(process.exitCode).toBeUndefined();
  });
});
