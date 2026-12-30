import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CDPSessionLike } from "../cdp.js";
import { executionContexts } from "../executionContextRegistry.js";
import { Progress } from "../progress.js";
import { readFrameScopeMembership } from "./scopeMembership.js";

describe("APC scope identity export", () => {
  let progress: Progress;
  let session: CDPSessionLike;
  let send: ReturnType<typeof vi.fn<(method: string, params?: any) => Promise<any>>>;
  let listeners: Map<string, Set<(value: any) => void>>;
  const response = () => ({
    result: {
      deepSerializedValue: {
        type: "array",
        value: [
          { type: "array", value: [{ type: "node", value: { nodeType: 1, backendNodeId: 8 } }] },
          { type: "array", value: [{ type: "array", value: [{ type: "number", value: 0 }] }] },
        ],
      },
    },
  });
  const emit = (event: string, value: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(value);
  };
  beforeEach(() => {
    progress = new Progress("APC membership", 0);
    listeners = new Map();
    send = vi.fn(async (method: string): Promise<any> => {
      if (method === "DOM.resolveNode") return { object: { objectId: "scope" } };
      if (method === "Runtime.callFunctionOn") return response();
      if (method === "Runtime.releaseObjectGroup") return {};
      throw new Error(`Unexpected command: ${method}`);
    });
    session = {
      id: "session",
      send: send as CDPSessionLike["send"],
      close: vi.fn(),
      on: (event, listener) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
      },
      off: (event, listener) => {
        listeners.get(event)?.delete(listener);
      },
    };
    vi.spyOn(executionContexts, "waitForLocatorWorld").mockResolvedValue({
      contextId: 7,
      kind: "extension",
      capabilities: { closedShadowRoots: true },
    });
  });
  afterEach(() => {
    progress.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const read = (roots: (number | undefined)[] = [undefined]) =>
    readFrameScopeMembership(session, "frame", roots, progress, () => progress.throwIfStopped());

  it("resolves only scope roots & releases their object group", async () => {
    expect(await read([42])).toEqual({ liveNodeIds: new Set([8]), nodeIdsByScope: [new Set([8])] });
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "DOM.resolveNode",
      "Runtime.callFunctionOn",
      "Runtime.releaseObjectGroup",
    ]);
    expect(send.mock.calls[0]![1]).toMatchObject({ backendNodeId: 42, executionContextId: 7 });
    expect(send.mock.calls[1]![1]).toMatchObject({
      arguments: [{ objectId: "scope" }],
      executionContextId: 7,
      serializationOptions: {
        serialization: "deep",
        maxDepth: 4,
        additionalParameters: { maxNodeDepth: 0 },
      },
    });
    expect(send.mock.calls[2]![1]).toEqual({ objectGroup: send.mock.calls[0]![1].objectGroup });
    expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
  });

  it("checks connected element roots in the correct document & never includes the root itself", async () => {
    await read([42]);
    const declaration = send.mock.calls.find(([method]) => method === "Runtime.callFunctionOn")![1]
      .functionDeclaration;
    const document = {};
    class Element {
      isConnected = true;
      ownerDocument: object = document;
    }
    const root = new Element();
    const descendant = new Element();
    const query = vi.fn((_query, scopes) =>
      scopes[0] === document ? [root, descendant] : [descendant],
    );
    const run = runInNewContext(`(${declaration})`, {
      document,
      Element,
      __stagehandLocatorScripts: { queryAll: query },
    });
    expect(run(root, null)).toEqual([[root, descendant], [[1], [0, 1]], null]);
    Object.assign(document, { scrollingElement: root });
    expect(run(root, null)[2]).toBe(0);
    expect(
      query.mock.calls.every(([selector]) => selector.kind === "css" && selector.value === "*"),
    ).toBe(true);
    root.isConnected = false;
    expect(() => run(root)).toThrow("no longer attached");
    root.isConnected = true;
    root.ownerDocument = {};
    expect(() => run(root)).toThrow("no longer attached");
  });

  it("reports the element that scrolls the document", async () => {
    const reply = response();
    reply.result.deepSerializedValue.value.push({ type: "number", value: 0 } as never);
    send.mockImplementation(async (method) =>
      method === "Runtime.callFunctionOn" ? reply : { object: { objectId: "scope" } },
    );
    expect(await read()).toEqual({
      liveNodeIds: new Set([8]),
      nodeIdsByScope: [new Set([8])],
      scrollingElementId: 8,
    });
  });

  it.each(["DOM.resolveNode", "Runtime.callFunctionOn"])(
    "releases scopes after %s fails",
    async (command) => {
      const failure = new Error("CDP failed");
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (method, params) => {
        if (method === command) throw failure;
        return original(method, params);
      });
      await expect(read([42])).rejects.toBe(failure);
      expect(send.mock.calls.some(([method]) => method === command)).toBe(true);
      expect(send.mock.calls.at(-1)![0]).toBe("Runtime.releaseObjectGroup");
    },
  );

  it("rejects missing identities instead of returning partial membership", async () => {
    send.mockImplementation(async (method) =>
      method === "Runtime.callFunctionOn" ? { result: {} } : {},
    );
    await expect(read()).rejects.toThrow("Invalid APC scope identities");
    expect(send.mock.calls.at(-1)![0]).toBe("Runtime.releaseObjectGroup");
  });

  it.each(["CDP", "decode"])(
    "preserves a %s failure when cleanup destroys the context",
    async (failureKind) => {
      const failure = new Error("CDP failed");
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (method, params) => {
        if (method === "Runtime.callFunctionOn") {
          if (failureKind === "CDP") throw failure;
          return { result: {} };
        }
        if (method === "Runtime.releaseObjectGroup")
          emit("Runtime.executionContextDestroyed", { executionContextId: 7 });
        return original(method, params);
      });
      const result = read();
      if (failureKind === "CDP") await expect(result).rejects.toBe(failure);
      else await expect(result).rejects.toThrow("Invalid APC scope identities");
      expect(send.mock.calls.at(-1)![0]).toBe("Runtime.releaseObjectGroup");
      expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
    },
  );

  it("rejects context destruction during cleanup", async () => {
    const original = send.getMockImplementation()!;
    send.mockImplementation(async (method, params) => {
      if (method === "Runtime.releaseObjectGroup")
        emit("Runtime.executionContextDestroyed", { executionContextId: 7 });
      return original(method, params);
    });
    await expect(read()).rejects.toThrow("execution context was destroyed");
    expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
  });

  it("preserves cancellation & cleans up a late response", async () => {
    const controller = new AbortController();
    vi.spyOn(progress, "signal", "get").mockReturnValue(controller.signal);
    let resolve!: (value: unknown) => void;
    const pending = new Promise((done) => {
      resolve = done;
    });
    send.mockImplementation(async (method) => (method === "Runtime.callFunctionOn" ? pending : {}));
    const result = read();
    const cancelled = new Error("cancelled");
    const stopped = expect(result).rejects.toBe(cancelled);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith("Runtime.callFunctionOn", expect.anything()),
    );
    controller.abort(cancelled);
    await stopped;
    const before = send.mock.calls.filter(
      ([method]) => method === "Runtime.releaseObjectGroup",
    ).length;
    expect(before).toBeGreaterThan(0);
    resolve(response());
    await vi.waitFor(() =>
      expect(
        send.mock.calls.filter(([method]) => method === "Runtime.releaseObjectGroup"),
      ).toHaveLength(before + 1),
    );
  });
});
