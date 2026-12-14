import type { PromptLocatorDescriptor } from "@browserbasehq/stagehand-protocol/types";
import type { Protocol } from "devtools-protocol";
import type { ApcLocatorOperation } from "./annotatedPageContent/query.js";
import { ApcFrameSnapshot } from "./annotatedPageContent/documents.js";
import { isCdpClosedError } from "./cdp.js";
import { TargetLocator } from "./chainLocator.js";
import { executionContexts } from "./executionContextRegistry.js";
import type { ElementChainTarget } from "./elementChainResolver.js";
import { Frame } from "./frame.js";
import type { Page } from "./page.js";
import { runLocatorStep, type Progress } from "./progress.js";
import {
  PromptTargetResolver,
  type PromptDecision,
  type PromptStateLimits,
  type PromptTargetResult,
} from "./promptTargetResolver.js";

type PromptNoMatch = Extract<PromptTargetResult, { status: "no_match" }>;

export class PromptLocatorNoMatchError extends Error {
  readonly reason: PromptNoMatch["reason"];
  readonly matchProbability?: number;

  constructor(result: PromptNoMatch) {
    super(
      `No element matched the prompt: ${
        result.reason === "below_match_threshold"
          ? `the decision model gave a match probability of ${result.matchProbability}`
          : result.reason === "no_scope"
            ? "the scope before the prompt matched no elements"
            : "the scope has no elements that support this action"
      }`,
    );
    this.name = "PromptLocatorNoMatchError";
    this.reason = result.reason;
    if (result.reason === "below_match_threshold") this.matchProbability = result.matchProbability;
  }
}

export class PromptLocatorRefusedError extends Error {
  constructor() {
    super("The decision model declined to select a prompt target");
    this.name = "PromptLocatorRefusedError";
  }
}

export class PromptLocatorTooLargeError extends Error {
  constructor(result: Extract<PromptTargetResult, { status: "too_large" }>) {
    super(
      `The prompt's scope is too large for the decision model: ${result.candidates} elements support this action & ${
        "requests" in result
          ? `would take ${result.requests} decision requests, over the limit of ${result.maxRequests}`
          : `need ${result.stateChars} characters of page context, over the limit of ${result.maxStateChars}`
      }. Narrow the scope with a locator before getByPrompt()`,
    );
    this.name = "PromptLocatorTooLargeError";
  }
}

export async function resolvePromptLocator(
  page: Page,
  request: PromptLocatorDescriptor,
  operation: ApcLocatorOperation,
  choose: PromptDecision,
  progress: Progress,
  limits?: PromptStateLimits,
): Promise<PromptTargetLocator> {
  const result = await new PromptTargetResolver(page, choose, undefined, limits).resolve(
    { prompt: request.prompt.value, prefix: request.prompt.prefix, operation },
    progress,
  );
  progress.throwIfStopped();
  if (result.status === "no_match") throw new PromptLocatorNoMatchError(result);
  if (result.status === "refused") throw new PromptLocatorRefusedError();
  if (result.status === "too_large") throw new PromptLocatorTooLargeError(result);
  return new PromptTargetLocator(page, result.target, progress, request.prompt.value);
}

export class PromptTargetLocator extends TargetLocator {
  private readonly frames: ApcFrameSnapshot;
  private readonly targetBackendNodeId: Protocol.DOM.BackendNodeId;

  constructor(
    page: Page,
    target: ElementChainTarget,
    progress: Progress,
    private readonly prompt: string,
  ) {
    super(
      new Frame(target.session, target.frameId, page.pageId, page.browserIsRemote, page.logger),
      target.backendNodeId,
    );
    this.targetBackendNodeId = target.backendNodeId;
    this.frames = new ApcFrameSnapshot(page, progress);
    if (this.frames.getSession(target.frameId) !== target.session)
      throw new Error("Prompt target frame is no longer available");
  }

  protected override get description(): string {
    return `prompt ${JSON.stringify(this.prompt)}`;
  }

  override async resolveNode(progress?: Progress) {
    this.frames.assertUnchanged();
    const node = await super.resolveNode(progress);
    try {
      const attached = await this.isAttachedToFrameDocument(progress);
      this.frames.assertUnchanged();
      if (!attached)
        throw new Error("Selected prompt target is no longer attached to its document");
      return node;
    } catch (error) {
      const release = () =>
        this.frame.session.send("Runtime.releaseObject", { objectId: node.objectId });
      if (progress) await progress.cleanup(release);
      else await release().catch(() => {});
      throw error;
    }
  }

  /**
   * Chrome resolves a node in the document that owns it now, where `document` is always its
   * owner. The selected frame's own world still sees that frame's document, so check there.
   */
  private async isAttachedToFrameDocument(progress?: Progress): Promise<boolean> {
    const session = this.frame.session;
    const release = (objectId?: string) =>
      objectId ? session.send("Runtime.releaseObject", { objectId }) : Promise.resolve();
    let objectId: string | undefined;
    try {
      const executionContextId = await executionContexts.waitForMainWorld(
        session,
        this.frame.frameId,
        undefined,
        progress,
      );
      const resolved = await runLocatorStep(
        progress,
        "checking prompt target attachment",
        () =>
          session.send<Protocol.DOM.ResolveNodeResponse>("DOM.resolveNode", {
            backendNodeId: this.targetBackendNodeId,
            executionContextId,
          }),
        (response) => release(response.object.objectId),
      );
      objectId = resolved.object.objectId;
      if (!objectId) return false;
      const response = await runLocatorStep(progress, "checking prompt target attachment", () =>
        session.send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration:
            "function() { return this.isConnected && this.ownerDocument === document; }",
          returnByValue: true,
        }),
      );
      return !response.exceptionDetails && response.result.value === true;
    } catch (error) {
      progress?.throwIfStopped();
      if (isCdpClosedError(error)) throw error;
      // The frame's world cannot reach a node that now belongs to another origin's document.
      return false;
    } finally {
      const cleanup = () => release(objectId);
      if (progress) await progress.cleanup(cleanup);
      else await cleanup().catch(() => {});
    }
  }
}
