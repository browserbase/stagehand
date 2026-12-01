import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import { StagehandMethods } from "../../schema-registry.js";
import {
  LocatorChainSchema,
  LocatorFilterOptionsSchema,
  LocatorFilterStepSchema,
  LocatorRequestDescriptorSchema,
} from "../../schemas.js";
import type { LocatorChain, LocatorFilterStep, LocatorStep } from "../../types.js";

function fcParams(defaultSeed: number, defaultRuns = 100): fc.Parameters<unknown> {
  const numRuns = Number(process.env.FC_NUM_RUNS);
  return {
    numRuns: Number.isInteger(numRuns) && numRuns > 0 ? numRuns : defaultRuns,
    ...(process.env.FC_UNSEEDED === "1" ? {} : { seed: defaultSeed }),
  };
}

const filterTextArb = fc.oneof(
  fc.string({ unit: "grapheme-composite", maxLength: 40 }),
  fc.constantFrom("", " ", "\t\n", "Billing >> 保存", "xpath=//div", "/regex/gi", "\u200b\u00ad"),
);

const validFilterStepArb: fc.Arbitrary<LocatorFilterStep> = fc
  .tuple(fc.option(filterTextArb, { nil: undefined }), fc.option(filterTextArb, { nil: undefined }))
  .map(([hasText, hasNotText]) => ({
    type: "filter" as const,
    ...(hasText !== undefined ? { hasText } : {}),
    ...(hasNotText !== undefined ? { hasNotText } : {}),
  }));

const validCssQueryStepArb = fc
  .constantFrom(".card", "button", "iframe", "#root", "[data-test='x']")
  .map((value) => ({ type: "query" as const, selector: { kind: "css" as const, value } }));

const validStepArb: fc.Arbitrary<LocatorStep> = fc.oneof(
  validFilterStepArb,
  validCssQueryStepArb,
  fc.integer({ min: 0, max: 20 }).map((index) => ({ type: "nth" as const, index })),
  fc
    .constantFrom("button", ".row")
    .map((value) => ({ type: "frame" as const, selector: { kind: "css" as const, value } })),
  fc.tuple(filterTextArb, fc.boolean()).map(([value, exact]) => ({
    type: "query" as const,
    selector: { kind: "textMatch" as const, value, exact },
  })),
);

const validChainArb: fc.Arbitrary<LocatorChain> = fc
  .tuple(validCssQueryStepArb, fc.array(validStepArb, { minLength: 0, maxLength: 6 }))
  .map(([first, rest]) => ({ steps: [first, ...rest] }));

describe("locator filter protocol schema properties", () => {
  it("round-trips arbitrary valid LocatorFilterStep and LocatorChain values across wire casing", () => {
    const wireChain = wireSchema(LocatorChainSchema);
    const wireDescriptor = wireSchema(LocatorRequestDescriptorSchema);

    fc.assert(
      fc.property(validChainArb, fc.string({ minLength: 1, maxLength: 16 }), (chain, pageId) => {
        const parsed = LocatorChainSchema.parse(chain);
        const wire = encodeWireValue(parsed);
        const roundTripped = wireChain.parse(wire);
        expect(roundTripped).toStrictEqual(parsed);
        expect(encodeWireValue(roundTripped)).toStrictEqual(wire);

        // Verify snake_case wire representation of filter steps
        const wireSteps = (wire as { steps: Array<Record<string, unknown>> }).steps;
        parsed.steps.forEach((step, idx) => {
          if (step.type === "filter") {
            const wireStep = wireSteps[idx]!;
            expect(wireStep.type).toBe("filter");
            expect(Object.hasOwn(wireStep, "has_text")).toBe(step.hasText !== undefined);
            expect(Object.hasOwn(wireStep, "has_not_text")).toBe(step.hasNotText !== undefined);
            if (step.hasText !== undefined) expect(wireStep.has_text).toBe(step.hasText);
            if (step.hasNotText !== undefined) expect(wireStep.has_not_text).toBe(step.hasNotText);
          }
        });

        // Request descriptor round-trip
        const descriptor = { pageId, chain: parsed };
        expect(wireDescriptor.parse(encodeWireValue(descriptor))).toStrictEqual(descriptor);
      }),
      fcParams(0x9070001, 150),
    );
  });

  it("accepts filter chains across all locator.* RPC methods & rejects mixing with legacy fields", () => {
    const requiredFields: Record<string, Record<string, unknown>> = {
      "locator.fill": { value: "hello" },
      "locator.scroll_to": { percent: 50 },
      "locator.type": { text: "abc" },
      "locator.select_option": { values: ["a"] },
      "locator.set_input_files": { files: [{ name: "f.txt", data: "aGVsbG8=" }] },
    };
    const locatorMethods = Object.values(StagehandMethods).filter((m) =>
      m.name.startsWith("locator."),
    );

    fc.assert(
      fc.property(fc.constantFrom(...locatorMethods), validFilterStepArb, (method, filterStep) => {
        const schema = wireSchema(method.params);
        const chain: LocatorChain = {
          steps: [{ type: "query", selector: { kind: "css", value: ".card" } }, filterStep],
        };
        const wireRequest = encodeWireValue({
          pageId: "page-1",
          chain,
          ...requiredFields[method.name],
        }) as Record<string, unknown>;

        expect(encodeWireValue(schema.parse(wireRequest))).toStrictEqual(wireRequest);
        expect(schema.safeParse({ ...wireRequest, selector: ".card" }).success).toBe(false);
        expect(schema.safeParse({ ...wireRequest, nth: 0 }).success).toBe(false);
      }),
      fcParams(0x9070002, 80),
    );
  });

  it("strictly rejects non-string filter values, extra keys, and chains starting with a filter step", () => {
    const badFilterValueArb = fc.oneof(
      fc.constant(null),
      fc.integer(),
      fc.double(),
      fc.boolean(),
      fc.constant(/Billing/gi),
      fc.array(fc.string(), { maxLength: 2 }),
      fc.record({ text: fc.string() }),
    );

    fc.assert(
      fc.property(
        fc.constantFrom("hasText", "hasNotText"),
        badFilterValueArb,
        (field, badValue) => {
          expect(LocatorFilterOptionsSchema.safeParse({ [field]: badValue }).success).toBe(false);
          expect(
            LocatorFilterStepSchema.safeParse({ type: "filter", [field]: badValue }).success,
          ).toBe(false);
        },
      ),
      fcParams(0x9070003, 100),
    );

    fc.assert(
      fc.property(
        fc
          .string({ minLength: 1, maxLength: 20 })
          .filter((k) => k !== "hasText" && k !== "hasNotText" && k !== "__proto__"),
        fc.anything(),
        (extraKey, extraVal) => {
          expect(LocatorFilterOptionsSchema.safeParse({ [extraKey]: extraVal }).success).toBe(
            false,
          );
          if (extraKey !== "type") {
            expect(
              LocatorFilterStepSchema.safeParse({ type: "filter", [extraKey]: extraVal }).success,
            ).toBe(false);
          }
        },
      ),
      fcParams(0x9070004, 100),
    );

    fc.assert(
      fc.property(validFilterStepArb, fc.array(validStepArb, { maxLength: 3 }), (first, rest) => {
        expect(LocatorChainSchema.safeParse({ steps: [first, ...rest] }).success).toBe(false);
      }),
      fcParams(0x9070005, 60),
    );
  });
});
