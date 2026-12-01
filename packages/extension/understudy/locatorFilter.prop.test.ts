import { EventEmitter } from "node:events";
import type { Protocol } from "devtools-protocol";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocatorChain, LocatorFilterStep } from "@browserbasehq/stagehand-protocol/types";
import { createFrameChainScope } from "../dom/locatorScripts/createFrameChainScope.js";
import { resolveElementChain } from "../dom/locatorScripts/resolveElementChain.js";
import {
  createTextMatcher,
  filterTextMatches,
  normalizeQueryText,
} from "../dom/locatorScripts/textQuery.js";
import type { CDPSessionLike } from "./cdp.js";
import { executionContexts } from "./executionContextRegistry.js";
import type { Frame } from "./frame.js";
import { FrameChainResolver } from "./frameChainResolver.js";
import { FrameRegistry } from "./frameRegistry.js";
import type { Page } from "./page.js";
import { Progress } from "./progress.js";

function fcParams(defaultSeed: number, defaultRuns = 100): fc.Parameters<unknown> {
  const numRuns = Number(process.env.FC_NUM_RUNS);
  return {
    numRuns: Number.isInteger(numRuns) && numRuns > 0 ? numRuns : defaultRuns,
    ...(process.env.FC_UNSEEDED === "1" ? {} : { seed: defaultSeed }),
  };
}

// Lightweight DOM model for property-testing textQuery, resolveElementChain, and createFrameChainScope
const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_DOCUMENT = 9;
const NODE_FRAGMENT = 11;

class FakeNode {
  readonly childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  ownerDocument: FakeDocument | null = null;
  constructor(
    readonly nodeType: number,
    readonly nodeValue: string | null = null,
  ) {}

  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  contains(target: FakeNode | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  constructor(text: string, doc: FakeDocument) {
    super(NODE_TEXT, text);
    this.ownerDocument = doc;
  }
}

class FakeShadowRoot extends FakeNode {
  constructor(doc: FakeDocument) {
    super(NODE_FRAGMENT, null);
    this.ownerDocument = doc;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return matchElements(this, selector);
  }
}

class FakeElement extends FakeNode {
  readonly localName: string;
  readonly tagName: string;
  readonly classList: Set<string>;
  type: string;
  value: string;
  isConnected = true;
  shadowRoot: FakeShadowRoot | null = null;

  constructor(
    doc: FakeDocument,
    tag: string,
    options: { classes?: string[]; type?: string; value?: string; connected?: boolean } = {},
  ) {
    super(NODE_ELEMENT, null);
    this.ownerDocument = doc;
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.classList = new Set(options.classes ?? []);
    this.type = options.type ?? "";
    this.value = options.value ?? "";
    this.isConnected = options.connected ?? true;
  }

  matches(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed === "*") return true;
    if (trimmed.startsWith(".")) return this.classList.has(trimmed.slice(1));
    return this.localName === trimmed.toLowerCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    return matchElements(this, selector);
  }
}

class FakeDocument extends FakeNode {
  head: FakeElement | null = null;
  body: FakeElement;
  constructor() {
    super(NODE_DOCUMENT, null);
    this.body = new FakeElement(this, "body");
    this.appendChild(this.body);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return matchElements(this, selector);
  }

  createTreeWalker(root: FakeNode, _filter: number) {
    const list: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) list.push(child);
        walk(child);
      }
    };
    walk(root);
    let idx = -1;
    return {
      currentNode: root as FakeNode,
      nextNode() {
        idx++;
        if (idx >= list.length) return null;
        this.currentNode = list[idx]!;
        return list[idx]!;
      },
    };
  }
}

function matchElements(root: FakeNode, selector: string): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    for (const child of node.childNodes) {
      if (child instanceof FakeElement) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function installFakeDom(doc: FakeDocument) {
  vi.stubGlobal("Node", {
    ELEMENT_NODE: NODE_ELEMENT,
    TEXT_NODE: NODE_TEXT,
    DOCUMENT_NODE: NODE_DOCUMENT,
    DOCUMENT_FRAGMENT_NODE: NODE_FRAGMENT,
  });
  vi.stubGlobal("Document", FakeDocument);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1 });
  vi.stubGlobal("document", doc);
}

type CardSpec = {
  tag: "div" | "button" | "span";
  classes: string[];
  visibleText: string;
  scriptText?: string;
  styleText?: string;
  shadowText?: string;
  childButtons: Array<{
    text: string;
    inputType?: "button" | "submit" | "reset" | "text";
    value?: string;
  }>;
};

const tokenArb = fc.constantFrom(
  "Billing",
  "Archived",
  "Draft",
  "Save",
  "Cancel",
  "Pro",
  "保存",
  "café",
  "Choice",
  "",
  "   ",
);

const textWithNoiseArb = fc
  .tuple(
    fc.constantFrom("", " ", "\t", "\n", "\u00a0", "\u2003"),
    tokenArb,
    fc.constantFrom("", " ", "\u200b", "\u00ad", "  \n\t "),
    tokenArb,
    fc.constantFrom("", " ", "\r\n", "\u202f"),
  )
  .map((parts) => parts.join(""));

const cardSpecArb: fc.Arbitrary<CardSpec> = fc.record({
  tag: fc.constantFrom("div", "button", "span"),
  classes: fc.subarray(["card", "active", "item"], { minLength: 1 }),
  visibleText: textWithNoiseArb,
  scriptText: fc.option(tokenArb, { nil: undefined }),
  styleText: fc.option(tokenArb, { nil: undefined }),
  shadowText: fc.option(tokenArb, { nil: undefined }),
  childButtons: fc.array(
    fc.record({
      text: textWithNoiseArb,
      inputType: fc.option(fc.constantFrom("button", "submit", "reset", "text"), {
        nil: undefined,
      }),
      value: fc.option(tokenArb, { nil: undefined }),
    }),
    { maxLength: 3 },
  ),
});

function buildDom(specs: readonly CardSpec[]): {
  doc: FakeDocument;
  cards: FakeElement[];
  headTitle: FakeElement;
} {
  const doc = new FakeDocument();
  const head = new FakeElement(doc, "head");
  const title = new FakeElement(doc, "title");
  title.appendChild(new FakeText("HeadOnlyToken Billing Archived", doc));
  head.appendChild(title);
  doc.head = head;
  doc.appendChild(head);

  const cards: FakeElement[] = [];
  for (const spec of specs) {
    const el = new FakeElement(doc, spec.tag, { classes: spec.classes });
    el.appendChild(new FakeText(spec.visibleText, doc));
    if (spec.scriptText !== undefined) {
      const script = new FakeElement(doc, "script");
      script.appendChild(new FakeText(spec.scriptText, doc));
      el.appendChild(script);
    }
    if (spec.styleText !== undefined) {
      const style = new FakeElement(doc, "style");
      style.appendChild(new FakeText(spec.styleText, doc));
      el.appendChild(style);
    }
    if (spec.shadowText !== undefined) {
      const shadow = new FakeShadowRoot(doc);
      shadow.appendChild(new FakeText(spec.shadowText, doc));
      el.shadowRoot = shadow;
    }
    for (const child of spec.childButtons) {
      if (child.inputType) {
        const input = new FakeElement(doc, "input", {
          classes: ["btn"],
          type: child.inputType,
          value: child.value ?? "",
        });
        el.appendChild(input);
      } else {
        const btn = new FakeElement(doc, "button", { classes: ["btn"] });
        btn.appendChild(new FakeText(child.text, doc));
        el.appendChild(btn);
      }
    }
    doc.body.appendChild(el);
    cards.push(el);
  }
  return { doc, cards, headTitle: title };
}

describe("locator.filter textQuery & resolver properties", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("normalizeQueryText is idempotent & removes invisible chars and non-single spaces", () => {
    const dirtyStringArb = fc.string({ unit: "grapheme-composite", maxLength: 60 });
    fc.assert(
      fc.property(dirtyStringArb, (input) => {
        const normalized = normalizeQueryText(input);
        expect(normalizeQueryText(normalized)).toBe(normalized);
        expect(normalized).not.toMatch(/^[\s]|[\s]$/u);
        expect(normalized).not.toMatch(/[\u200b\u00ad]/u);
        expect(normalized).not.toMatch(/\s{2,}/u);
        expect(normalized).not.toMatch(/[\t\r\n\u00a0\u2003\u202f]/u);
      }),
      fcParams(0xf117001, 200),
    );
  });

  it("normalizeQueryText is invariant to padding, ZWSP/soft-hyphen injection & whitespace expansion", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { minLength: 0, maxLength: 5 }),
        fc.constantFrom(" ", "  ", "\n\t", "\u00a0\u2003", " \u200b \u00ad "),
        fc.constantFrom("", " ", "\t\n", "\u200b\u00ad "),
        (words, sep, pad) => {
          const clean = words.join(" ");
          const noisy = pad + words.join(sep) + pad;
          expect(normalizeQueryText(noisy)).toBe(normalizeQueryText(clean));
        },
      ),
      fcParams(0xf117002, 150),
    );
  });

  it("createTextMatcher satisfies reflexivity, exact=>non-exact implication, and case invariance", () => {
    fc.assert(
      fc.property(textWithNoiseArb, textWithNoiseArb, fc.boolean(), (a, b, exact) => {
        expect(createTextMatcher(a, exact)(a)).toBe(true);
        if (createTextMatcher(a, true)(b)) {
          expect(createTextMatcher(a, false)(b)).toBe(true);
        }
        // ASCII case invariance for non-exact matching
        expect(createTextMatcher(a.toUpperCase(), false)(b.toLowerCase())).toBe(
          createTextMatcher(a.toLowerCase(), false)(b.toUpperCase()),
        );
      }),
      fcParams(0xf117003, 150),
    );
  });

  it("filterTextMatches satisfies conjunction, commutativity, idempotence, partition & contradiction laws", () => {
    fc.assert(
      fc.property(
        fc.array(cardSpecArb, { minLength: 0, maxLength: 10 }),
        textWithNoiseArb,
        textWithNoiseArb,
        (specs, hasText, hasNotText) => {
          const { doc, cards, headTitle } = buildDom(specs);
          installFakeDom(doc);
          const asElements = [headTitle, ...cards] as unknown as Element[];
          const snapshot = [...asElements];

          // Empty filter is identity copy without mutating input
          const empty = filterTextMatches(asElements, {});
          expect(empty).toStrictEqual(snapshot);
          expect(empty).not.toBe(asElements);

          // Head-descendant text is excluded from matching even when included in candidates
          expect(filterTextMatches(asElements, { hasText: "HeadOnlyToken" })).toStrictEqual([]);
          expect(
            filterTextMatches([headTitle as unknown as Element], { hasText: "Billing" }),
          ).toStrictEqual([]);

          // Conjunction & commutativity
          const combined = filterTextMatches(asElements, { hasText, hasNotText });
          const hasFirst = filterTextMatches(filterTextMatches(asElements, { hasText }), {
            hasNotText,
          });
          const notFirst = filterTextMatches(filterTextMatches(asElements, { hasNotText }), {
            hasText,
          });
          expect(combined).toStrictEqual(hasFirst);
          expect(combined).toStrictEqual(notFirst);

          // Idempotence
          expect(filterTextMatches(combined, { hasText, hasNotText })).toStrictEqual(combined);

          // Complement partition for any single needle
          const included = filterTextMatches(asElements, { hasText });
          const excluded = filterTextMatches(asElements, { hasNotText: hasText });
          expect(included.length + excluded.length).toBe(asElements.length);
          const incSet = new Set(included);
          const excSet = new Set(excluded);
          for (const el of asElements) {
            expect(incSet.has(el) !== excSet.has(el)).toBe(true);
          }

          // Contradiction emptiness: if hasText contains hasNotText (normalized, folded), result is empty
          const normHas = normalizeQueryText(hasText).toLowerCase();
          const normNot = normalizeQueryText(hasNotText).toLowerCase();
          if (normHas.includes(normNot)) {
            expect(combined).toStrictEqual([]);
          }
        },
      ),
      fcParams(0xf117004, 150),
    );
  });

  it("excludes script/style/template/noscript/head text & handles button-like inputs and shadow roots", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("script", "style", "template", "noscript"),
        fc.constantFrom("SecretAlpha", "HiddenBeta", "PrivateGamma"),
        fc.constantFrom("button", "submit", "reset", "text"),
        fc.constantFrom("SubmitVal", "ResetVal"),
        (excludedTag, secret, inputType, inputVal) => {
          const doc = new FakeDocument();
          installFakeDom(doc);

          const head = new FakeElement(doc, "head");
          const headTitle = new FakeElement(doc, "title");
          headTitle.appendChild(new FakeText(`${secret} VisibleLabel`, doc));
          head.appendChild(headTitle);
          doc.head = head;
          doc.appendChild(head);

          const card = new FakeElement(doc, "div", { classes: ["card"] });
          card.appendChild(new FakeText("VisibleLabel", doc));
          const hidden = new FakeElement(doc, excludedTag);
          hidden.appendChild(new FakeText(secret, doc));
          card.appendChild(hidden);

          const input = new FakeElement(doc, "input", { type: inputType, value: inputVal });
          const shadowHost = new FakeElement(doc, "div", { classes: ["host"] });
          const shadow = new FakeShadowRoot(doc);
          shadow.appendChild(new FakeText("ShadowToken", doc));
          shadowHost.shadowRoot = shadow;

          doc.body.appendChild(card);
          doc.body.appendChild(input);
          doc.body.appendChild(shadowHost);

          const els = [headTitle, card, input, shadowHost] as unknown as Element[];

          // Excluded tag and head-descendant text never trigger hasText or block hasNotText
          expect(
            filterTextMatches(
              [
                head as unknown as Element,
                headTitle as unknown as Element,
                card as unknown as Element,
              ],
              { hasText: secret },
            ),
          ).toEqual([]);
          expect(
            filterTextMatches([headTitle as unknown as Element, card as unknown as Element], {
              hasNotText: secret,
            }),
          ).toEqual([headTitle, card]);
          expect(filterTextMatches(els, { hasText: "VisibleLabel" })).toEqual([card]);

          // Input button/submit/reset uses .value; input type=text ignores .value
          const matchedInputs = filterTextMatches([input as unknown as Element], {
            hasText: inputVal,
          });
          if (inputType === "text") {
            expect(matchedInputs).toEqual([]);
          } else {
            expect(matchedInputs).toEqual([input]);
          }

          // Shadow root text is included
          expect(filterTextMatches(els, { hasText: "shadowtoken" })).toEqual([shadowHost]);
        },
      ),
      fcParams(0xf117005, 80),
    );
  });

  it("resolveElementChain & createFrameChainScope agree identically on arbitrary query/filter/nth chains", () => {
    const filterStepArb: fc.Arbitrary<LocatorFilterStep> = fc
      .record({
        hasText: fc.option(tokenArb, { nil: undefined }),
        hasNotText: fc.option(tokenArb, { nil: undefined }),
      })
      .map(({ hasText, hasNotText }) => ({
        type: "filter" as const,
        ...(hasText !== undefined ? { hasText } : {}),
        ...(hasNotText !== undefined ? { hasNotText } : {}),
      }));

    const followUpStepArb = fc.oneof(
      filterStepArb,
      fc.integer({ min: 0, max: 4 }).map((index) => ({ type: "nth" as const, index })),
      fc
        .constantFrom(".btn", "button", "input", "*")
        .map((value) => ({ type: "query" as const, selector: { kind: "css" as const, value } })),
    );

    fc.assert(
      fc.property(
        fc.array(cardSpecArb, { minLength: 0, maxLength: 8 }),
        fc.constantFrom(".card", "*", "title"),
        fc.array(followUpStepArb, { minLength: 1, maxLength: 5 }),
        (specs, rootSelector, tailSteps) => {
          const { doc } = buildDom(specs);
          installFakeDom(doc);

          const chain: LocatorChain = {
            steps: [
              { type: "query", selector: { kind: "css", value: rootSelector } },
              ...tailSteps,
            ],
          };

          const viaElementChain = resolveElementChain(chain, [doc as unknown as Document]);

          // Execute the exact same chain through createFrameChainScope
          const scope = createFrameChainScope();
          let currentIds: number[] = [0];
          for (const step of chain.steps) {
            if (!currentIds.length) break;
            switch (step.type) {
              case "query": {
                const groups = scope.query(step.selector, currentIds);
                const seen = new Set<number>();
                currentIds = groups
                  .flat()
                  .map((m) => m.id)
                  .filter((id) => {
                    if (seen.has(id)) return false;
                    seen.add(id);
                    return true;
                  });
                break;
              }
              case "filter":
                currentIds = scope.filter(step, currentIds);
                break;
              case "nth":
                currentIds = currentIds[step.index] !== undefined ? [currentIds[step.index]!] : [];
                break;
              case "frame":
                throw new Error("Unexpected frame step");
              default: {
                const exhaustive: never = step;
                throw exhaustive;
              }
            }
          }
          const viaFrameScope = currentIds.length ? scope.elements(currentIds) : [];

          expect(viaFrameScope).toStrictEqual(viaElementChain);
        },
      ),
      fcParams(0xf117006, 120),
    );
  });

  it("FrameChainResolver preserves cross-world order during filtering & releases all object groups", async () => {
    const filterStepArb: fc.Arbitrary<LocatorFilterStep> = fc
      .record({
        hasText: fc.option(fc.constantFrom("keep", "all", "none"), { nil: undefined }),
        hasNotText: fc.option(fc.constantFrom("drop", "none"), { nil: undefined }),
      })
      .map(({ hasText, hasNotText }) => ({
        type: "filter" as const,
        ...(hasText !== undefined ? { hasText } : {}),
        ...(hasNotText !== undefined ? { hasNotText } : {}),
      }));

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            frame: fc.constantFrom("childA", "childB"),
            text: fc.constantFrom("keep", "keep drop", "other", "drop"),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.array(filterStepArb, { minLength: 1, maxLength: 3 }),
        async (items, filterSteps) => {
          const registry = new FrameRegistry("page", "main");
          registry.onFrameAttached("main", null, "main");
          registry.onFrameAttached("childA", "main", "childA");
          registry.onFrameAttached("childB", "main", "childB");
          registry.onFrameNavigated(
            { id: "main", loaderId: "L-main" } as Protocol.Page.Frame,
            "main",
          );
          registry.onFrameNavigated(
            { id: "childA", parentId: "main", loaderId: "L-a" } as Protocol.Page.Frame,
            "childA",
          );
          registry.onFrameNavigated(
            { id: "childB", parentId: "main", loaderId: "L-b" } as Protocol.Page.Frame,
            "childB",
          );

          const childItems = {
            childA: items
              .map((item, globalIdx) => ({ ...item, globalIdx }))
              .filter((item) => item.frame === "childA"),
            childB: items
              .map((item, globalIdx) => ({ ...item, globalIdx }))
              .filter((item) => item.frame === "childB"),
          };

          const makeWorldSession = (frameId: "main" | "childA" | "childB") => {
            const events = new EventEmitter();
            const liveGroups = new Set<string>();
            const filterCalls: number[][] = [];
            const send = vi.fn(async (method: string, params?: object): Promise<unknown> => {
              const p = (params ?? {}) as {
                expression?: string;
                objectGroup?: string;
                frameId?: string;
                objectId?: string;
                functionDeclaration?: string;
                arguments?: Array<{ value: unknown }>;
              };
              if (method === "Runtime.evaluate") {
                const expr = p.expression ?? "";
                if (expr.includes("__stagehandExtensionWorld")) {
                  return { result: { value: { ready: true } } };
                }
                if (p.objectGroup) liveGroups.add(p.objectGroup);
                return { result: { objectId: `${frameId}-scope` } };
              }
              if (method === "Runtime.releaseObjectGroup") {
                if (p.objectGroup) liveGroups.delete(p.objectGroup);
                return {};
              }
              if (method === "DOM.getFrameOwner") {
                return { backendNodeId: p.frameId === "childA" ? 101 : 102 };
              }
              if (method === "Runtime.getProperties") {
                const objId = p.objectId ?? "";
                if (objId === "main-iframes") {
                  return {
                    result: [
                      { name: "0", value: { objectId: "iframe-a" } },
                      { name: "1", value: { objectId: "iframe-b" } },
                    ],
                  };
                }
                const list = objId.split(":")[1]!.split(",").filter(Boolean);
                return {
                  result: list.map((id, i) => ({
                    name: String(i),
                    value: { objectId: `${frameId}-el-${id}` },
                  })),
                };
              }
              if (method === "DOM.describeNode") {
                const objId = p.objectId ?? "";
                if (objId === "iframe-a") return { node: { backendNodeId: 101 } };
                if (objId === "iframe-b") return { node: { backendNodeId: 102 } };
                const id = Number(objId.split("-el-")[1]);
                const base = frameId === "childA" ? 1000 : 2000;
                return { node: { backendNodeId: base + id } };
              }
              if (method === "Runtime.callFunctionOn") {
                const fn = p.functionDeclaration ?? "";
                const args = (p.arguments ?? []).map((a) => a.value);
                if (fn.includes("this.query(")) {
                  if (frameId === "main") {
                    return {
                      result: {
                        value: [
                          [
                            { id: 1, isFrame: true },
                            { id: 2, isFrame: true },
                          ],
                        ],
                      },
                    };
                  }
                  const own = childItems[frameId];
                  return {
                    result: {
                      value: [own.map((_, idx) => ({ id: idx + 1, isFrame: false }))],
                    },
                  };
                }
                if (fn.includes("this.filter(")) {
                  const [opts, ids] = args as [LocatorFilterStep, number[]];
                  filterCalls.push(ids);
                  const own = frameId === "main" ? [] : childItems[frameId];
                  const include =
                    opts.hasText === undefined ? undefined : createTextMatcher(opts.hasText);
                  const exclude =
                    opts.hasNotText === undefined ? undefined : createTextMatcher(opts.hasNotText);
                  const kept = ids.filter((id) => {
                    const txt = own[id - 1]?.text ?? "";
                    return (!include || include(txt)) && (!exclude || !exclude(txt));
                  });
                  return { result: { value: kept } };
                }
                if (fn.includes("this.elements(")) {
                  const [ids] = args as [number[]];
                  if (frameId === "main") return { result: { objectId: "main-iframes" } };
                  return { result: { objectId: `${frameId}:${ids.join(",")}` } };
                }
              }
              return {};
            });
            const session = {
              id: frameId,
              send,
              on: events.on.bind(events),
              off: events.off.bind(events),
              close: async () => {},
            } as unknown as CDPSessionLike;
            executionContexts.register(session, frameId, 1);
            executionContexts.registerExtensionCandidate(session, frameId, 2);
            executionContexts.registerExtensionWorld(session, frameId, 2);
            return { session, liveGroups, filterCalls };
          };

          const mainW = makeWorldSession("main");
          const childAW = makeWorldSession("childA");
          const childBW = makeWorldSession("childB");

          const sessions = {
            main: mainW.session,
            childA: childAW.session,
            childB: childBW.session,
          };
          const page = {
            registry,
            mainFrame: () => ({ frameId: "main" }) as Frame,
            getSessionForFrame: (id: string) => sessions[id as keyof typeof sessions],
            getFullFrameTree: () => ({
              frame: { id: "main" },
              childFrames: [{ frame: { id: "childA" } }, { frame: { id: "childB" } }],
            }),
          } as unknown as Page;

          const resolver = new FrameChainResolver(page);
          const chain: LocatorChain = {
            steps: [
              { type: "query", selector: { kind: "css", value: "iframe" } },
              { type: "query", selector: { kind: "css", value: ".item" } },
              ...filterSteps,
            ],
          };

          const progress = new Progress("filter-prop", 5_000);
          try {
            const result = await resolver.resolve(chain, { mode: "all" }, progress);

            // Reference model: all childA items in order followed by all childB items in order
            let expected = [
              ...childItems.childA.map((item, idx) => ({
                frameId: "childA",
                backendNodeId: 1000 + idx + 1,
                text: item.text,
              })),
              ...childItems.childB.map((item, idx) => ({
                frameId: "childB",
                backendNodeId: 2000 + idx + 1,
                text: item.text,
              })),
            ];
            for (const step of filterSteps) {
              const include =
                step.hasText === undefined ? undefined : createTextMatcher(step.hasText);
              const exclude =
                step.hasNotText === undefined ? undefined : createTextMatcher(step.hasNotText);
              expected = expected.filter(
                (entry) => (!include || include(entry.text)) && (!exclude || !exclude(entry.text)),
              );
            }

            expect(result.mode).toBe("all");
            if (result.mode === "all") {
              expect(
                result.targets.map((t) => ({
                  frameId: t.frameId,
                  backendNodeId: t.backendNodeId,
                })),
              ).toStrictEqual(
                expected.map(({ frameId, backendNodeId }) => ({ frameId, backendNodeId })),
              );
            }
            expect(mainW.liveGroups.size + childAW.liveGroups.size + childBW.liveGroups.size).toBe(
              0,
            );
          } finally {
            progress.dispose();
          }
        },
      ),
      fcParams(0xf117007, 60),
    );
  });
});
