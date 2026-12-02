// Offscreen run host: creates one sandboxed run page per callback batch and relays messages
// between it and the service worker. A run page reaches the worker only through the channel
// created for it, and the host tags everything from that channel with the run's id.
import {
  RUN_HOST_PORT_NAME,
  RUN_PAGE_PATH,
  RUN_PAGE_PORT_MESSAGE,
  type HostToWorkerMessage,
  type RunHostToPageMessage,
  type RunPageMessage,
  type WorkerToHostMessage,
} from "./runMessages.js";

type ActiveRun = { frame: HTMLIFrameElement; channel: MessagePort };

const runs = new Map<string, ActiveRun>();
let worker: chrome.runtime.Port | null = null;

function toWorker(message: HostToWorkerMessage): void {
  worker?.postMessage(message);
}

function endRun(runId: string): void {
  const run = runs.get(runId);
  if (!run) return;
  runs.delete(runId);
  run.channel.onmessage = null;
  run.channel.close();
  run.frame.remove();
}

function startRun(message: Extract<WorkerToHostMessage, { type: "start" }>): void {
  const { runId, ...start } = message;
  const frame = document.createElement("iframe");
  frame.sandbox.add("allow-scripts");
  frame.src = chrome.runtime.getURL(RUN_PAGE_PATH);
  frame.addEventListener(
    "load",
    () => {
      if (!runs.has(runId)) return;
      const { port1, port2 } = new MessageChannel();
      runs.set(runId, { frame, channel: port1 });
      port1.onmessage = (event: MessageEvent<RunPageMessage>) => {
        const fromPage = event.data;
        if (fromPage.type === "call") {
          toWorker({ type: "call", runId, callId: fromPage.callId, call: fromPage.call });
          return;
        }
        if (fromPage.type === "done") {
          toWorker({ ...fromPage, runId });
          endRun(runId);
        }
      };
      // The run page's origin is opaque, so "*" is the only target that reaches it. The frame is
      // ours and was just loaded from the extension, and the port is fresh for this run.
      frame.contentWindow?.postMessage({ type: RUN_PAGE_PORT_MESSAGE }, "*", [port2]);
      port1.postMessage(start satisfies RunHostToPageMessage);
    },
    { once: true },
  );
  runs.set(runId, { frame, channel: new MessageChannel().port1 });
  document.body.append(frame);
}

function onWorkerMessage(message: WorkerToHostMessage): void {
  switch (message.type) {
    case "start":
      startRun(message);
      return;
    case "reply": {
      const { runId, ...reply } = message;
      runs.get(runId)?.channel.postMessage(reply satisfies RunHostToPageMessage);
      return;
    }
    case "cancel":
      endRun(message.runId);
      return;
  }
}

function connect(): void {
  const port = chrome.runtime.connect({ name: RUN_HOST_PORT_NAME });
  worker = port;
  port.onMessage.addListener((message) => onWorkerMessage(message as WorkerToHostMessage));
  port.onDisconnect.addListener(() => {
    worker = null;
    // Runs belong to the worker that started them; a new worker starts fresh.
    for (const runId of runs.keys()) endRun(runId);
    setTimeout(connect, 250);
  });
  toWorker({ type: "ready" });
}

connect();
