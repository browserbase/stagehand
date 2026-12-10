import type { Progress } from "../progress.js";
import type { PreparedApcDocument, PreparedApcNode } from "./candidates.js";
import { isHiddenFromView } from "./actions.js";
import { collapseWhitespace, describeApcNode } from "./describe.js";
import type { ApcScopeMembership } from "./scopes.js";

/** Only resolved action targets receive IDs; other nodes provide scoped page context. */
export function formatApcCandidateTree(
  nodes: readonly PreparedApcNode[],
  frameIdsByDocument: ReadonlyMap<PreparedApcDocument, string>,
  membership: ApcScopeMembership,
  idsByNode: ReadonlyMap<PreparedApcNode, string>,
  progress: Progress,
): string {
  progress.throwIfStopped();
  if (!idsByNode.size) return "";
  const scopesByFrame = new Map<string, { wholeDocument: boolean; nodeIds: Set<number> }>();
  for (const scope of membership.scopes) {
    const group = scopesByFrame.get(scope.frameId) ?? {
      wholeDocument: false,
      nodeIds: new Set<number>(),
    };
    group.wholeDocument ||= scope.rootNodeId === undefined;
    for (const id of scope.nodeIds) group.nodeIds.add(id);
    if (
      scope.rootNodeId !== undefined &&
      membership.liveNodeIdsByFrame.get(scope.frameId)?.has(scope.rootNodeId)
    )
      group.nodeIds.add(scope.rootNodeId);
    scopesByFrame.set(scope.frameId, group);
  }

  const framesWithTargets = new Set(
    [...idsByNode.keys()].flatMap((node) => frameIdsByDocument.get(node.document) ?? []),
  );
  const entries: TreeEntry[] = [];
  // The entry a node's children hang from: its own, or its nearest printed ancestor's.
  const entryByNode = new Map<PreparedApcNode, number | undefined>();
  const inScope = new Map<PreparedApcNode, boolean>();
  const omittedControls = new Set<PreparedApcNode>();
  for (const node of nodes) {
    progress.throwIfStopped();
    const frameId = frameIdsByDocument.get(node.document);
    if (!frameId || !framesWithTargets.has(frameId)) continue;
    const scope = scopesByFrame.get(frameId)!;
    const parent = node.parent?.document === node.document ? node.parent : undefined;
    const attributes = node.source.contentAttributes ?? {};
    const domId = attributes.commonAncestorDomNodeId;
    // Scope membership contains elements. APC text nodes can carry their own text-node IDs.
    const inheritsScope =
      domId === undefined || attributes.attributeType === "CONTENT_ATTRIBUTE_TEXT";
    const included =
      (scope.wholeDocument && attributes.attributeType === "CONTENT_ATTRIBUTE_ROOT") ||
      (domId !== undefined && scope.nodeIds.has(domId)) ||
      (inheritsScope && (parent ? inScope.get(parent) === true : scope.wholeDocument));
    inScope.set(node, included);

    const id = idsByNode.get(node);
    const selectable = id !== undefined;
    // Excluded controls can have descendants containing their entered values, & text a user
    // cannot see is not evidence about the page.
    const omitted =
      !selectable &&
      (node.ownsContent ||
        isHiddenFromView(attributes) ||
        (parent !== undefined && omittedControls.has(parent)));
    if (omitted) omittedControls.add(node);
    const parentEntry = parent ? entryByNode.get(parent) : undefined;
    entryByNode.set(node, parentEntry);
    // A selectable ancestor's description already carries this text.
    const repeated = node.labelSource !== undefined && idsByNode.has(node.labelSource);
    if (!included || node.internal || omitted || repeated) continue;

    const text =
      attributes.label ||
      attributes.textData?.textContent ||
      attributes.svgRootData?.innerText ||
      attributes.imageData?.imageCaption;
    const description = selectable
      ? node.description
      : describeApcNode(attributes, collapseWhitespace(text), progress);
    // Only a type word: no ID, no text, & no state.
    const bare = !selectable && /^[a-z_]+$/u.test(description);
    entryByNode.set(node, entries.length);
    entries.push({
      frameId,
      parent: parentEntry,
      lines: description
        .split("\n")
        .map((line, index) => `${selectable && index === 0 ? `[${id}] ` : ""}${line}`),
      bare,
      collapsible: bare && collapsibleTypes.has(description),
    });
  }

  // An entry is printed when it says something itself or something beneath it does.
  const printedChildren = entries.map(() => 0);
  const kept = entries.map(() => false);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    kept[i] = !entry.bare || printedChildren[i]! > 0;
    if (kept[i] && entry.parent !== undefined) printedChildren[entry.parent]!++;
  }
  const linesByFrame = new Map<string, string[]>();
  const childDepths: number[] = [];
  for (const [i, entry] of entries.entries()) {
    progress.throwIfStopped();
    const depth = entry.parent === undefined ? 0 : childDepths[entry.parent]!;
    // A wrapper around one thing adds a level & nothing else.
    const skipped = !kept[i] || (entry.collapsible && printedChildren[i] === 1);
    childDepths[i] = skipped ? depth : depth + 1;
    if (skipped) continue;
    const lines = linesByFrame.get(entry.frameId) ?? [];
    const prefix = "  ".repeat(depth);
    for (const line of entry.lines) lines.push(`${prefix}${line}`);
    linesByFrame.set(entry.frameId, lines);
  }
  return [...framesWithTargets]
    .map((frameId) => linesByFrame.get(frameId)?.join("\n") ?? "")
    .filter(Boolean)
    .join("\n\n");
}

type TreeEntry = {
  frameId: string;
  parent: number | undefined;
  lines: string[];
  bare: boolean;
  collapsible: boolean;
};

/** Structure that says nothing about its contents. Rows, lists, forms & labels group theirs. */
const collapsibleTypes = new Set(["root", "container"]);
