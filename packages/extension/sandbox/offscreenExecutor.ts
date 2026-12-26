// Service-worker side of the offscreen run host: starts each callback batch in its own
// sandboxed run page and serves that page's calls through the batch's bridge.
import type { CallbackBatchResult } from "@browserbasehq/stagehand-protocol/types";
import type { CallbackBatchBridge, CallbackBatchExecutor } from "../callbackBatch.js";
import {
  RUN_HOST_PORT_NAME,
  deserializeError,
  serializeError,
  type HostToWorkerMessage,
  type RunCall,
  type WorkerToHostMessage,
} from "./runMessages.js";

const RUN_HOST_CONNECT_TIMEOUT_MS = 10_000;

type ChromeEvent<Arguments extends unknown[] = []> = {
  addListener(listener: (...args: Arguments) => void): void;
};

export type RunHostPort = {
  name: string;
  postMessage(message: unknown): void;
  onMessage: ChromeEvent<[message: unknown]>;
  onDisconnect: ChromeEvent;
};

export type OffscreenExecutorDependencies = {
  /** Creates the offscreen document that loads the run host, if it is not open. */
  ensureDocument(): Promise<void>;
  onConnect: ChromeEvent<[port: RunHostPort]>;
};

type ActiveRun = {
  bridge: CallbackBatchBridge;
  resolve(result: CallbackBatchResult): void;
  reject(error: Error): void;
};

export function createOffscreenCallbackExecutor(
  dependencies: OffscreenExecutorDependencies,
): CallbackBatchExecutor {
  const runs = new Map<string, ActiveRun>();
  let host: RunHostPort | null = null;
  let hostWaiters: Array<(port: RunHostPort) => void> = [];

  const send = (port: RunHostPort, message: WorkerToHostMessage) => port.postMessage(message);

  async function serveCall(port: RunHostPort, runId: string, callId: number, call: RunCall) {
    const run = runs.get(runId);
    try {
      if (!run) throw new Error("Stagehand callback batch has completed");
      let value: unknown;
      switch (call.kind) {
        case "request":
          value = await run.bridge.request(call.request);
          break;
        case "evaluateWithShadowRoots":
          value = await run.bridge.evaluateWithShadowRoots(call.pageId, call.functionSource);
          break;
        case "dispatchMouseEvent":
          await run.bridge.dispatchMouseEvent(...call.args);
          break;
        case "frameDragPoint":
          value = await run.bridge.frameDragPoint(...call.args);
          break;
        default:
          throw new Error("Unknown callback bridge operation");
      }
      send(port, { type: "reply", runId, callId, ok: true, value });
    } catch (error) {
      send(port, { type: "reply", runId, callId, ok: false, error: serializeError(error) });
    }
  }

  dependencies.onConnect.addListener((port) => {
    if (port.name !== RUN_HOST_PORT_NAME) return;
    host = port;
    port.onMessage.addListener((raw) => {
      const message = raw as HostToWorkerMessage;
      if (message.type === "ready") {
        const waiters = hostWaiters;
        hostWaiters = [];
        for (const resolve of waiters) resolve(port);
        return;
      }
      if (message.type === "call") {
        void serveCall(port, message.runId, message.callId, message.call);
        return;
      }
      if (message.type === "done") {
        const run = runs.get(message.runId);
        if (!run) return;
        runs.delete(message.runId);
        if (message.ok) run.resolve(message.result);
        else run.reject(deserializeError(message.error));
      }
    });
    port.onDisconnect.addListener(() => {
      if (host === port) host = null;
      for (const [runId, run] of runs) {
        runs.delete(runId);
        run.reject(new Error("Stagehand run host disconnected before the callback batch finished"));
      }
    });
  });

  async function connectedHost(signal: AbortSignal): Promise<RunHostPort> {
    if (host) return host;
    let settle: (() => void) | undefined;
    const ready = new Promise<RunHostPort>((resolve, reject) => {
      const waiter = (port: RunHostPort) => {
        settle?.();
        resolve(port);
      };
      const onAbort = () => {
        settle?.();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        settle?.();
        reject(new Error("Stagehand run host did not start"));
      }, RUN_HOST_CONNECT_TIMEOUT_MS);
      // Whichever way the wait ends, it leaves no timer, waiter or abort listener behind.
      settle = () => {
        clearTimeout(timer);
        hostWaiters = hostWaiters.filter((pending) => pending !== waiter);
        signal.removeEventListener("abort", onAbort);
      };
      hostWaiters.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    // The wait can end while the document is still opening, before anything awaits it.
    ready.catch(() => {});
    try {
      await dependencies.ensureDocument();
    } catch (error) {
      settle?.();
      throw error;
    }
    // The wait may have ended while the document was opening, by abort, timeout, or the host
    // announcing itself; whichever came first decides.
    return await ready;
  }

  return async (job) => {
    const port = await connectedHost(job.signal);
    // An abort listener added after the abort never fires, so a canceled job must not start.
    job.signal.throwIfAborted();
    const runId = crypto.randomUUID();
    return await new Promise<CallbackBatchResult>((resolve, reject) => {
      runs.set(runId, { bridge: job.bridge, resolve, reject });
      job.signal.addEventListener(
        "abort",
        () => {
          if (!runs.delete(runId)) return;
          send(port, { type: "cancel", runId });
          reject(job.signal.reason);
        },
        { once: true },
      );
      send(port, {
        type: "start",
        runId,
        source: job.source,
        input: job.input,
        options: job.options,
      });
    });
  };
}
