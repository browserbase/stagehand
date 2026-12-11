import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RUN_HOST_PORT_NAME,
  RUN_PAGE_PORT_MESSAGE,
  type HostToWorkerMessage,
  type RunHostToPageMessage,
  type RunPageMessage,
} from "../sandbox/runMessages.js";

// Loads the offscreen run host against small fakes of the DOM and chrome.runtime it uses.
// Node provides MessageChannel, so the run page side speaks over a real port.

type FakeFrame = ReturnType<typeof fakeFrame>;

function fakeFrame() {
  const loadListeners: Array<() => void> = [];
  return {
    src: "",
    sandbox: {
      tokens: [] as string[],
      add(token: string) {
        this.tokens.push(token);
      },
    },
    contentWindow: { postMessage: vi.fn() },
    remove: vi.fn(),
    addEventListener: (type: string, listener: () => void) => {
      if (type === "load") loadListeners.push(listener);
    },
    load: () => loadListeners.splice(0).forEach((listener) => listener()),
  };
}

function installFakes() {
  const frames: FakeFrame[] = [];
  const domListeners: Array<() => void> = [];
  const sentToWorker: HostToWorkerMessage[] = [];
  const workerListeners: Array<(message: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const connect = vi.fn((info: { name: string }) => {
    expect(info.name).toBe(RUN_HOST_PORT_NAME);
    return {
      postMessage: (message: HostToWorkerMessage) => sentToWorker.push(message),
      onMessage: { addListener: (l: (message: unknown) => void) => workerListeners.push(l) },
      onDisconnect: { addListener: (l: () => void) => disconnectListeners.push(l) },
    };
  });
  const document = {
    readyState: "loading" as DocumentReadyState,
    body: null as null | { append(frame: FakeFrame): void },
    createElement: (tag: string) => {
      expect(tag).toBe("iframe");
      return fakeFrame();
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === "DOMContentLoaded") domListeners.push(listener);
    },
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("chrome", {
    runtime: { connect, getURL: (path: string) => `chrome-extension://stagehand/${path}` },
  });
  return {
    frames,
    sentToWorker,
    connect,
    finishParsing() {
      document.body = { append: (frame) => frames.push(frame) };
      document.readyState = "interactive";
      domListeners.splice(0).forEach((listener) => listener());
    },
    fromWorker: (message: unknown) => workerListeners.forEach((listener) => listener(message)),
    disconnect: () => disconnectListeners.forEach((listener) => listener()),
  };
}

const start = {
  type: "start",
  runId: "run-1",
  source: "async () => 1",
  input: null,
  options: { timeout: 1_000 },
} as const;

/** The port the host hands a run page, once that page has loaded. */
function claimedPort(frame: FakeFrame): MessagePort {
  const [message, target, transfer] = frame.contentWindow.postMessage.mock.calls[0] ?? [];
  expect(message).toEqual({ type: RUN_PAGE_PORT_MESSAGE });
  expect(target).toBe("*");
  return (transfer as MessagePort[])[0]!;
}

const nextMessage = (port: MessagePort) =>
  new Promise<RunHostToPageMessage>((resolve) => {
    port.onmessage = (event) => resolve(event.data as RunHostToPageMessage);
  });

let fakes: ReturnType<typeof installFakes>;
const openPorts: MessagePort[] = [];

beforeEach(async () => {
  vi.resetModules();
  fakes = installFakes();
  await import("../sandbox/runHost.js");
});

afterEach(() => {
  for (const port of openPorts.splice(0)) port.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("offscreen run host", () => {
  it("connects only once the page has a body, then preloads a run page", () => {
    expect(fakes.connect).not.toHaveBeenCalled();
    fakes.finishParsing();
    expect(fakes.sentToWorker).toEqual([{ type: "ready" }]);
    expect(fakes.frames).toHaveLength(1);
    expect(fakes.frames[0]!.src).toBe("chrome-extension://stagehand/sandbox/run.html");
    expect(fakes.frames[0]!.sandbox.tokens).toEqual(["allow-scripts"]);
  });

  it("starts a run on the preloaded page and loads a fresh one for the next run", async () => {
    fakes.finishParsing();
    const preloaded = fakes.frames[0]!;
    preloaded.load();
    fakes.fromWorker(start);
    expect(fakes.frames).toHaveLength(2);
    await Promise.resolve();
    const port = claimedPort(preloaded);
    openPorts.push(port);
    const { runId: _runId, ...pageStart } = start;
    await expect(nextMessage(port)).resolves.toEqual(pageStart);
    expect(fakes.frames[1]!.contentWindow.postMessage).not.toHaveBeenCalled();
  });

  it("relays a run's calls and result with its runId, then removes its page", async () => {
    fakes.finishParsing();
    const page = fakes.frames[0]!;
    page.load();
    fakes.fromWorker(start);
    await Promise.resolve();
    const port = claimedPort(page);
    openPorts.push(port);
    await nextMessage(port);
    const call: RunPageMessage = {
      type: "call",
      callId: 1,
      call: { kind: "request", request: {} },
    };
    port.postMessage(call);
    port.postMessage({ type: "done", ok: true, result: { value: 1 } } satisfies RunPageMessage);
    await vi.waitFor(() => expect(page.remove).toHaveBeenCalled());
    expect(fakes.sentToWorker).toContainEqual({ ...call, runId: "run-1" });
    expect(fakes.sentToWorker).toContainEqual({
      type: "done",
      ok: true,
      result: { value: 1 },
      runId: "run-1",
    });
  });

  it("never hands a port to a page whose run was canceled while it loaded", async () => {
    fakes.finishParsing();
    const page = fakes.frames[0]!;
    fakes.fromWorker(start);
    fakes.fromWorker({ type: "cancel", runId: "run-1" });
    expect(page.remove).toHaveBeenCalled();
    page.load();
    await Promise.resolve();
    expect(page.contentWindow.postMessage).not.toHaveBeenCalled();
  });

  it("ends its runs and reconnects when the worker goes away", async () => {
    vi.useFakeTimers();
    fakes.finishParsing();
    const page = fakes.frames[0]!;
    fakes.fromWorker(start);
    fakes.disconnect();
    expect(page.remove).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(fakes.connect).toHaveBeenCalledTimes(2);
    expect(fakes.sentToWorker.filter((m) => m.type === "ready")).toHaveLength(2);
  });
});
