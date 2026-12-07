import type { PromptLocatorDescriptor } from "@browserbasehq/stagehand-protocol/types";
import type { Protocol } from "devtools-protocol";
import type { ApcLocatorOperation } from "./annotatedPageContent/query.js";
import { ApcFrameSnapshot } from "./annotatedPageContent/documents.js";
import { TargetLocator } from "./chainLocator.js";
import type { ElementChainTarget } from "./elementChainResolver.js";
import { Frame } from "./frame.js";
import type { Page } from "./page.js";
import { runLocatorStep, type Progress } from "./progress.js";
import {
  PromptTargetResolver,
  type PromptDecision,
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

export async function resolvePromptLocator(
  page: Page,
  request: PromptLocatorDescriptor,
  operation: ApcLocatorOperation,
  choose: PromptDecision,
  progress: Progress,
): Promise<PromptTargetLocator> {
  const result = await new PromptTargetResolver(page, choose).resolve(
    { prompt: request.prompt.value, prefix: request.prompt.prefix, operation },
    progress,
  );
  progress.throwIfStopped();
  if (result.status === "no_match") throw new PromptLocatorNoMatchError(result);
  if (result.status === "refused") throw new PromptLocatorRefusedError();
  return new PromptTargetLocator(page, result.target, progress);
}

export class PromptTargetLocator extends TargetLocator {
  private readonly frames: ApcFrameSnapshot;

  constructor(page: Page, target: ElementChainTarget, progress: Progress) {
    super(
      new Frame(target.session, target.frameId, page.pageId, page.browserIsRemote, page.logger),
      target.backendNodeId,
    );
    this.frames = new ApcFrameSnapshot(page, progress);
    if (this.frames.getSession(target.frameId) !== target.session)
      throw new Error("Prompt target frame is no longer available");
  }

  override async resolveNode(progress?: Progress) {
    this.frames.assertUnchanged();
    const node = await super.resolveNode(progress);
    try {
      const response = await runLocatorStep(progress, "checking prompt target attachment", () =>
        this.frame.session.send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
          objectId: node.objectId,
          functionDeclaration:
            "function() { return this.isConnected && this.ownerDocument === document; }",
          returnByValue: true,
        }),
      );
      this.frames.assertUnchanged();
      if (response.exceptionDetails || response.result.value !== true)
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
}
