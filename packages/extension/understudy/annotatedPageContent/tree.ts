import type { ElementChainTarget } from "../elementChainResolver.js";
import type { Progress } from "../progress.js";
import type { PreparedApcDocument, PreparedApcNode } from "./candidates.js";
import { isHiddenFromView } from "./actions.js";
import { describeApcNode } from "./describe.js";
import type { ApcScopeMembership } from "./scopes.js";

/** Only resolved action targets receive IDs; other nodes provide scoped page context. */
export function formatApcCandidateTree(
  nodes: readonly PreparedApcNode[],
  frameIdsByDocument: ReadonlyMap<PreparedApcDocument, string>,
  membership: ApcScopeMembership,
  targetsById: ReadonlyMap<string, ElementChainTarget>,
  progress: Progress,
): string {
  progress.throwIfStopped();
  if (!targetsById.size) return "";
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

  const framesWithTargets = new Set([...targetsById.values()].map((target) => target.frameId));
  const linesByFrame = new Map<string, string[]>();
  const inScope = new Map<PreparedApcNode, boolean>();
  const depths = new Map<PreparedApcNode, number>();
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

    const selectable = targetsById.has(node.id);
    // Excluded controls can have descendants containing their entered values, & text a user
    // cannot see is not evidence about the page.
    const omitted =
      !selectable &&
      (node.ownsContent ||
        isHiddenFromView(attributes) ||
        (parent !== undefined && omittedControls.has(parent)));
    if (omitted) omittedControls.add(node);
    const depth = parent ? (depths.get(parent) ?? 0) : 0;
    depths.set(node, depth);
    // A selectable ancestor's description already carries this text.
    const repeated = node.labelSource !== undefined && targetsById.has(node.labelSource.id);
    if (!included || node.internal || omitted || repeated) continue;

    const text =
      attributes.label ||
      attributes.textData?.textContent ||
      attributes.svgRootData?.innerText ||
      attributes.imageData?.imageCaption;
    const description = selectable
      ? node.description
      : describeApcNode(attributes, text?.replace(/\s+/gu, " ").trim(), progress);
    const lines = linesByFrame.get(frameId) ?? [];
    const prefix = "  ".repeat(depth);
    description.split("\n").forEach((line, index) => {
      lines.push(`${prefix}${selectable && index === 0 ? `[${node.id}] ` : ""}${line}`);
    });
    linesByFrame.set(frameId, lines);
    depths.set(node, depth + 1);
  }
  return [...framesWithTargets]
    .map((frameId) => linesByFrame.get(frameId)?.join("\n") ?? "")
    .filter(Boolean)
    .join("\n\n");
}
