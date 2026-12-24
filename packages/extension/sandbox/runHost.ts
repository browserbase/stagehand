// Offscreen run host: gives each callback batch its own sandboxed run page and relays messages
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

type ActiveRun = { frame: HTMLIFrameElement; channel: MessagePort | null };
type RunPage = { frame: HTMLIFrameElement; loaded: Promise<void> };

const runs = new Map<string, ActiveRun>();
let worker: chrome.runtime.Port | null = null;
let spare: RunPage | null = null;

function toWorker(message: HostToWorkerMessage): void {
  worker?.postMessage(message);
}

function loadRunPage(): RunPage {
  const frame = document.createElement("iframe");
  frame.sandbox.add("allow-scripts");
  frame.src = chrome.runtime.getURL(RUN_PAGE_PATH);
  const loaded = new Promise<void>((resolve) => {
    frame.addEventListener("load", () => resolve(), { once: true });
  });
  document.body.append(frame);
  return { frame, loaded };
}

// Loading a run page costs tens of milliseconds, mostly parsing run.js, so one page is kept
// loaded ahead of the next run. A run takes it and a new one starts loading. Pages never serve
// a second run, so every run still gets a realm of its own.
function takeRunPage(): RunPage {
  const page = spare ?? loadRunPage();
  spare = loadRunPage();
  return page;
}

function preloadRunPage(): void {
  spare ??= loadRunPage();
}

function endRun(runId: string): void {
  const run = runs.get(runId);
  if (!run) return;
  runs.delete(runId);
  if (run.channel) {
    run.channel.onmessage = null;
    run.channel.close();
  }
  run.frame.remove();
}

function startRun(message: Extract<WorkerToHostMessage, { type: "start" }>): void {
  const { runId, ...start } = message;
  const page = takeRunPage();
  const run: ActiveRun = { frame: page.frame, channel: null };
  runs.set(runId, run);
  void page.loaded.then(() => {
    // The run may have been canceled while its page was loading.
    if (runs.get(runId) !== run) return;
    const { port1, port2 } = new MessageChannel();
    run.channel = port1;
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
    // ours, was loaded from the extension, and has never served a run; the port is fresh.
    page.frame.contentWindow?.postMessage({ type: RUN_PAGE_PORT_MESSAGE }, "*", [port2]);
    port1.postMessage(start satisfies RunHostToPageMessage);
  });
}

function onWorkerMessage(message: WorkerToHostMessage): void {
  switch (message.type) {
    case "start":
      startRun(message);
      return;
    case "reply": {
      const { runId, ...reply } = message;
      runs.get(runId)?.channel?.postMessage(reply satisfies RunHostToPageMessage);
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
  preloadRunPage();
}

// This script runs from the page's <head>. Run pages are appended to <body>, so the host announces
// itself only once <body> exists; otherwise a run could arrive with nowhere to load.
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", connect, { once: true });
} else {
  connect();
}
