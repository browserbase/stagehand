// Messages between the service worker, the offscreen run host and a sandboxed run page.
//
//   service worker ⇄ offscreen run host   chrome.runtime port, every message carries `runId`
//   offscreen run host ⇄ run page         one MessageChannel per run, no `runId`
//
// The run host stamps `runId` from the channel a message arrived on, so a run page can only
// ever speak for its own run.
import type {
  CallbackBatchOptions,
  CallbackBatchResult,
} from "@browserbasehq/stagehand-protocol/types";
import { z } from "zod/v4";
import type { CallbackDragTransport } from "../callbackDrag.js";

export const RUN_HOST_PORT_NAME = "StagehandRunHost";
export const RUN_PAGE_PATH = "sandbox/run.html";
export const RUN_PAGE_PORT_MESSAGE = "StagehandRunPagePort";

export type SerializedError = {
  name: string;
  message: string;
  stack?: string;
  /** Validation issues, kept so a ZodError still reaches the SDK as invalid params. */
  issues?: z.core.$ZodIssue[];
};

export type RunCall =
  | { kind: "request"; request: unknown }
  | { kind: "evaluateWithShadowRoots"; pageId: string; functionSource: string }
  | { kind: "dispatchMouseEvent"; args: Parameters<CallbackDragTransport["dispatchMouseEvent"]> }
  | { kind: "frameDragPoint"; args: Parameters<CallbackDragTransport["frameDragPoint"]> };

/** Sent to a run page once its channel is open. */
export type RunStart = {
  type: "start";
  source: string;
  input: unknown;
  options: CallbackBatchOptions;
};

export type RunReply =
  | { type: "reply"; callId: number; ok: true; value: unknown }
  | { type: "reply"; callId: number; ok: false; error: SerializedError };

export type RunCallMessage = { type: "call"; callId: number; call: RunCall };

export type RunDone =
  | { type: "done"; ok: true; result: CallbackBatchResult }
  | { type: "done"; ok: false; error: SerializedError };

/** Run page → run host. */
export type RunPageMessage = RunCallMessage | RunDone;
/** Run host → run page. */
export type RunHostToPageMessage = RunStart | RunReply;

/** Service worker → run host. */
export type WorkerToHostMessage =
  | (RunStart & { runId: string })
  | (RunReply & { runId: string })
  | { type: "cancel"; runId: string };

/** Run host → service worker. */
export type HostToWorkerMessage =
  | (RunCallMessage & { runId: string })
  | (RunDone & { runId: string })
  | { type: "ready" };

// Issues cross two postMessage hops, so they are copied as plain JSON; if they cannot be,
// the error still crosses with its name and message.
function copyIssues(issues: z.core.$ZodIssue[]): Pick<SerializedError, "issues"> {
  try {
    return { issues: JSON.parse(JSON.stringify(issues)) as z.core.$ZodIssue[] };
  } catch {
    return {};
  }
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
      ...(error instanceof z.ZodError ? copyIssues(error.issues) : {}),
    };
  }
  return { name: "Error", message: String(error) };
}

export function deserializeError(error: SerializedError): Error {
  const result = error.issues ? new z.ZodError(error.issues) : new Error(error.message);
  result.name = error.name;
  if (error.stack !== undefined) result.stack = error.stack;
  return result;
}
