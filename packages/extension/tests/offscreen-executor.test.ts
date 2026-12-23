import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallbackBatchBridge, CallbackBatchJob } from "../callbackBatch.js";
import { createOffscreenCallbackExecutor, type RunHostPort } from "../sandbox/offscreenExecutor.js";
import {
  RUN_HOST_PORT_NAME,
  type HostToWorkerMessage,
  type WorkerToHostMessage,
} from "../sandbox/runMessages.js";

// Drives the service-worker side of the offscreen run host against a fake host port, so the
// wire protocol (start, call/reply, done, cancel, disconnect) is covered without a browser.

function fakeHostPort() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const sent: WorkerToHostMessage[] = [];
  const port: RunHostPort = {
    name: RUN_HOST_PORT_NAME,
    postMessage: (message) => sent.push(message as WorkerToHostMessage),
    onMessage: { addListener: (listener) => messageListeners.push(listener) },
    onDisconnect: { addListener: (listener) => disconnectListeners.push(listener) },
  };
  return {
    port,
    sent,
    emit: (message: HostToWorkerMessage) => messageListeners.forEach((l) => l(message)),
    disconnect: () => disconnectListeners.forEach((l) => l()),
  };
}

function setup({ hostStarts = true } = {}) {
  const connectListeners: Array<(port: RunHostPort) => void> = [];
  const host = fakeHostPort();
  const connectHost = () => {
    connectListeners.forEach((listener) => listener(host.port));
    host.emit({ type: "ready" });
  };
  const ensureDocument = vi.fn(async () => {
    if (hostStarts) connectHost();
  });
  const executor = createOffscreenCallbackExecutor({
    ensureDocument,
    onConnect: { addListener: (listener) => connectListeners.push(listener) },
  });
  return { executor, host, connectHost, ensureDocument };
}

function job(overrides: Partial<CallbackBatchJob> = {}) {
  const bridge = {
    request: vi.fn<CallbackBatchBridge["request"]>(async () => ({ ok: true })),
    evaluateWithShadowRoots: vi.fn<CallbackBatchBridge["evaluateWithShadowRoots"]>(async () => 2),
    evaluateWithRoleMatches: vi.fn<CallbackBatchBridge["evaluateWithRoleMatches"]>(async () => 4),
  };
  return {
    bridge,
    job: {
      source: "async () => 1",
      input: { a: 1 },
      options: { timeout: 1_000 },
      signal: new AbortController().signal,
      bridge,
      ...overrides,
    } satisfies CallbackBatchJob,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function startMessage(sent: WorkerToHostMessage[], index = 0) {
  const starts = sent.filter((message) => message.type === "start");
  const start = starts[index];
  if (!start) throw new Error(`no start message at ${index}`);
  return start;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("offscreen callback executor", () => {
  it("starts a run with its source and resolves with the run's result", async () => {
    const { executor, host } = setup();
    const { job: batch } = job();
    const result = executor(batch);
    await flush();
    const start = startMessage(host.sent);
    expect(start).toMatchObject({
      type: "start",
      source: "async () => 1",
      input: { a: 1 },
      options: { timeout: 1_000 },
    });
    host.emit({ type: "done", runId: start.runId, ok: true, result: { value: 42 } });
    await expect(result).resolves.toEqual({ value: 42 });
  });

  it("serves a run's calls through that run's bridge and replies with its runId", async () => {
    const { executor, host } = setup();
    const first = job({ source: "async () => 'first'" });
    const second = job({ source: "async () => 'second'" });
    void executor(first.job);
    void executor(second.job);
    await flush();
    const secondRunId = host.sent.find(
      (message) => message.type === "start" && message.source === "async () => 'second'",
    )!.runId;
    const request = { jsonrpc: "2.0", id: 1, method: "page.title", params: {} };
    host.emit({ type: "call", runId: secondRunId, callId: 7, call: { kind: "request", request } });
    host.emit({
      type: "call",
      runId: secondRunId,
      callId: 8,
      call: { kind: "evaluateWithShadowRoots", pageId: "page-1", functionSource: "r => r" },
    });
    host.emit({
      type: "call",
      runId: secondRunId,
      callId: 9,
      call: {
        kind: "evaluateWithRoleMatches",
        pageId: "page-1",
        queries: [{ role: "button" }],
        functionSource: "(r, m) => m",
      },
    });
    await flush();
    expect(first.bridge.request).not.toHaveBeenCalled();
    expect(second.bridge.request).toHaveBeenCalledWith(request);
    expect(second.bridge.evaluateWithShadowRoots).toHaveBeenCalledWith("page-1", "r => r");
    expect(second.bridge.evaluateWithRoleMatches).toHaveBeenCalledWith(
      "page-1",
      [{ role: "button" }],
      "(r, m) => m",
    );
    expect(first.bridge.evaluateWithRoleMatches).not.toHaveBeenCalled();
    expect(host.sent).toContainEqual({
      type: "reply",
      runId: secondRunId,
      callId: 9,
      ok: true,
      value: 4,
    });
    expect(host.sent).toContainEqual({
      type: "reply",
      runId: secondRunId,
      callId: 7,
      ok: true,
      value: { ok: true },
    });
    expect(host.sent).toContainEqual({
      type: "reply",
      runId: secondRunId,
      callId: 8,
      ok: true,
      value: 2,
    });
  });

  it("replies with a serialized error when the bridge rejects a call", async () => {
    const { executor, host } = setup();
    const { job: batch, bridge } = job();
    bridge.request.mockRejectedValueOnce(new TypeError("page.on is not available"));
    void executor(batch);
    await flush();
    const { runId } = startMessage(host.sent);
    host.emit({ type: "call", runId, callId: 1, call: { kind: "request", request: {} } });
    await flush();
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        type: "reply",
        runId,
        callId: 1,
        ok: false,
        error: expect.objectContaining({ name: "TypeError", message: "page.on is not available" }),
      }),
    );
  });

  it("rejects calls for a run that is not active", async () => {
    const { executor, host } = setup();
    void executor(job().job);
    await flush();
    host.emit({
      type: "call",
      runId: "unknown-run",
      callId: 1,
      call: { kind: "request", request: {} },
    });
    await flush();
    expect(host.sent).toContainEqual(
      expect.objectContaining({ type: "reply", runId: "unknown-run", ok: false }),
    );
  });

  it("rejects with the run's error when the run fails", async () => {
    const { executor, host } = setup();
    const result = executor(job().job);
    await flush();
    const { runId } = startMessage(host.sent);
    host.emit({ type: "done", runId, ok: false, error: { name: "RangeError", message: "boom" } });
    await expect(result).rejects.toMatchObject({ name: "RangeError", message: "boom" });
  });

  it("cancels the run on the host when the job is aborted", async () => {
    const { executor, host } = setup();
    const controller = new AbortController();
    const result = executor(job({ signal: controller.signal }).job);
    await flush();
    const { runId } = startMessage(host.sent);
    controller.abort(new Error("timed out"));
    await expect(result).rejects.toThrow("timed out");
    expect(host.sent).toContainEqual({ type: "cancel", runId });
  });

  it("rejects in-flight runs when the host disconnects", async () => {
    const { executor, host } = setup();
    const result = executor(job().job);
    await flush();
    host.disconnect();
    await expect(result).rejects.toThrow("run host disconnected");
  });

  it("rejects when the host never starts, leaving no timer behind", async () => {
    vi.useFakeTimers();
    const { executor } = setup({ hostStarts: false });
    const result = executor(job().job);
    const assertion = expect(result).rejects.toThrow("run host did not start");
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its connect timer when aborted before the host starts", async () => {
    vi.useFakeTimers();
    const { executor, host, connectHost } = setup({ hostStarts: false });
    const controller = new AbortController();
    const result = executor(job({ signal: controller.signal }).job);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("canceled"));
    await expect(result).rejects.toThrow("canceled");
    expect(vi.getTimerCount()).toBe(0);
    connectHost();
    expect(host.sent).toEqual([]);
  });

  it("does not start a run aborted while the offscreen document was opening", async () => {
    const { executor, host, connectHost, ensureDocument } = setup({ hostStarts: false });
    const controller = new AbortController();
    ensureDocument.mockImplementationOnce(async () => {
      controller.abort(new Error("canceled"));
      connectHost();
    });
    await expect(executor(job({ signal: controller.signal }).job)).rejects.toThrow("canceled");
    expect(host.sent).toEqual([]);
  });

  it("does not start an already-aborted run on a connected host", async () => {
    const { executor, host } = setup();
    void executor(job().job).catch(() => {});
    await flush();
    host.sent.length = 0;
    const controller = new AbortController();
    controller.abort(new Error("canceled"));
    await expect(executor(job({ signal: controller.signal }).job)).rejects.toThrow("canceled");
    expect(host.sent).toEqual([]);
  });

  it("does not start a run whose connect timed out before the host arrived", async () => {
    vi.useFakeTimers();
    const { executor, host, connectHost, ensureDocument } = setup({ hostStarts: false });
    let openDocument!: () => void;
    ensureDocument.mockImplementationOnce(
      () => new Promise<void>((resolve) => (openDocument = resolve)),
    );
    const result = executor(job().job);
    const assertion = expect(result).rejects.toThrow("run host did not start");
    await vi.advanceTimersByTimeAsync(10_000);
    connectHost();
    openDocument();
    await assertion;
    expect(host.sent).toEqual([]);
  });

  it("rejects when the offscreen document cannot be created", async () => {
    vi.useFakeTimers();
    const { executor, ensureDocument } = setup({ hostStarts: false });
    ensureDocument.mockRejectedValueOnce(new Error("offscreen unavailable"));
    await expect(executor(job().job)).rejects.toThrow("offscreen unavailable");
    expect(vi.getTimerCount()).toBe(0);
  });
});
