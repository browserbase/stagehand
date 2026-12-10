import {
  applyPredicates,
  parseXPathSteps,
  type XPathStep,
} from "./xpathParser.js";

type ClosedRootGetter = (host: Element) => ShadowRoot | null;
type TraversalRoot = Document | Element | ShadowRoot | DocumentFragment;

export type XPathResolveOptions = {
  pierceShadow?: boolean;
};

type ShadowContext = {
  getClosedRoot: ClosedRootGetter | null;
  hasShadow: boolean;
};

const normalizeXPath = (selector: string): string => {
  const raw = String(selector ?? "").trim();
  if (!raw) return "";
  return raw.replace(/^xpath=/i, "").trim();
};

export function resolveXPathFirst(
  rawXp: string,
  options?: XPathResolveOptions,
): Element | null {
  return resolveXPathAtIndex(rawXp, 0, options);
}

export function resolveXPathAtIndex(
  rawXp: string,
  index: number,
  options?: XPathResolveOptions,
): Element | null {
  if (!Number.isFinite(index) || index < 0) return null;
  const xp = normalizeXPath(rawXp);
  if (!xp) return null;

  const targetIndex = Math.floor(index);
  const pierceShadow = options?.pierceShadow !== false;
  const shadowCtx = pierceShadow ? getShadowContext() : null;

  if (!pierceShadow) {
    return resolveNativeAtIndexWithError(xp, targetIndex).value;
  }

  if (!shadowCtx?.hasShadow) {
    const native = resolveNativeAtIndexWithError(xp, targetIndex);
    if (!native.error) return native.value;
    const composed = resolveXPathComposedMatches(xp, shadowCtx?.getClosedRoot);
    return composed[targetIndex] ?? null;
  }

  const composed = resolveXPathComposedMatches(xp, shadowCtx.getClosedRoot);
  if (composed.length > 0) {
    return composed[targetIndex] ?? null;
  }

  const shadowHopMatches = resolveStagehandShadowHopMatches(
    xp,
    shadowCtx.getClosedRoot,
  );
  if (shadowHopMatches.length > 0) {
    return shadowHopMatches[targetIndex] ?? null;
  }

  // Page code can override "children" on an element. Native XPath ignores that override.
  return resolveNativeAtIndexWithError(xp, targetIndex).value;
}

export function countXPathMatches(
  rawXp: string,
  options?: XPathResolveOptions,
): number {
  const xp = normalizeXPath(rawXp);
  if (!xp) return 0;

  const pierceShadow = options?.pierceShadow !== false;
  const shadowCtx = pierceShadow ? getShadowContext() : null;

  if (!pierceShadow) {
    return resolveNativeCountWithError(xp).count;
  }

  if (!shadowCtx?.hasShadow) {
    const count = resolveNativeCountWithError(xp);
    if (!count.error) return count.count;
    return resolveXPathComposedMatches(xp, shadowCtx?.getClosedRoot).length;
  }

  const composedCount = resolveXPathComposedMatches(
    xp,
    shadowCtx.getClosedRoot,
  ).length;
  if (composedCount > 0) return composedCount;

  return (
    resolveStagehandShadowHopMatches(xp, shadowCtx.getClosedRoot).length ||
    resolveNativeCountWithError(xp).count
  );
}

export function resolveXPathComposedMatches(
  rawXp: string,
  getClosedRoot?: ClosedRootGetter | null,
): Element[] {
  const xp = normalizeXPath(rawXp);
  if (!xp) return [];

  const steps = parseXPathSteps(xp);
  if (!steps.length) return [];

  const closedRoot = getClosedRoot ?? null;

  let current: TraversalRoot[] = [document];

  for (const step of steps) {
    const next: Element[] = [];
    const seen = new Set<Element>();

    for (const root of current) {
      const pool =
        step.axis === "child"
          ? composedChildren(root, closedRoot)
          : composedDescendants(root, closedRoot);
      if (!pool.length) continue;

      const tagMatches = pool.filter((candidate) =>
        matchesTag(candidate, step),
      );
      const matches = applyPredicates(tagMatches, step.predicates);

      for (const candidate of matches) {
        if (!seen.has(candidate)) {
          seen.add(candidate);
          next.push(candidate);
        }
      }
    }

    if (!next.length) return [];
    current = next;
  }

  return current as Element[];
}

function resolveStagehandShadowHopMatches(
  rawXp: string,
  getClosedRoot?: ClosedRootGetter | null,
): Element[] {
  const xp = normalizeXPath(rawXp);
  if (!xp) return [];

  const steps = parseXPathSteps(xp);
  if (!steps.some((step, index) => step.axis === "desc" && index > 0)) {
    return [];
  }

  const closedRoot = getClosedRoot ?? null;
  let current: TraversalRoot[] = [document];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const next: Element[] = [];
    const seen = new Set<Element>();

    for (const root of current) {
      const pool =
        step.axis === "child"
          ? domChildren(root)
          : i === 0
            ? composedDescendants(root, closedRoot)
            : shadowRootChildren(root, closedRoot);
      if (!pool.length) continue;

      const tagMatches = pool.filter((candidate) =>
        matchesTag(candidate, step),
      );
      const matches = applyPredicates(tagMatches, step.predicates);

      for (const candidate of matches) {
        if (!seen.has(candidate)) {
          seen.add(candidate);
          next.push(candidate);
        }
      }
    }

    if (!next.length) return [];
    current = next;
  }

  return current as Element[];
}

function matchesTag(element: Element, step: XPathStep): boolean {
  if (step.tag === "*") return true;
  return element.localName === step.tag;
}

function getShadowContext(): ShadowContext {
  const backdoor = window.__stagehandV3__;
  const getClosedRoot: ClosedRootGetter | null =
    backdoor && typeof backdoor.getClosedRoot === "function"
      ? (host: Element): ShadowRoot | null => {
          try {
            return backdoor.getClosedRoot(host) ?? null;
          } catch {
            return null;
          }
        }
      : null;

  let hasShadow = false;
  try {
    if (backdoor && typeof backdoor.stats === "function") {
      const stats = backdoor.stats();
      hasShadow = (stats?.open ?? 0) > 0 || (stats?.closed ?? 0) > 0;
    }
  } catch {
    // ignore stats errors
  }

  if (!hasShadow) {
    try {
      const walker = document.createTreeWalker(
        document,
        NodeFilter.SHOW_ELEMENT,
      );
      while (walker.nextNode()) {
        const el = walker.currentNode as Element;
        if (el.shadowRoot) {
          hasShadow = true;
          break;
        }
      }
    } catch {
      // ignore scan errors
    }
  }

  return { getClosedRoot, hasShadow };
}

function composedChildren(
  node: TraversalRoot,
  getClosedRoot: ClosedRootGetter | null,
): Element[] {
  const out: Element[] = [];

  if (node instanceof Document) {
    if (node.documentElement) out.push(node.documentElement);
    return out;
  }

  if (node instanceof ShadowRoot || node instanceof DocumentFragment) {
    out.push(...Array.from(node.children ?? []));
    return out;
  }

  if (node instanceof Element) {
    out.push(...Array.from(node.children ?? []));
    const open = node.shadowRoot;
    if (open) out.push(...Array.from(open.children ?? []));
    if (getClosedRoot) {
      const closed = getClosedRoot(node);
      if (closed) out.push(...Array.from(closed.children ?? []));
    }
    return out;
  }

  return out;
}

function domChildren(node: TraversalRoot): Element[] {
  const out: Element[] = [];

  if (node instanceof Document) {
    if (node.documentElement) out.push(node.documentElement);
    return out;
  }

  if (node instanceof ShadowRoot || node instanceof DocumentFragment) {
    out.push(...Array.from(node.children ?? []));
    return out;
  }

  if (node instanceof Element) {
    out.push(...Array.from(node.children ?? []));
    return out;
  }

  return out;
}

function shadowRootChildren(
  node: TraversalRoot,
  getClosedRoot: ClosedRootGetter | null,
): Element[] {
  const out: Element[] = [];
  if (!(node instanceof Element)) return out;

  const open = node.shadowRoot;
  if (open) out.push(...Array.from(open.children ?? []));
  if (getClosedRoot) {
    const closed = getClosedRoot(node);
    if (closed) out.push(...Array.from(closed.children ?? []));
  }

  return out;
}

function composedDescendants(
  node: TraversalRoot,
  getClosedRoot: ClosedRootGetter | null,
): Element[] {
  const out: Element[] = [];
  const seen = new Set<Element>();
  const stack = [...composedChildren(node, getClosedRoot)].reverse();

  while (stack.length) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    out.push(next);

    const children = composedChildren(next, getClosedRoot);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]!);
    }
  }

  return out;
}

const TAG_AND_INDEX_XPATH = /^(?:\/[a-zA-Z][\w.-]*\[\d+\])+$/;
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";

/**
 * Native XPath never matches an unprefixed name test against an SVG or MathML
 * element, so the `/tag[n]` paths the snapshot emits miss those nodes. Only
 * that exact shape is rewritten: it has nothing but positions to preserve, so
 * the namespace is the only thing the rewrite can change.
 */
export function toNamespaceAgnosticXPath(xp: string): string | null {
  if (!TAG_AND_INDEX_XPATH.test(xp)) return null;
  return xp.replace(
    /\/([^/[]+)\[(\d+)\]/g,
    // The snapshot lowercases tag names, but SVG local names keep their case (foreignObject).
    (_step, tag: string, index: string) =>
      `/*[translate(local-name(),'${UPPER}','${LOWER}')='${tag.toLowerCase()}'][${index}]`,
  );
}

function evaluateNativeSnapshot(xp: string): XPathResult {
  const evaluate = (expression: string): XPathResult =>
    document.evaluate(
      expression,
      document,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );

  const snapshot = evaluate(xp);
  if (snapshot.snapshotLength > 0) return snapshot;

  const agnostic = toNamespaceAgnosticXPath(xp);
  return agnostic ? evaluate(agnostic) : snapshot;
}

function resolveNativeAtIndexWithError(
  xp: string,
  index: number,
): { value: Element | null; error: boolean } {
  try {
    return {
      value: evaluateNativeSnapshot(xp).snapshotItem(index) as Element | null,
      error: false,
    };
  } catch {
    return { value: null, error: true };
  }
}

function resolveNativeCountWithError(xp: string): {
  count: number;
  error: boolean;
} {
  try {
    return { count: evaluateNativeSnapshot(xp).snapshotLength, error: false };
  } catch {
    return { count: 0, error: true };
  }
}
