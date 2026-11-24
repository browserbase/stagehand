import type { Protocol } from "devtools-protocol";

type FrameId = string;
type SessionId = string;

type PendingNavigation = {
  frame: Protocol.Page.Frame;
  parentId: FrameId;
  sessionId: SessionId;
};

const MAX_PENDING_NAVIGATIONS = 128;

type FrameInfo = {
  parentId: FrameId | null;
  children: Set<FrameId>;
  lastSeen?: Protocol.Page.Frame;

  ownerSessionId?: SessionId;

  ownerBackendNodeId?: number;
};

function shellFrame(id: FrameId): Protocol.Page.Frame {
  return {
    id,
    loaderId: "",
    url: "",
    domainAndRegistry: "",
    securityOrigin: "",
    mimeType: "text/html",
    secureContextType: "InsecureScheme",
    crossOriginIsolatedContextType: "NotIsolated",
    gatedAPIFeatures: [],
  } as Protocol.Page.Frame;
}

export class FrameRegistry {
  readonly ownerTargetId: string;

  rootFrameId: FrameId;

  frames = new Map<FrameId, FrameInfo>();

  framesBySession = new Map<SessionId, Set<FrameId>>();

  private pendingNavigatedByFrame = new Map<FrameId, PendingNavigation>();
  private pendingNavigatedByParent = new Map<FrameId, Set<FrameId>>();

  constructor(ownerTargetId: string, mainFrameId: FrameId) {
    this.ownerTargetId = ownerTargetId;
    this.rootFrameId = mainFrameId;
    this.ensureNode(mainFrameId);
  }

  onFrameAttached(frameId: FrameId, parentId: FrameId | null, sessionId: SessionId): void {
    if (!parentId && frameId !== this.rootFrameId) {
      this.renameNodeId(this.rootFrameId, frameId);
      this.rootFrameId = frameId;
      this.deletePendingNavigation(frameId);
      this.setOwnerSessionIdInternal(frameId, sessionId);
      this.replayPendingNavigations(frameId);
      return;
    }

    this.ensureNode(frameId);
    if (parentId) this.ensureNode(parentId);
    this.deletePendingNavigation(frameId);
    if (parentId) this.deletePendingNavigation(parentId);

    const info = this.frames.get(frameId)!;
    const nextParent = parentId ?? null;
    if (
      nextParent &&
      (frameId === this.rootFrameId || this.isDescendantOrSelf(nextParent, frameId))
    ) {
      this.setOwnerSessionIdInternal(frameId, sessionId);
      this.replayPendingNavigations(nextParent);
      this.replayPendingNavigations(frameId);
      return;
    }

    if (info.parentId && info.parentId !== nextParent) {
      this.frames.get(info.parentId)?.children.delete(frameId);
    }
    info.parentId = nextParent;

    if (nextParent) {
      this.frames.get(nextParent)!.children.add(frameId);
    }

    this.setOwnerSessionIdInternal(frameId, sessionId);
    if (nextParent) this.replayPendingNavigations(nextParent);
    this.replayPendingNavigations(frameId);
  }

  onFrameNavigated(frame: Protocol.Page.Frame, sessionId: SessionId): void {
    const parentId = frame.parentId || null;

    if (!parentId) {
      if (frame.id !== this.rootFrameId) {
        this.renameNodeId(this.rootFrameId, frame.id);
        this.rootFrameId = frame.id;
      }
      this.ensureNode(frame.id);
      this.deletePendingNavigation(frame.id);
      const info = this.frames.get(frame.id)!;
      info.lastSeen = frame;
      this.setOwnerSessionIdInternal(frame.id, sessionId);
      this.replayPendingNavigations(frame.id);
      return;
    }

    if (!this.frames.has(parentId)) {
      const existing = this.frames.get(frame.id);
      if (!existing) {
        this.bufferPendingNavigation(frame, parentId, sessionId);
        return;
      }
      existing.lastSeen = frame;
      this.setOwnerSessionIdInternal(frame.id, sessionId);
      return;
    }

    this.deletePendingNavigation(frame.id);
    this.attachNavigatedChild(frame, parentId, sessionId);
    this.replayPendingNavigations(frame.id);
  }

  onNavigatedWithinDocument(frameId: FrameId, url: string, sessionId: SessionId): void {
    this.ensureNode(frameId);
    this.deletePendingNavigation(frameId);
    const info = this.frames.get(frameId)!;
    const lastSeen = info.lastSeen ?? shellFrame(frameId);
    info.lastSeen = { ...lastSeen, url };
    this.setOwnerSessionIdInternal(frameId, sessionId);
    this.replayPendingNavigations(frameId);
  }

  onFrameDetached(frameId: FrameId, reason: string = "remove"): void {
    if (reason === "swap") return;

    const toRemove: FrameId[] = [];
    const collect = (fid: FrameId) => {
      toRemove.push(fid);
      const kids = this.frames.get(fid)?.children ?? new Set<FrameId>();
      for (const k of kids) collect(k);
    };
    collect(frameId);

    for (const fid of toRemove) {
      this.deletePendingSubtree(fid);
      const info = this.frames.get(fid);
      if (!info) continue;

      if (info.parentId) {
        const p = this.frames.get(info.parentId);
        p?.children.delete(fid);
      }

      if (info.ownerSessionId) {
        const bag = this.framesBySession.get(info.ownerSessionId);
        bag?.delete(fid);
        if (bag && bag.size === 0) this.framesBySession.delete(info.ownerSessionId);
      }

      this.frames.delete(fid);
    }

    if (!this.frames.has(this.rootFrameId)) {
      const iter = this.frames.keys().next();
      if (!iter.done) this.rootFrameId = iter.value;
    }
  }

  adoptChildSession(childSessionId: SessionId, childMainFrameId: FrameId): void {
    this.setOwnerSessionIdInternal(childMainFrameId, childSessionId);
  }

  seedFromFrameTree(sessionId: SessionId, frameTree: Protocol.Page.FrameTree): void {
    const seededIds: FrameId[] = [];
    const walk = (tree: Protocol.Page.FrameTree, parent: FrameId | null) => {
      this.ensureNode(tree.frame.id);
      this.deletePendingNavigation(tree.frame.id);
      seededIds.push(tree.frame.id);
      const info = this.frames.get(tree.frame.id)!;
      const previousParent = info.parentId;
      const nextParent = parent ?? tree.frame.parentId ?? previousParent ?? null;

      if (previousParent && previousParent !== nextParent) {
        this.frames.get(previousParent)?.children.delete(tree.frame.id);
      }
      info.parentId = nextParent;
      if (nextParent) {
        this.ensureNode(nextParent);
        this.deletePendingNavigation(nextParent);
        seededIds.push(nextParent);
        this.frames.get(nextParent)!.children.add(tree.frame.id);
      }
      info.lastSeen =
        nextParent && !tree.frame.parentId ? { ...tree.frame, parentId: nextParent } : tree.frame;
      if (!info.ownerSessionId) {
        this.setOwnerSessionIdInternal(tree.frame.id, sessionId);
      }
      for (const c of tree.childFrames ?? []) walk(c, tree.frame.id);
    };
    walk(frameTree, null);
    for (const fid of seededIds) {
      this.replayPendingNavigations(fid);
    }
  }

  setOwnerBackendNodeId(childFrameId: FrameId, backendNodeId: number): void {
    this.ensureNode(childFrameId);
    this.frames.get(childFrameId)!.ownerBackendNodeId = backendNodeId;
  }

  mainFrameId(): FrameId {
    return this.rootFrameId;
  }

  getOwnerSessionId(frameId: FrameId): SessionId | undefined {
    return this.frames.get(frameId)?.ownerSessionId;
  }

  getOwnerBackendNodeId(frameId: FrameId): number | undefined {
    return this.frames.get(frameId)?.ownerBackendNodeId;
  }

  getParent(frameId: FrameId): FrameId | null {
    return this.frames.get(frameId)?.parentId ?? null;
  }

  listAllFrames(): FrameId[] {
    const out: FrameId[] = [];
    const dfs = (fid: FrameId) => {
      out.push(fid);
      const kids = this.frames.get(fid)?.children ?? new Set<FrameId>();
      for (const k of kids) dfs(k);
    };
    if (this.frames.has(this.rootFrameId)) dfs(this.rootFrameId);
    return out;
  }

  asProtocolFrameTree(rootId: FrameId): Protocol.Page.FrameTree {
    const build = (fid: FrameId): Protocol.Page.FrameTree => {
      const info = this.frames.get(fid);
      const frame = info?.lastSeen ?? shellFrame(fid);

      const kids = info?.children ?? new Set<FrameId>();
      const childFrames = kids.size ? [...kids].map((k) => build(k)) : undefined;

      return childFrames ? { frame, childFrames } : { frame };
    };

    return build(rootId);
  }

  sessionsForFrame(frameId: FrameId): SessionId[] {
    const info = this.frames.get(frameId);
    return info?.ownerSessionId ? [info.ownerSessionId] : [];
  }

  framesForSession(sessionId: SessionId): FrameId[] {
    return [...(this.framesBySession.get(sessionId) ?? new Set())];
  }

  ensureNode(fid: FrameId): void {
    if (this.frames.has(fid)) return;
    this.frames.set(fid, {
      parentId: null,
      children: new Set<FrameId>(),
      lastSeen: shellFrame(fid),
      ownerSessionId: undefined,
      ownerBackendNodeId: undefined,
    });
  }

  private isDescendantOrSelf(candidateId: FrameId, ancestorId: FrameId): boolean {
    let current: FrameId | null = candidateId;
    const seen = new Set<FrameId>();
    while (current !== null && !seen.has(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
      current = this.frames.get(current)?.parentId ?? null;
    }
    return false;
  }

  private attachNavigatedChild(
    frame: Protocol.Page.Frame,
    parentId: FrameId,
    sessionId: SessionId,
  ): void {
    this.ensureNode(frame.id);
    const info = this.frames.get(frame.id)!;
    if (frame.id !== this.rootFrameId && !this.isDescendantOrSelf(parentId, frame.id)) {
      if (info.parentId && info.parentId !== parentId) {
        this.frames.get(info.parentId)?.children.delete(frame.id);
      }
      info.parentId = parentId;
      this.frames.get(parentId)!.children.add(frame.id);
    }
    info.lastSeen = frame;
    this.setOwnerSessionIdInternal(frame.id, sessionId);
  }

  private bufferPendingNavigation(
    frame: Protocol.Page.Frame,
    parentId: FrameId,
    sessionId: SessionId,
  ): void {
    if (frame.id === parentId) return;
    this.deletePendingNavigation(frame.id);
    while (this.pendingNavigatedByFrame.size >= MAX_PENDING_NAVIGATIONS) {
      const oldest = this.pendingNavigatedByFrame.keys().next().value;
      if (oldest === undefined) break;
      this.deletePendingNavigation(oldest);
    }
    this.pendingNavigatedByFrame.set(frame.id, { frame, parentId, sessionId });
    let waiting = this.pendingNavigatedByParent.get(parentId);
    if (!waiting) {
      waiting = new Set<FrameId>();
      this.pendingNavigatedByParent.set(parentId, waiting);
    }
    waiting.add(frame.id);
  }

  private deletePendingNavigation(frameId: FrameId): void {
    const entry = this.pendingNavigatedByFrame.get(frameId);
    if (!entry) return;
    this.pendingNavigatedByFrame.delete(frameId);
    const waiting = this.pendingNavigatedByParent.get(entry.parentId);
    if (!waiting) return;
    waiting.delete(frameId);
    if (waiting.size === 0) {
      this.pendingNavigatedByParent.delete(entry.parentId);
    }
  }

  private deletePendingSubtree(rootId: FrameId): void {
    const queue: FrameId[] = [rootId];
    const seen = new Set<FrameId>();
    while (queue.length > 0) {
      const fid = queue.shift()!;
      if (seen.has(fid)) continue;
      seen.add(fid);
      this.deletePendingNavigation(fid);
      const waiting = this.pendingNavigatedByParent.get(fid);
      if (!waiting) continue;
      this.pendingNavigatedByParent.delete(fid);
      for (const childId of waiting) {
        if (this.pendingNavigatedByFrame.get(childId)?.parentId === fid) {
          this.pendingNavigatedByFrame.delete(childId);
        }
        queue.push(childId);
      }
    }
  }

  private replayPendingNavigations(rootParentId: FrameId): void {
    const queue: FrameId[] = [rootParentId];
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      if (!this.frames.has(parentId)) continue;
      const waiting = this.pendingNavigatedByParent.get(parentId);
      if (!waiting) continue;

      const childIds = [...waiting];
      this.pendingNavigatedByParent.delete(parentId);

      for (const childId of childIds) {
        const pending = this.pendingNavigatedByFrame.get(childId);
        if (!pending || pending.parentId !== parentId) continue;
        this.pendingNavigatedByFrame.delete(childId);
        this.attachNavigatedChild(pending.frame, parentId, pending.sessionId);
        if (this.pendingNavigatedByParent.has(childId)) {
          queue.push(childId);
        }
      }
    }
  }

  renameNodeId(oldId: FrameId, newId: FrameId): void {
    if (oldId === newId) return;
    this.ensureNode(oldId);

    const info = this.frames.get(oldId)!;
    const existingTarget = this.frames.get(newId);

    if (existingTarget) {
      if (existingTarget.parentId) {
        this.frames.get(existingTarget.parentId)?.children.delete(newId);
      }
      if (existingTarget.ownerSessionId) {
        const existingBag = this.framesBySession.get(existingTarget.ownerSessionId);
        existingBag?.delete(newId);
        if (existingBag && existingBag.size === 0) {
          this.framesBySession.delete(existingTarget.ownerSessionId);
        }
      }
    }

    const nextParentId =
      info.parentId === newId ? (existingTarget?.parentId ?? null) : info.parentId;
    const movedChildren = new Set<FrameId>();
    for (const childId of info.children) {
      if (childId !== oldId && childId !== newId) {
        movedChildren.add(childId);
      }
    }
    if (existingTarget) {
      for (const childId of existingTarget.children) {
        if (childId !== oldId && childId !== newId) {
          movedChildren.add(childId);
        }
      }
    }

    this.frames.delete(oldId);
    this.frames.set(newId, {
      ...info,
      parentId: nextParentId,
      children: movedChildren,
    });

    if (nextParentId) {
      const p = this.frames.get(nextParentId);
      if (p) {
        p.children.delete(oldId);
        p.children.add(newId);
      }
    }

    for (const c of movedChildren) {
      const ci = this.frames.get(c);
      if (ci) ci.parentId = newId;
    }

    if (info.ownerSessionId) {
      const bag = this.framesBySession.get(info.ownerSessionId);
      if (bag) {
        bag.delete(oldId);
        bag.add(newId);
      }
    }
  }

  setOwnerSessionIdInternal(frameId: FrameId, sessionId: SessionId): void {
    this.ensureNode(frameId);
    const info = this.frames.get(frameId)!;

    if (info.ownerSessionId === sessionId) return;

    if (info.ownerSessionId) {
      const prev = this.framesBySession.get(info.ownerSessionId);
      prev?.delete(frameId);
      if (prev && prev.size === 0) this.framesBySession.delete(info.ownerSessionId);
    }

    info.ownerSessionId = sessionId;
    const bag = this.framesBySession.get(sessionId) ?? new Set<FrameId>();
    bag.add(frameId);
    this.framesBySession.set(sessionId, bag);
  }
}
