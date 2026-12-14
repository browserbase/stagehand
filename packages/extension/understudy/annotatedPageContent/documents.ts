import type { CDPSessionLike } from "../cdp.js";
import { findContentFrameId } from "../frameLocator.js";
import type { Page } from "../page.js";
import type { Progress } from "../progress.js";
import type { PreparedApcDocument } from "./candidates.js";

type FrameState = { session: CDPSessionLike; loaderId?: string };

export class ApcFrameChangedError extends Error {
  constructor(frameId: string) {
    super(`APC frame changed during candidate preparation: ${frameId}`);
    this.name = "ApcFrameChangedError";
  }
}

export class ApcFrameSnapshot {
  private readonly originalFrames = new Map<string, FrameState>();
  private readonly usedFrameIds = new Set<string>();
  readonly mainFrameId: string;

  constructor(
    private readonly page: Page,
    private readonly progress: Progress,
  ) {
    this.mainFrameId = page.mainFrameId();
    for (const [frameId, frame] of page.registry.frames) {
      this.originalFrames.set(frameId, {
        session: page.getSessionForFrame(frameId),
        loaderId: frame.lastSeen?.loaderId,
      });
    }
    this.getSession(this.mainFrameId);
  }

  hasFrame(frameId: string): boolean {
    return this.originalFrames.has(frameId);
  }

  /** Whether the frame still has the session & document it had when the snapshot was taken. */
  isUnchanged(frameId: string): boolean {
    const original = this.originalFrames.get(frameId);
    const current = this.page.registry.frames.get(frameId);
    return (
      !!original &&
      !!current &&
      this.page.getSessionForFrame(frameId) === original.session &&
      current.lastSeen?.loaderId === original.loaderId
    );
  }

  getSession(frameId: string): CDPSessionLike {
    this.progress.throwIfStopped();
    if (!this.isUnchanged(frameId)) throw new ApcFrameChangedError(frameId);
    this.usedFrameIds.add(frameId);
    return this.originalFrames.get(frameId)!.session;
  }

  assertUnchanged(): void {
    this.progress.throwIfStopped();
    for (const frameId of this.usedFrameIds) this.getSession(frameId);
  }

  async findChildFrame(parentFrameId: string, iframeNodeId: number): Promise<string | undefined> {
    const session = this.getSession(parentFrameId);
    const childFrameId = await findContentFrameId(
      this.page,
      { session, frameId: parentFrameId },
      iframeNodeId,
      this.progress,
      0,
    );
    this.assertUnchanged();
    return childFrameId;
  }
}

/** APC document tokens are not CDP frame IDs; match child frames through their iframe elements. */
export async function mapApcDocumentsToFrames(
  documents: readonly PreparedApcDocument[],
  frames: ApcFrameSnapshot,
  progress: Progress,
): Promise<ReadonlyMap<PreparedApcDocument, string>> {
  const frameIdsByDocument = new Map<PreparedApcDocument, string>();
  for (const document of documents) {
    progress.throwIfStopped();
    if (!document.owner) {
      frameIdsByDocument.set(document, frames.mainFrameId);
      continue;
    }
    const parentFrameId = frameIdsByDocument.get(document.owner.document);
    const iframeNodeId = document.owner.source.contentAttributes?.commonAncestorDomNodeId;
    if (
      !parentFrameId ||
      iframeNodeId === undefined ||
      !Number.isSafeInteger(iframeNodeId) ||
      iframeNodeId <= 0
    )
      continue;
    const childFrameId = await frames.findChildFrame(parentFrameId, iframeNodeId);
    if (childFrameId && frames.hasFrame(childFrameId))
      frameIdsByDocument.set(document, childFrameId);
  }
  return frameIdsByDocument;
}
