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
      const value =
        call.kind === "request"
          ? await run.bridge.request(call.request)
          : await run.bridge.evaluateWithShadowRoots(call.pageId, call.functionSource);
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
    const ready = new Promise<RunHostPort>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Stagehand run host did not start")),
        RUN_HOST_CONNECT_TIMEOUT_MS,
      );
      hostWaiters.push((port) => {
        clearTimeout(timer);
        resolve(port);
      });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await dependencies.ensureDocument();
    return host ?? (await ready);
  }

  return async (job) => {
    const port = await connectedHost(job.signal);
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
