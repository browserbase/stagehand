import type { Protocol } from "devtools-protocol";
import type { CDPSessionLike } from "../../cdp.js";
import { executionContexts } from "../../executionContextRegistry.js";
import { type Progress, runLocatorStep } from "../../progress.js";
import type {
  A11yNode,
  A11yOptions,
  AccessibilityTreeResult,
} from "../../../types/private/snapshot.js";
import {
  releaseSnapshotObject,
  resolveObjectIdForCss,
  resolveObjectIdForXPath,
} from "./focusSelectors.js";
import { formatTreeLine, normaliseSpaces } from "./treeFormatUtils.js";

export async function a11yForFrame(
  session: CDPSessionLike,
  frameId: string | undefined,
  opts: A11yOptions,
  progress?: Progress,
): Promise<AccessibilityTreeResult> {
  await runLocatorStep(progress, "enabling Accessibility", () =>
    session.send("Accessibility.enable").catch(() => {}),
  );
  await runLocatorStep(progress, "enabling Runtime", () =>
    session.send("Runtime.enable").catch(() => {}),
  );
  await runLocatorStep(progress, "enabling DOM", () => session.send("DOM.enable").catch(() => {}));

  let nodes: Protocol.Accessibility.AXNode[] = [];
  try {
    const params = frameId ? ({ frameId } as Record<string, unknown>) : {};
    ({ nodes } = await runLocatorStep(progress, "reading snapshot accessibility tree", () =>
      session.send<Protocol.Accessibility.GetFullAXTreeResponse>(
        "Accessibility.getFullAXTree",
        params,
      ),
    ));
  } catch (e) {
    progress?.throwIfStopped();
    const msg = String((e as Error)?.message ?? e ?? "");
    const isFrameScopeError =
      msg.includes("Frame with the given") ||
      msg.includes("does not belong to the target") ||
      msg.includes("is not found");
    if (!isFrameScopeError || !frameId) throw e;
    ({ nodes } = await runLocatorStep(progress, "reading snapshot accessibility tree", () =>
      session.send<Protocol.Accessibility.GetFullAXTreeResponse>("Accessibility.getFullAXTree"),
    ));
  }

  let scopeApplied = false;
  const nodesForOutline = await (async () => {
    const locator = opts.focusLocator;
    if (!locator && opts.focusBackendNodeId === undefined) return nodes;
    const sel = locator?.selector.trim();
    if (!sel && opts.focusBackendNodeId === undefined) return nodes;
    let objectId: string | null = null;
    try {
      let be = opts.focusBackendNodeId;
      if (be === undefined && sel) {
        const looksLikeXPath = /^xpath=/i.test(sel) || sel.startsWith("/");
        const nth = locator?.nth ?? 0;
        objectId = looksLikeXPath
          ? await resolveObjectIdForXPath(session, sel, frameId, nth, progress)
          : await resolveObjectIdForCss(session, sel, frameId, nth, progress);
        if (!objectId) return nodes;
        const desc = await runLocatorStep(progress, "reading snapshot focus", () =>
          session.send<Protocol.DOM.DescribeNodeResponse>("DOM.describeNode", { objectId }),
        );
        be = desc.node?.backendNodeId;
      }
      if (typeof be !== "number") return nodes;
      let target = nodes.find((n) => n.backendDOMNodeId === be);
      if (!target && opts.focusBackendNodeId !== undefined) {
        // Full AX trees can omit an ignored container even when its children
        // are accessible. Fetch its AX node to anchor the exact DOM scope.
        const partial = await runLocatorStep(
          progress,
          "reading chain scope accessibility node",
          () =>
            session.send<Protocol.Accessibility.GetPartialAXTreeResponse>(
              "Accessibility.getPartialAXTree",
              {
                backendNodeId: be,
                fetchRelatives: true,
              },
            ),
        );
        const byId = new Map(nodes.map((node) => [node.nodeId, node]));
        for (const node of partial.nodes) {
          if (!byId.has(node.nodeId)) byId.set(node.nodeId, node);
        }
        nodes = [...byId.values()];
        target = nodes.find((node) => node.backendDOMNodeId === be);
      }
      if (!target) return nodes;
      scopeApplied = true;
      const keep = new Set<string>([target.nodeId]);
      const parents = new Map<string, string>();
      const queue: Protocol.Accessibility.AXNode[] = [target];
      while (queue.length) {
        const cur = queue.shift()!;
        for (const id of cur.childIds ?? []) {
          if (keep.has(id)) continue;
          keep.add(id);
          parents.set(id, cur.nodeId);
          const child = nodes.find((n) => n.nodeId === id);
          if (child) queue.push(child);
        }
      }
      return nodes
        .filter((n) => keep.has(n.nodeId))
        .map((n) => ({ ...n, parentId: parents.get(n.nodeId) }));
    } catch {
      progress?.throwIfStopped();
      return nodes;
    } finally {
      await releaseSnapshotObject(session, objectId ?? undefined, progress);
    }
  })();

  progress?.throwIfStopped();
  const filteredNodes = foldIntoHosts(
    nodesForOutline.filter((node) => {
      const be = node.backendDOMNodeId;
      return typeof be !== "number" || !opts.isIgnoredBackendNode?.(be);
    }),
    opts.isFoldedBackendNode,
  );

  const urlMap: Record<string, string> = {};
  for (const n of filteredNodes) {
    const be = n.backendDOMNodeId;
    if (typeof be !== "number") continue;
    const url = extractUrlFromAXNode(n);
    if (!url) continue;
    const enc = opts.encode(be);
    urlMap[enc] = url;
  }

  const decorated = decorateRoles(filteredNodes, opts);
  await readMediaStates(session, frameId, decorated, opts, progress);
  const { tree } = await buildHierarchicalTree(decorated, opts);

  progress?.throwIfStopped();
  const simplified = tree.map((n) => formatTreeLine(n)).join("\n");
  return { outline: simplified.trimEnd(), urlMap, scopeApplied };
}

const MEDIA_TAGS = new Set(["video", "audio"]);

/**
 * Read whether each `<video>` and `<audio>` element is paused and muted. Their
 * accessibility nodes carry no state, and their native controls (which do)
 * live in a user-agent shadow root. Only the host element is resolved, in the
 * locator world; a node that can't be read is left without state.
 */
async function readMediaStates(
  session: CDPSessionLike,
  frameId: string | undefined,
  nodes: A11yNode[],
  opts: A11yOptions,
  progress?: Progress,
): Promise<void> {
  const media = nodes.filter(
    (n) =>
      typeof n.backendDOMNodeId === "number" &&
      !!n.encodedId &&
      MEDIA_TAGS.has(opts.tagNameMap[n.encodedId] ?? ""),
  );
  if (!media.length) return;

  let executionContextId: number | undefined;
  if (frameId) {
    try {
      ({ contextId: executionContextId } = await executionContexts.waitForLocatorWorld(
        session,
        frameId,
        800,
        progress,
        { readinessRetries: "none" },
      ));
    } catch {
      progress?.throwIfStopped();
      return;
    }
  }

  for (const node of media) {
    let objectId: string | undefined;
    try {
      ({
        object: { objectId },
      } = await runLocatorStep(
        progress,
        "reading media state",
        () =>
          session.send<Protocol.DOM.ResolveNodeResponse>("DOM.resolveNode", {
            backendNodeId: node.backendDOMNodeId,
            executionContextId,
          }),
        (late) => releaseSnapshotObject(session, late.object.objectId),
      ));
      const { result } = await runLocatorStep(progress, "reading media state", () =>
        session.send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function () { return { paused: this.paused, muted: this.muted }; }",
          returnByValue: true,
        }),
      );
      const state = result?.value as { paused?: unknown; muted?: unknown } | undefined;
      if (typeof state?.paused === "boolean" && typeof state.muted === "boolean") {
        node.media = { paused: state.paused, muted: state.muted };
      }
    } catch {
      progress?.throwIfStopped();
    } finally {
      await releaseSnapshotObject(session, objectId, progress);
    }
  }
}

/**
 * Remove folded nodes (the internals of a user-agent shadow root, such as a
 * date field's segments or a text field's inner editor) and move their
 * children up to the nearest kept ancestor. Slotted page content, such as a
 * `<details>` body, therefore stays in the outline under its host.
 */
export function foldIntoHosts(
  nodes: Protocol.Accessibility.AXNode[],
  isFolded: ((backendNodeId: number) => boolean) | undefined,
): Protocol.Accessibility.AXNode[] {
  if (!isFolded) return nodes;
  const folded = new Map<string, Protocol.Accessibility.AXNode>();
  for (const n of nodes) {
    if (typeof n.backendDOMNodeId === "number" && isFolded(n.backendDOMNodeId)) {
      folded.set(n.nodeId, n);
    }
  }
  if (!folded.size) return nodes;

  const keptParent = (id: string | undefined): string | undefined => {
    let cur = id;
    while (cur !== undefined && folded.has(cur)) cur = folded.get(cur)!.parentId;
    return cur;
  };
  const keptChildren = (ids: string[]): string[] =>
    ids.flatMap((id) => (folded.has(id) ? keptChildren(folded.get(id)!.childIds ?? []) : [id]));

  return nodes
    .filter((n) => !folded.has(n.nodeId))
    .map((n) => ({
      ...n,
      parentId: keptParent(n.parentId),
      ...(n.childIds ? { childIds: keptChildren(n.childIds) } : {}),
    }));
}

export function decorateRoles(
  nodes: Protocol.Accessibility.AXNode[],
  opts: A11yOptions,
): A11yNode[] {
  const asRole = (n: Protocol.Accessibility.AXNode) => String(n.role?.value ?? "");

  return nodes.map((n) => {
    let encodedId: string | undefined;
    if (typeof n.backendDOMNodeId === "number") {
      try {
        encodedId = opts.encode(n.backendDOMNodeId);
      } catch {}
    }

    let role = asRole(n);

    const domIsScrollable = encodedId ? opts.scrollableMap[encodedId] === true : false;
    const tag = encodedId ? opts.tagNameMap[encodedId] : undefined;
    const isHtmlElement = tag === "html";
    if ((domIsScrollable || isHtmlElement) && tag !== "#document") {
      const tagLabel = tag && tag.startsWith("#") ? tag.slice(1) : tag;
      role = tagLabel ? `scrollable, ${tagLabel}` : `scrollable${role ? `, ${role}` : ""}`;
    }

    // File inputs typically get role "button" from Chrome's AX tree;
    // override so they appear as "input, file" in the outline.
    if (tag === "input, file") {
      role = tag;
    }

    return {
      role,
      name: n.name?.value,
      description: n.description?.value,
      value: outlineValue(n.value?.value, tag),
      selected: extractBooleanProperty(n, "selected"),
      checked: extractBooleanProperty(n, "checked"),
      format: tag ? DATE_TIME_FORMATS[tag] : undefined,
      nodeId: n.nodeId,
      backendDOMNodeId: n.backendDOMNodeId,
      parentId: n.parentId,
      childIds: n.childIds,
      encodedId,
    };
  });
}

/**
 * The value formats of date and time inputs. Their segments live in a folded
 * user-agent shadow root and inserted text doesn't reach them, so the outline
 * tells the model the format that filling the input accepts.
 */
const DATE_TIME_FORMATS: Record<string, string> = {
  "input, date": "YYYY-MM-DD",
  "input, datetime-local": "YYYY-MM-DDThh:mm",
  "input, time": "hh:mm",
  "input, month": "YYYY-MM",
  "input, week": "YYYY-Www",
};

/**
 * The value the outline prints on a node's line: a native form control's
 * current value (`input`, `textarea`, `select`), or any numeric value (sliders,
 * spinbuttons, progress bars). Other string values are dropped: a
 * contenteditable textbox's value repeats its whole text, which the outline
 * already shows as its children.
 */
function outlineValue(value: unknown, tag: string | undefined): A11yNode["value"] {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !tag) return undefined;
  const isFormControl =
    tag === "input" || tag.startsWith("input, ") || tag === "textarea" || tag === "select";
  return isFormControl ? value : undefined;
}

export async function buildHierarchicalTree(
  nodes: A11yNode[],
  opts: A11yOptions,
): Promise<{ tree: A11yNode[] }> {
  const nodeMap = new Map<string, A11yNode>();

  for (const n of nodes) {
    const keep =
      !!(n.name && n.name.trim()) || !!(n.childIds && n.childIds.length) || !isStructural(n.role);
    if (!keep) continue;
    nodeMap.set(n.nodeId, { ...n });
  }

  for (const n of nodes) {
    if (!n.parentId) continue;
    const parent = nodeMap.get(n.parentId);
    const cur = nodeMap.get(n.nodeId);
    if (parent && cur) (parent.children ??= []).push(cur);
  }

  const roots = nodes
    .filter((n) => !n.parentId && nodeMap.has(n.nodeId))
    .map((n) => nodeMap.get(n.nodeId)!) as A11yNode[];

  const cleaned = (await Promise.all(roots.map(pruneStructuralSafe))).filter(Boolean) as A11yNode[];

  return { tree: cleaned };

  async function pruneStructuralSafe(node: A11yNode): Promise<A11yNode | null> {
    if (+node.nodeId < 0) return null;

    const children = node.children ?? [];
    if (!children.length) {
      return isStructural(node.role) ? null : node;
    }

    const cleanedKids = (await Promise.all(children.map(pruneStructuralSafe))).filter(
      Boolean,
    ) as A11yNode[];

    const prunedStatic = removeRedundantStaticTextChildren(node, cleanedKids);

    if (isStructural(node.role)) {
      if (prunedStatic.length === 1) return prunedStatic[0]!;
      if (prunedStatic.length === 0) return null;
    }

    let newRole = node.role;
    if ((newRole === "generic" || newRole === "none") && node.encodedId) {
      const tagName = opts.tagNameMap[node.encodedId];
      if (tagName) newRole = tagName;
    }

    if (newRole === "combobox" && node.encodedId) {
      const tagName = opts.tagNameMap[node.encodedId];
      if (tagName === "select") newRole = "select";
    }

    return { ...node, role: newRole, children: prunedStatic };
  }
}

export function isStructural(role: string): boolean {
  const r = role?.toLowerCase();
  return r === "generic" || r === "none" || r === "inlinetextbox";
}

export function extractUrlFromAXNode(ax: Protocol.Accessibility.AXNode): string | undefined {
  const props = ax.properties ?? [];
  const urlProp = props.find((p) => p.name === "url");
  const value = urlProp?.value?.value;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function toBooleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === "string") {
    const normalized = value.toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

function extractBooleanProperty(
  node: Protocol.Accessibility.AXNode,
  propertyName: string,
): boolean | undefined {
  const value = node.properties?.find((p) => p.name === propertyName)?.value?.value;
  return toBooleanValue(value);
}

/**
 * Drop StaticText children that only repeat the parent's name, or its value
 * (the outline prints the value on the parent's line, e.g. a text field's
 * contents).
 */
export function removeRedundantStaticTextChildren(
  parent: A11yNode,
  children: A11yNode[],
): A11yNode[] {
  const value = typeof parent.value === "string" ? parent.value : undefined;
  if (!parent.name && !value) return children;
  let combined = "";
  for (const c of children) {
    if (c.role === "StaticText" && c.name) {
      combined += normaliseSpaces(c.name).trim();
    }
  }
  const repeats = (text: string | undefined) => !!text && combined === normaliseSpaces(text).trim();
  if (repeats(parent.name) || repeats(value)) {
    return children.filter((c) => c.role !== "StaticText");
  }
  return children;
}
