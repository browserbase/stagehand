import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as middleware from "../src/index.js";

const DEFAULT_SEED = 20261206;

function fcParams(defaultRuns = 100): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  return process.env.FC_UNSEEDED === "1" ? { numRuns } : { numRuns, seed: DEFAULT_SEED };
}

const jsonValueArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: -1_000_000, max: 1_000_000 }),
    fc.string({ maxLength: 24 }),
    fc.array(tie("value"), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 10 }), tie("value"), { maxKeys: 4 }),
  ),
})).value;

function permuteKeys(value: unknown, reverse: boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => permuteKeys(v, reverse));
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const ordered = reverse ? [...entries].reverse() : entries;
    const out: Record<string, unknown> = {};
    for (const [k, v] of ordered) {
      out[k] = permuteKeys(v, reverse);
    }
    return out;
  }
  return value;
}

function assertDeepFrozen(value: unknown): void {
  if (value !== null && typeof value === "object") {
    expect(Object.isFrozen(value)).toBe(true);
    for (const child of Object.values(value as Record<string, unknown>)) {
      assertDeepFrozen(child);
    }
  }
}

describe("stagehand-middleware formal properties", () => {
  it("exports the complete facade contract surface", () => {
    expect(middleware.FACADE_TOOLS.map((t) => t.name)).toEqual(["run", "snapshot", "screenshot"]);
    expect(middleware.FACADE_LEGACY_TOOLS.map((t) => t.name)).toEqual([
      "run",
      "snapshot",
      "screenshot",
    ]);
    expect(typeof middleware.canonicalJson).toBe("function");
    expect(typeof middleware.facadeBundle).toBe("function");
    expect(typeof middleware.StagehandFacadeTools).toBe("function");
    expect(typeof middleware.stagehandFacadeConfigFromEnv).toBe("function");
    expect(typeof middleware.createPlaywrightCompatRuntime).toBe("function");
  });

  it("canonicalJson is key-order invariant, idempotent, and round-trips through JSON.parse", () => {
    fc.assert(
      fc.property(jsonValueArb, (value) => {
        const canonical = middleware.canonicalJson(value);
        const reversed = middleware.canonicalJson(permuteKeys(value, true));
        expect(canonical).toBe(reversed);

        const reparsed = JSON.parse(canonical) as unknown;
        expect(reparsed).toEqual(JSON.parse(JSON.stringify(value)));
        expect(middleware.canonicalJson(reparsed)).toBe(canonical);
      }),
      fcParams(200),
    );
  });

  it("facadeBundle sha256 matches canonicalJson({ sources, contract }), is version-invariant, and deep-freezes all fields", () => {
    const baseline = middleware.facadeBundle("0.0.0");
    assertDeepFrozen(baseline);
    const expectedSha = createHash("sha256")
      .update(
        middleware.canonicalJson({
          sources: baseline.sources,
          contract: baseline.contract,
        }),
      )
      .digest("hex");
    expect(baseline.sha256).toBe(expectedSha);

    fc.assert(
      fc.property(fc.string({ maxLength: 32 }), (version) => {
        const bundle = middleware.facadeBundle(version);
        expect(bundle.version).toBe(middleware.FACADE_BUNDLE_VERSION);
        expect(bundle.packageVersion).toBe(version);
        expect(bundle.sha256).toBe(expectedSha);
      }),
      fcParams(50),
    );
  });

  it("CodeModeRunInputSchema enforces strict code XOR actions exclusivity and rejects unknown keys", () => {
    const nonEmptyStr = fc.string({ minLength: 1, maxLength: 20 });
    const validActionArb = fc.oneof(
      fc.record({ op: fc.constant("click" as const), id: nonEmptyStr }),
      fc.record({ op: fc.constant("hover" as const), id: nonEmptyStr }),
      fc.record({
        op: fc.constant("fill" as const),
        id: nonEmptyStr,
        value: fc.string({ maxLength: 20 }),
      }),
      fc.record({
        op: fc.constant("type" as const),
        id: nonEmptyStr,
        text: fc.string({ maxLength: 20 }),
        delay: fc.option(fc.double({ min: 0, max: 1000, noNaN: true }), { nil: undefined }),
      }),
      fc.record({ op: fc.constant("press" as const), id: nonEmptyStr, key: nonEmptyStr }),
      fc.record({
        op: fc.constant("select" as const),
        id: nonEmptyStr,
        values: fc.oneof(
          fc.string({ maxLength: 20 }),
          fc.array(fc.string({ maxLength: 20 }), { minLength: 1, maxLength: 3 }),
        ),
      }),
    );

    fc.assert(
      fc.property(
        nonEmptyStr,
        fc.array(validActionArb, { minLength: 1, maxLength: 4 }),
        (code, actions) => {
          expect(middleware.CodeModeRunInputSchema.safeParse({ code }).success).toBe(true);
          expect(middleware.CodeModeRunInputSchema.safeParse({ actions }).success).toBe(true);
          // Exclusivity: neither or both MUST fail
          expect(middleware.CodeModeRunInputSchema.safeParse({}).success).toBe(false);
          expect(middleware.CodeModeRunInputSchema.safeParse({ code, actions }).success).toBe(
            false,
          );
          // Strictness: unknown keys MUST fail
          expect(middleware.CodeModeRunInputSchema.safeParse({ code, extra: 1 }).success).toBe(
            false,
          );
          // Misnamed fields (kind/ref) MUST fail
          expect(
            middleware.CodeModeRunInputSchema.safeParse({
              actions: [{ kind: "click", ref: "1-1" }],
            }).success,
          ).toBe(false);
        },
      ),
      fcParams(150),
    );
  });

  it("ScreenshotInputSchema and SnapshotInputSchema enforce exact domain bounds and strict keys", () => {
    fc.assert(
      fc.property(
        fc.option(fc.boolean(), { nil: undefined }),
        fc.option(fc.oneof(fc.constantFrom("png", "jpeg"), fc.string({ maxLength: 8 })), {
          nil: undefined,
        }),
        fc.option(fc.double({ min: -50, max: 150, noNaN: false }), { nil: undefined }),
        (fullPage, type, quality) => {
          const input: Record<string, unknown> = {};
          if (fullPage !== undefined) input.fullPage = fullPage;
          if (type !== undefined) input.type = type;
          if (quality !== undefined) input.quality = quality;

          const validType = type === undefined || type === "png" || type === "jpeg";
          const validQuality =
            quality === undefined || (Number.isFinite(quality) && quality >= 0 && quality <= 100);

          expect(middleware.ScreenshotInputSchema.safeParse(input).success).toBe(
            validType && validQuality,
          );
          expect(middleware.ScreenshotInputSchema.safeParse({ ...input, extra: 1 }).success).toBe(
            false,
          );
        },
      ),
      fcParams(200),
    );
    expect(middleware.ScreenshotInputSchema.safeParse({ extra: 1 }).success).toBe(false);

    fc.assert(
      fc.property(fc.anything(), (val) => {
        const res = middleware.SnapshotInputSchema.safeParse({ includeIframes: val });
        expect(res.success).toBe(val === undefined || typeof val === "boolean");
        expect(
          middleware.SnapshotInputSchema.safeParse({ includeIframes: val, extra: 1 }).success,
        ).toBe(false);
      }),
      fcParams(100),
    );
    expect(middleware.SnapshotInputSchema.safeParse({ extra: 1 }).success).toBe(false);
    expect(
      middleware.SnapshotInputSchema.safeParse({ includeIframes: true, extra: 1 }).success,
    ).toBe(false);
    expect(
      middleware.SnapshotInputSchema.safeParse({ includeIframes: false, extra: 1 }).success,
    ).toBe(false);
  });

  it("surface/env/error helper invariants hold across arbitrary inputs", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        // facadeSurfaceFromArgs
        const flag = `--surface=${raw}`;
        if (raw === "playwright" || raw === "legacy") {
          expect(middleware.facadeSurfaceFromArgs([flag])).toBe(raw);
          expect(middleware.facadeToolsForSurface(raw)).toBe(
            raw === "legacy" ? middleware.FACADE_LEGACY_TOOLS : middleware.FACADE_TOOLS,
          );
        } else {
          expect(() => middleware.facadeSurfaceFromArgs([flag])).toThrow();
        }

        // explicitSnapshotActionsEnabled
        const norm = raw.trim().toLowerCase();
        const enabled = norm === "1" || norm === "true" || norm === "yes" || norm === "on";
        expect(middleware.explicitSnapshotActionsEnabled({ EXPLICIT_SNAPSHOT_ACTIONS: raw })).toBe(
          enabled,
        );
        expect(
          middleware
            .facadeAgentInstructions({ EXPLICIT_SNAPSHOT_ACTIONS: raw })
            .includes(middleware.SNAPSHOT_ACTIONS_WORKFLOW),
        ).toBe(enabled);
        expect(middleware.facadeToolsFor("legacy", { EXPLICIT_SNAPSHOT_ACTIONS: raw })).toBe(
          middleware.FACADE_LEGACY_TOOLS,
        );

        // browserSessionLostError / isBrowserSessionLostError
        expect(middleware.isBrowserSessionLostError(middleware.browserSessionLostError(raw))).toBe(
          true,
        );
        if (!raw.startsWith(middleware.BROWSER_SESSION_LOST_ERROR_PREFIX)) {
          expect(middleware.isBrowserSessionLostError(raw)).toBe(false);
        }
      }),
      fcParams(150),
    );
  });
});
