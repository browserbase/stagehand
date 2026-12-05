import type { Locator } from "../locator.js";
import type { ElementChainTarget } from "../elementChainResolver.js";
import type { Page } from "../page.js";
import type { Progress } from "../progress.js";
import { formatApcCandidateTree } from "./tree.js";
import type { ApcAction } from "./actions.js";
import {
  prepareAnnotatedPageContent,
  type PreparedApcDocument,
  type PreparedApcNode,
} from "./candidates.js";
import {
  resolveApcScopes,
  readApcScopeMembership,
  type ApcScope,
  type ApcScopeMembership,
} from "./scopes.js";
import { ApcFrameSnapshot, mapApcDocumentsToFrames } from "./documents.js";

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
  /** Eligible capture nodes with missing identities or unresolved documents; scope may be unknown. */
  unresolvedCount: number;
};

export async function queryAnnotatedPageContentCandidates(
  page: Page,
  options: { operation: ApcLocatorOperation; scopes: readonly ApcScope[] },
  progress: Progress,
): Promise<ApcCandidateResult> {
  progress.throwIfStopped();
  if (!Array.isArray(options.scopes))
    throw new Error("APC candidates require an explicit scope list");
  if (typeof options.operation !== "string" || !Object.hasOwn(operationActions, options.operation))
    throw new Error("Unsupported APC action operation");
  if (!options.scopes.length)
    return { tree: "", candidates: [], targetsById: new Map(), unresolvedCount: 0 };

  const frames = new ApcFrameSnapshot(page, progress);
  const content = await page.captureAnnotatedPageContent(progress);
  frames.assertUnchanged();

  const prepared = prepareAnnotatedPageContent(content, progress);
  const frameIdsByDocument = await mapApcDocumentsToFrames(prepared.documents, frames, progress);
  const scopes = await resolveApcScopes(options.scopes, frames);
  const membership = await readApcScopeMembership(scopes, frames, progress);

  const action = operationActions[options.operation];
  const eligibleNodes = prepared.nodes.filter((node) => node.actions.includes(action));
  const result = buildCandidateResult(
    eligibleNodes,
    frameIdsByDocument,
    membership,
    frames,
    progress,
  );
  frames.assertUnchanged();
  return {
    ...result,
    tree: formatApcCandidateTree(
      prepared.nodes,
      frameIdsByDocument,
      membership,
      result.targetsById,
      progress,
    ),
  };
}

function buildCandidateResult(
  eligibleNodes: readonly PreparedApcNode[],
  frameIdsByDocument: ReadonlyMap<PreparedApcDocument, string>,
  membership: ApcScopeMembership,
  frames: ApcFrameSnapshot,
  progress: Progress,
): Omit<ApcCandidateResult, "tree"> {
  const resolvedCandidates: { node: PreparedApcNode; target: ElementChainTarget }[] = [];
  let unresolvedCount = 0;
  for (const node of eligibleNodes) {
    progress.throwIfStopped();
    const frameId = frameIdsByDocument.get(node.document);
    const backendNodeId = node.source.contentAttributes?.commonAncestorDomNodeId;
    if (
      !frameId ||
      !frames.hasFrame(frameId) ||
      backendNodeId === undefined ||
      !Number.isSafeInteger(backendNodeId) ||
      backendNodeId <= 0
    ) {
      unresolvedCount++;
      continue;
    }

    const liveNodeIds = membership.liveNodeIdsByFrame.get(frameId);
    if (!liveNodeIds) continue;
    if (!liveNodeIds.has(backendNodeId)) {
      unresolvedCount++;
      continue;
    }
    resolvedCandidates.push({
      node,
      target: { frameId, session: frames.getSession(frameId), backendNodeId },
    });
  }

  const candidates: { id: string; description: string }[] = [];
  const targetsById = new Map<string, ElementChainTarget>();
  const includedTargets = new Set<string>();
  for (const scope of membership.scopes) {
    for (const { node, target } of resolvedCandidates) {
      progress.throwIfStopped();
      if (target.frameId !== scope.frameId || !scope.nodeIds.has(target.backendNodeId)) continue;
      const identity = `${target.frameId}:${target.backendNodeId}`;
      if (includedTargets.has(identity)) continue;
      includedTargets.add(identity);
      candidates.push({ id: node.id, description: node.description });
      targetsById.set(node.id, target);
    }
  }
  return { candidates, targetsById, unresolvedCount };
}
