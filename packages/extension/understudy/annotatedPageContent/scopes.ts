import type { ElementChainTarget } from "../elementChainResolver.js";
import type { Progress } from "../progress.js";
import { ApcFrameChangedError, type ApcFrameSnapshot } from "./documents.js";
import { readFrameScopeMembership } from "./scopeMembership.js";

export type ApcScope =
  | { type: "document"; frameId: string }
  | { type: "element"; target: ElementChainTarget }
  | { type: "frame"; target: ElementChainTarget; frameId: string };

type ResolvedApcScope = { frameId: string; rootNodeId?: number };

export type ApcScopeMembership = {
  liveNodeIdsByFrame: ReadonlyMap<string, ReadonlySet<number>>;
  scrollingElementByFrame: ReadonlyMap<string, number>;
  scopes: readonly { frameId: string; rootNodeId?: number; nodeIds: ReadonlySet<number> }[];
};

export function resolveApcScopes(
  scopes: readonly ApcScope[],
  frames: ApcFrameSnapshot,
): ResolvedApcScope[] {
  const resolved: ResolvedApcScope[] = [];
  for (const scope of scopes) {
    if (scope.type === "document") {
      frames.getSession(scope.frameId);
      resolved.push({ frameId: scope.frameId });
      continue;
    }
    if (scope.type !== "element" && scope.type !== "frame")
      throw new Error("Invalid APC scope type");
    const { frameId, session, backendNodeId } = scope.target;
    if (
      frames.getSession(frameId) !== session ||
      !Number.isSafeInteger(backendNodeId) ||
      backendNodeId <= 0
    )
      throw new Error("Invalid or stale APC scope target");
    if (scope.type === "element") {
      resolved.push({ frameId, rootNodeId: backendNodeId });
      continue;
    }
    const parentFrameId =
      typeof scope.frameId === "string" ? frames.parentOf(scope.frameId) : undefined;
    // The page can replace the iframe after the scope was resolved.
    if (parentFrameId === null) throw new ApcFrameChangedError(scope.frameId);
    if (parentFrameId !== frameId)
      throw new Error("APC frame scope has no attached child document");
    frames.getSession(scope.frameId);
    resolved.push({ frameId: scope.frameId });
  }
  return resolved;
}

export async function readApcScopeMembership(
  scopes: readonly ResolvedApcScope[],
  frames: ApcFrameSnapshot,
  progress: Progress,
): Promise<ApcScopeMembership> {
  const scopesByFrame = new Map<string, { scope: ResolvedApcScope; originalIndex: number }[]>();
  scopes.forEach((scope, originalIndex) => {
    const group = scopesByFrame.get(scope.frameId) ?? [];
    group.push({ scope, originalIndex });
    scopesByFrame.set(scope.frameId, group);
  });

  const liveNodeIdsByFrame = new Map<string, ReadonlySet<number>>();
  const scrollingElementByFrame = new Map<string, number>();
  const matchesByScope: { frameId: string; rootNodeId?: number; nodeIds: ReadonlySet<number> }[] =
    [];
  for (const [frameId, group] of scopesByFrame) {
    const membership = await readFrameScopeMembership(
      frames.getSession(frameId),
      frameId,
      group.map(({ scope }) => scope.rootNodeId),
      progress,
      () => frames.assertUnchanged(),
    );
    liveNodeIdsByFrame.set(frameId, membership.liveNodeIds);
    if (membership.scrollingElementId !== undefined)
      scrollingElementByFrame.set(frameId, membership.scrollingElementId);
    group.forEach(({ originalIndex, scope }, groupIndex) => {
      matchesByScope[originalIndex] = { ...scope, nodeIds: membership.nodeIdsByScope[groupIndex]! };
    });
  }
  return { liveNodeIdsByFrame, scrollingElementByFrame, scopes: matchesByScope };
}
