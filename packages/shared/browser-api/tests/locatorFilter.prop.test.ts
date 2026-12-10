import {
  encodeWireValue,
  wireSchema,
} from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import { LocatorRequestDescriptorSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type { LocatorStep } from "@browserbasehq/stagehand-protocol/types";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { StagehandCommandClient } from "../src/commandClient.js";
import { Page } from "../src/page.js";

function fcParams(defaultSeed: number, defaultRuns = 100): fc.Parameters<unknown> {
  const numRuns = Number(process.env.FC_NUM_RUNS);
  return {
    numRuns: Number.isInteger(numRuns) && numRuns > 0 ? numRuns : defaultRuns,
    ...(process.env.FC_UNSEEDED === "1" ? {} : { seed: defaultSeed }),
  };
}

function createPage(pageId = "p") {
  const send = vi.fn().mockResolvedValue(1);
  const page = new Page({ send, onNotification: () => () => {} } as StagehandCommandClient, {
    pageId,
  });
  return { page, send };
}

const textArb = fc.oneof(
  fc.string({ unit: "grapheme-composite", maxLength: 32 }),
  fc.constantFrom("", " ", "\t\n", "Billing >> 保存", "xpath=//button", "/abc/gi"),
);

type ActionOp =
  | { op: "filter"; hasText?: string; hasNotText?: string; includeExplicitUndefined: boolean }
  | { op: "nth"; index: number }
  | { op: "first" }
  | { op: "locator"; selector: string }
  | { op: "getByText"; text: string; exact?: boolean };

const opArb: fc.Arbitrary<ActionOp> = fc.oneof(
  fc.record({
    op: fc.constant("filter" as const),
    hasText: fc.option(textArb, { nil: undefined }),
    hasNotText: fc.option(textArb, { nil: undefined }),
    includeExplicitUndefined: fc.boolean(),
  }),
  fc.record({
    op: fc.constant("nth" as const),
    index: fc.integer({ min: 0, max: 10 }),
  }),
  fc.record({ op: fc.constant("first" as const) }),
  fc.record({
    op: fc.constant("locator" as const),
    selector: fc.constantFrom("button", ".row", "span", "#x"),
  }),
  fc.record({
    op: fc.constant("getByText" as const),
    text: textArb,
    exact: fc.option(fc.boolean(), { nil: undefined }),
  }),
);

describe("Locator.filter() browser-api properties", () => {
  it("strips explicit undefined filter keys so descriptors match empty filter & always encode to wire JSON", () => {
    const wireDescriptor = wireSchema(LocatorRequestDescriptorSchema);

    fc.assert(
      fc.property(
        fc.option(textArb, { nil: undefined }),
        fc.option(textArb, { nil: undefined }),
        (hasText, hasNotText) => {
          const { page, send } = createPage();
          const base = page.locator(".card");

          const withExplicitUndefined = base.filter({ hasText, hasNotText });
          const omittedOptions: { hasText?: string; hasNotText?: string } = {};
          if (hasText !== undefined) omittedOptions.hasText = hasText;
          if (hasNotText !== undefined) omittedOptions.hasNotText = hasNotText;
          const withOmitted = base.filter(omittedOptions);

          expect(withExplicitUndefined.descriptor).toStrictEqual(withOmitted.descriptor);

          const step = (withExplicitUndefined.descriptor as { chain: { steps: LocatorStep[] } })
            .chain.steps[1]!;
          expect(step.type).toBe("filter");
          if (step.type === "filter") {
            expect(Object.hasOwn(step, "hasText")).toBe(hasText !== undefined);
            expect(Object.hasOwn(step, "hasNotText")).toBe(hasNotText !== undefined);
          }

          if (hasText === undefined && hasNotText === undefined) {
            expect(withExplicitUndefined.descriptor).toStrictEqual(base.filter().descriptor);
            expect(withExplicitUndefined.descriptor).toStrictEqual(base.filter({}).descriptor);
          }

          // Must always succeed through encodeWireValue & round-trip cleanly
          const wire = encodeWireValue(withExplicitUndefined.descriptor);
          expect(wireDescriptor.parse(wire)).toStrictEqual(withExplicitUndefined.descriptor);
          expect(send).not.toHaveBeenCalled();
        },
      ),
      fcParams(0xb401001, 150),
    );
  });

  it("is lazy, immutable across branches, and preserves exact operation ordering", () => {
    const wireDescriptor = wireSchema(LocatorRequestDescriptorSchema);

    fc.assert(
      fc.property(
        fc.constantFrom(".card", "section", "ul > li"),
        fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
        fc.array(opArb, { minLength: 1, maxLength: 6 }),
        (baseSelector, initialNth, ops) => {
          const { page, send } = createPage("page-x");
          const root =
            initialNth === undefined
              ? page.locator(baseSelector)
              : page.locator(baseSelector).nth(initialNth);
          const rootSnapshot = structuredClone(root.descriptor);

          // Model expected steps once chained
          let current = root;
          const expectedSteps: LocatorStep[] = [
            { type: "query", selector: { kind: "css", value: baseSelector } },
            ...(initialNth !== undefined ? [{ type: "nth" as const, index: initialNth }] : []),
          ];
          let isChain = false;

          const history: Array<{ locator: typeof current; snapshot: unknown }> = [
            { locator: root, snapshot: rootSnapshot },
          ];

          for (const action of ops) {
            switch (action.op) {
              case "filter": {
                const inputOptions = action.includeExplicitUndefined
                  ? { hasText: action.hasText, hasNotText: action.hasNotText }
                  : {
                      ...(action.hasText !== undefined ? { hasText: action.hasText } : {}),
                      ...(action.hasNotText !== undefined ? { hasNotText: action.hasNotText } : {}),
                    };
                const inputCopy = { ...inputOptions };
                current = current.filter(inputOptions);
                // Mutating caller's options after filter() must not affect descriptor
                inputOptions.hasText = "MUTATED_AFTER_CALL";
                expect(inputCopy.hasText).not.toBe("MUTATED_AFTER_CALL");

                isChain = true;
                expectedSteps.push({
                  type: "filter",
                  ...(action.hasText !== undefined ? { hasText: action.hasText } : {}),
                  ...(action.hasNotText !== undefined ? { hasNotText: action.hasNotText } : {}),
                });
                break;
              }
              case "nth": {
                current = current.nth(action.index);
                if (isChain) {
                  expectedSteps.push({ type: "nth", index: action.index });
                } else {
                  if (expectedSteps.at(-1)?.type === "nth") expectedSteps.pop();
                  expectedSteps.push({ type: "nth", index: action.index });
                }
                break;
              }
              case "first": {
                current = current.first();
                if (isChain) {
                  expectedSteps.push({ type: "nth", index: 0 });
                } else {
                  if (expectedSteps.at(-1)?.type === "nth") expectedSteps.pop();
                  expectedSteps.push({ type: "nth", index: 0 });
                }
                break;
              }
              case "locator": {
                current = current.locator(action.selector);
                isChain = true;
                expectedSteps.push({
                  type: "query",
                  selector: { kind: "css", value: action.selector },
                });
                break;
              }
              case "getByText": {
                current =
                  action.exact === undefined
                    ? current.getByText(action.text)
                    : current.getByText(action.text, { exact: action.exact });
                isChain = true;
                expectedSteps.push({
                  type: "query",
                  selector: {
                    kind: "textMatch",
                    value: action.text,
                    exact: action.exact ?? false,
                  },
                });
                break;
              }
              default: {
                const exhaustive: never = action;
                throw exhaustive;
              }
            }

            if (isChain) {
              expect(current.descriptor).toStrictEqual({
                pageId: "page-x",
                chain: { steps: expectedSteps },
              });
            }
            // Wire encoding always succeeds
            expect(wireDescriptor.parse(encodeWireValue(current.descriptor))).toStrictEqual(
              current.descriptor,
            );
            history.push({ locator: current, snapshot: structuredClone(current.descriptor) });
          }

          // No prior branch was mutated
          for (const { locator, snapshot } of history) {
            expect(locator.descriptor).toStrictEqual(snapshot);
          }
          expect(send).not.toHaveBeenCalled();
        },
      ),
      fcParams(0xb401002, 120),
    );
  });

  it("rejects unsupported filter options synchronously before any RPC dispatch", () => {
    const badOptionsArb = fc.oneof(
      fc.constant(null),
      fc.string(),
      fc.integer(),
      fc.boolean(),
      fc.array(fc.string(), { maxLength: 2 }),
      fc.constant({ exact: true }),
      fc.constant({ type: "filter" }),
      fc.constant({ hasText: /Billing/g }),
      fc.constant({ hasNotText: /Archived/y }),
      fc.constant({ hasText: null }),
      fc.constant({ hasNotText: null }),
      fc.integer().map((n) => ({ hasText: n })),
      fc.boolean().map((b) => ({ hasNotText: b })),
    );

    fc.assert(
      fc.property(badOptionsArb, (bad) => {
        const { page, send } = createPage();
        const cards = page.locator(".card");
        expect(() => cards.filter(bad as never)).toThrow();
        expect(() => cards.filter({ has: cards } as never)).toThrow();
        expect(() => cards.filter({ hasNot: cards } as never)).toThrow();
        expect(send).not.toHaveBeenCalled();
      }),
      fcParams(0xb401003, 60),
    );
  });
});
