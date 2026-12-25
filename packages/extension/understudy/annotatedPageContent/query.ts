import type { Locator } from "../locator.js";
import type { ElementChainTarget } from "../elementChainResolver.js";
import type { Page } from "../page.js";
import type { Progress } from "../progress.js";
import { buildApcCandidateTree } from "./tree.js";
import type { ApcAction } from "./actions.js";
import {
  collectAnnotatedPageContent,
  describeAnnotatedPageContent,
  type LabelToggle,
  type PreparedApcDocument,
  type PreparedApcNode,
} from "./candidates.js";
import {
  resolveApcScopes,
  readApcScopeMembership,
  type ApcScope,
  type ApcScopeMembership,
} from "./scopes.js";
import { ApcFrameChangedError, ApcFrameSnapshot, mapApcDocumentsToFrames } from "./documents.js";
import { readLabelToggles } from "./labelControls.js";

export const operationActions = {
  click: "click",
  sendClickEvent: "click",
  fill: "fill",
  type: "type",
  selectOption: "select",
  setInputFiles: "upload",
  hover: "hover",
  scrollTo: "scroll",
} as const satisfies Partial<Record<keyof Locator, ApcAction>>;

export type ApcLocatorOperation = keyof typeof operationActions;

export type ApcCandidateResult = {
  tree: string;
  candidates: readonly { id: string; description: string }[];
  targetsById: ReadonlyMap<string, ElementChainTarget>;
  /** Present when the candidates do not fit one request. */
  split?: {
    groups: string[][];
    /** The tree for a set of candidates, in which exactly those carry IDs. */
    treeFor(ids: readonly string[]): string;
  };
};

export async function queryAnnotatedPageContentCandidates(
  page: Page,
  options: {
    operation: ApcLocatorOperation;
    scopes: readonly ApcScope[];
    /** How large the tree may be before it is cut down to the context nearest the targets. */
    targetStateChars?: number;
    maxChoices?: number;
    maxRequests?: number;
    maxStateChars?: number;
  },
  progress: Progress,
): Promise<ApcCandidateResult> {
  progress.throwIfStopped();
  if (!Array.isArray(options.scopes))
    throw new Error("APC candidates require an explicit scope list");
  if (typeof options.operation !== "string" || !Object.hasOwn(operationActions, options.operation))
    throw new Error("Unsupported APC action operation");
  if (!options.scopes.length) return { tree: "", candidates: [], targetsById: new Map() };

  const frames = new ApcFrameSnapshot(page, progress);
  const content = await page.captureAnnotatedPageContent(progress);
  frames.assertUnchanged();

  const collected = collectAnnotatedPageContent(content, progress);
  const scopes = resolveApcScopes(options.scopes, frames);
  const frameIdsByDocument = await mapApcDocumentsToFrames(
    collected.documents,
    frames,
    scopes.map(({ frameId }) => frameId),
    progress,
  );
  const membership = await readApcScopeMembership(scopes, frames, progress);

  const action = operationActions[options.operation];
  const toggles = new Map<PreparedApcNode, LabelToggle>();
  if (action === "click") {
    const labelsByFrame = new Map<string, PreparedApcNode[]>();
    for (const node of collected.nodes) {
      const frameId = node.missingControl && frameIdsByDocument.get(node.document);
      if (!frameId || !membership.liveNodeIdsByFrame.has(frameId)) continue;
      const labels = labelsByFrame.get(frameId);
      if (labels) labels.push(node);
      else labelsByFrame.set(frameId, [node]);
    }
    for (const [frameId, labels] of labelsByFrame) {
      let found: ReadonlyMap<number, LabelToggle>;
      try {
        found = await readLabelToggles(frames.getSession(frameId), frameId, progress, () =>
          frames.assertUnchanged(),
        );
      } catch (error) {
        progress.throwIfStopped();
        if (error instanceof ApcFrameChangedError) throw error;
        // Hidden toggles are an extra; the page's other candidates do not depend on them.
        continue;
      }
      for (const label of labels) {
        const toggle = found.get(label.source.contentAttributes?.commonAncestorDomNodeId ?? -1);
        if (toggle) toggles.set(label, toggle);
      }
    }
  }
  const prepared = describeAnnotatedPageContent(collected, progress, { action, toggles });
  const eligibleNodes = prepared.nodes.filter((node) => node.actions.includes(action));
  const { idsByNode, ...result } = buildCandidateResult(
    eligibleNodes,
    frameIdsByDocument,
    membership,
    frames,
    progress,
    action === "scroll",
  );
  frames.assertUnchanged();
  const tree = buildApcCandidateTree(
    prepared.nodes,
    frameIdsByDocument,
    membership,
    idsByNode,
    progress,
  );
  const { maxChoices, maxRequests, maxStateChars } = options;
  let targetChars = options.targetStateChars;
  let groups: string[][] = [];
  if (maxChoices !== undefined && targetChars !== undefined) {
    groups = tree.groups({ maxChoices, targetChars });
    // Larger requests are better than more of them than an action may make.
    while (
      maxRequests !== undefined &&
      maxStateChars !== undefined &&
      groups.length > maxRequests &&
      targetChars < maxStateChars
    ) {
      targetChars = Math.min(targetChars * 2, maxStateChars);
      groups = tree.groups({ maxChoices, targetChars });
    }
  }
  const size = targetChars;
  return {
    ...result,
    tree: tree.print({ targetChars: size }),
    ...(groups.length > 1
      ? {
          split: { groups, treeFor: (ids) => tree.print({ ids: new Set(ids), targetChars: size }) },
        }
      : {}),
  };
}

function buildCandidateResult(
  eligibleNodes: readonly PreparedApcNode[],
  frameIdsByDocument: ReadonlyMap<PreparedApcDocument, string>,
  membership: ApcScopeMembership,
  frames: ApcFrameSnapshot,
  progress: Progress,
  scrollsDocuments = false,
): Omit<ApcCandidateResult, "tree"> & { idsByNode: ReadonlyMap<PreparedApcNode, string> } {
  const wholeDocuments = new Set(
    membership.scopes
      .filter((scope) => scope.rootNodeId === undefined)
      .map(({ frameId }) => frameId),
  );
  const resolvedCandidates: { node: PreparedApcNode; target: ElementChainTarget }[] = [];
  for (const node of eligibleNodes) {
    progress.throwIfStopped();
    const frameId = frameIdsByDocument.get(node.document);
    const attributes = node.source.contentAttributes;
    // A document's root is the document, not an element: its scrolling element stands in for it.
    const backendNodeId =
      attributes?.attributeType !== "CONTENT_ATTRIBUTE_ROOT"
        ? attributes?.commonAncestorDomNodeId
        : scrollsDocuments && frameId && wholeDocuments.has(frameId)
          ? membership.scrollingElementByFrame.get(frameId)
          : undefined;
    if (
      !frameId ||
      !frames.hasFrame(frameId) ||
      backendNodeId === undefined ||
      !Number.isSafeInteger(backendNodeId) ||
      backendNodeId <= 0
    )
      continue;
    if (!membership.liveNodeIdsByFrame.get(frameId)?.has(backendNodeId)) continue;
    resolvedCandidates.push({
      node,
      target: { frameId, session: frames.getSession(frameId), backendNodeId },
    });
  }

  const included: typeof resolvedCandidates = [];
  const includedTargets = new Set<string>();
  for (const scope of membership.scopes) {
    for (const { node, target } of resolvedCandidates) {
      progress.throwIfStopped();
      if (target.frameId !== scope.frameId || !scope.nodeIds.has(target.backendNodeId)) continue;
      const identity = `${target.frameId}:${target.backendNodeId}`;
      if (includedTargets.has(identity)) continue;
      includedTargets.add(identity);
      included.push({ node, target });
    }
  }
  // Number only the targets, in page order, so the IDs in the tree read 0, 1, 2 from the top.
  // Start at 0: the AI SDK's generic decision wrapper (used by Anthropic) relabels choices
  // c0, c1, ... by position, and models answer with the ID they saw in the tree.
  const chosen = new Set(included.map(({ node }) => node));
  const idsByNode = new Map<PreparedApcNode, string>();
  for (const { node } of resolvedCandidates)
    if (chosen.has(node)) idsByNode.set(node, String(idsByNode.size));
  return {
    candidates: included.map(({ node }) => ({
      id: idsByNode.get(node)!,
      description: node.description,
    })),
    targetsById: new Map(included.map(({ node, target }) => [idsByNode.get(node)!, target])),
    idsByNode,
  };
}
