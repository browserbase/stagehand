import { afterEach, describe, expect, it, vi } from "vitest";
import { RoleMatchEvaluationError, TimeoutError } from "../errors.js";
import { Progress } from "../understudy/progress.js";
import {
  evaluateWithRoleMatches,
  MAX_RESOLVED_ROLE_MATCHES,
} from "../understudy/roleMatchEvaluation.js";

const axNode = (backendDOMNodeId: number, name: string) => ({
  nodeId: String(backendDOMNodeId),
  backendDOMNodeId,
  ignored: false,
  role: { type: "role", value: "button" },
  name: { type: "computedString", value: name },
});

type Params = Record<string, unknown>;

function session(nodes: unknown[], closedRoots: number[] = []) {
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  const emit = (event: string, value: unknown) =>
    handlers.get(event)?.forEach((handler) => handler(value));
  const respond = async (method: string, params: Params = {}): Promise<unknown> => {
    if (method === "DOM.getDocument")
      return {
        root: {
          backendNodeId: 1,
          children: closedRoots.map((id) => ({
            backendNodeId: 100 + id,
            shadowRoots: [{ backendNodeId: id, shadowRootType: "closed" }],
          })),
        },
      };
    if (method === "DOM.resolveNode") {
      if (params.backendNodeId === 42) throw new Error("No node with given id found");
      return { object: { objectId: `node-${String(params.backendNodeId)}` } };
    }
    if (method === "Runtime.evaluate") return { result: { type: "object", objectId: "document" } };
    if (method === "Accessibility.queryAXTree") return { nodes };
    if (method === "Runtime.callFunctionOn" && params.serializationOptions)
      return {
        result: {
          type: "object",
          objectId: "elements",
          deepSerializedValue: {
            type: "array",
            value: [7, 8, 9].map((backendNodeId) => ({
              type: "node",
              value: { nodeType: 1, backendNodeId },
            })),
          },
        },
      };
    if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: "done" } };
    return {};
  };
  const send = vi.fn(respond);
  return {
    send,
    respond,
    emit,
    listeners: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0),
    on: (event: string, handler: (value: unknown) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    },
    off: (event: string, handler: (value: unknown) => void) => handlers.get(event)?.delete(handler),
  };
}

const callsOf = (cdp: ReturnType<typeof session>) =>
  cdp.send.mock.calls as unknown as Array<[string, Params]>;

describe("main-world evaluation with native role matches", () => {
  let progress: Progress;
  afterEach(() => progress.dispose());

  it("resolves a few matches by backend node id without capturing the document", async () => {
    progress = new Progress("role match", 0);
    const cdp = session([axNode(9, "Close dialog"), axNode(7, "Open"), axNode(42, "Close")], [5]);
    await expect(
      evaluateWithRoleMatches(
        cdp as never,
        3,
        "(roots, matches) => matches",
        [
          { role: "button", name: "close" },
          { role: "button", name: { source: "^op", flags: "i" } },
        ],
        progress,
      ),
    ).resolves.toBe("done");
    const calls = callsOf(cdp);
    expect(calls.some(([, params]) => params.serializationOptions)).toBe(false);
    const evaluation = calls.findLast(([method]) => method === "Runtime.callFunctionOn")!;
    expect(evaluation[1].executionContextId).toBe(3);
    // #9 matches "close" and #7 /^op/i; #42 was removed before it was resolved.
    expect(evaluation[1].arguments).toEqual([
      { value: [[0], [1]] },
      { value: 1 },
      { objectId: "node-5" },
      { objectId: "node-9" },
      { objectId: "node-7" },
    ]);
    expect(String(evaluation[1].functionDeclaration)).toContain("(roots, matches) => matches");
    expect(calls.at(-1)?.[0]).toBe("Runtime.releaseObjectGroup");
  });

  it("joins many matches to one capture of the document's elements", async () => {
    progress = new Progress("role match", 0);
    const many = Array.from({ length: MAX_RESOLVED_ROLE_MATCHES + 1 }, (_, index) =>
      axNode(1000 + index, "Other"),
    );
    const cdp = session([...many, axNode(9, "Save")]);
    await evaluateWithRoleMatches(cdp as never, 3, "() => 1", [{ role: "button" }], progress);
    const calls = callsOf(cdp);
    expect(calls.filter(([method]) => method === "DOM.resolveNode")).toHaveLength(0);
    const evaluation = calls.findLast(([method]) => method === "Runtime.callFunctionOn")!;
    expect(evaluation[1].objectId).toBe("elements");
    expect(evaluation[1].arguments).toEqual([{ value: [[2]] }, { value: 0 }]);
  });

  it("reports a destroyed execution context with a typed error and cleans up", async () => {
    progress = new Progress("role match", 0);
    const cdp = session([axNode(9, "Save")]);
    cdp.send.mockImplementation(async (method: string, params?: Params) => {
      if (method === "Accessibility.queryAXTree")
        cdp.emit("Runtime.executionContextDestroyed", { executionContextId: 3 });
      return cdp.respond(method, params);
    });
    const result = evaluateWithRoleMatches(
      cdp as never,
      3,
      "() => 1",
      [{ role: "button" }],
      progress,
    );
    await expect(result).rejects.toBeInstanceOf(RoleMatchEvaluationError);
    await expect(result).rejects.toThrow(/execution context was destroyed/u);
    await expect(result).rejects.toMatchObject({ phase: "resolve" });
    expect(cdp.listeners()).toBe(0);
    expect(callsOf(cdp).at(-1)?.[0]).toBe("Runtime.releaseObjectGroup");
  });

  it("stops waiting for an accessibility query that the lost context never answers", async () => {
    progress = new Progress("role match", 0);
    const cdp = session([axNode(9, "Save")]);
    cdp.send.mockImplementation(async (method: string, params?: Params) => {
      if (method === "Accessibility.queryAXTree") {
        cdp.emit("Runtime.executionContextDestroyed", { executionContextId: 3 });
        return new Promise(() => {});
      }
      return cdp.respond(method, params);
    });
    const result = evaluateWithRoleMatches(
      cdp as never,
      3,
      "() => 1",
      [{ role: "button" }],
      progress,
    );
    await expect(result).rejects.toMatchObject({
      name: "RoleMatchEvaluationError",
      phase: "resolve",
    });
    expect(cdp.listeners()).toBe(0);
  });

  it("reports a deadline that passes before the context is lost as a timeout", async () => {
    progress = new Progress("role match", 20);
    const cdp = session([axNode(9, "Save")]);
    cdp.send.mockImplementation(async (method: string, params?: Params) => {
      if (method === "Accessibility.queryAXTree") return new Promise(() => {});
      // The context is lost while the timed-out query releases its handles.
      if (method === "Runtime.releaseObjectGroup")
        cdp.emit("Runtime.executionContextDestroyed", { executionContextId: 3 });
      return cdp.respond(method, params);
    });
    const result = evaluateWithRoleMatches(
      cdp as never,
      3,
      "() => 1",
      [{ role: "button" }],
      progress,
    );
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    expect(cdp.listeners()).toBe(0);
  });

  it("marks a context destroyed while the page function runs as an invoke failure", async () => {
    progress = new Progress("role match", 0);
    const cdp = session([axNode(9, "Save")]);
    cdp.send.mockImplementation(async (method: string, params?: Params) => {
      if (method === "Runtime.callFunctionOn") {
        cdp.emit("Runtime.executionContextDestroyed", { executionContextId: 3 });
        throw new Error("Execution context was destroyed.");
      }
      return cdp.respond(method, params);
    });
    const result = evaluateWithRoleMatches(
      cdp as never,
      3,
      "() => 1",
      [{ role: "button" }],
      progress,
    );
    await expect(result).rejects.toMatchObject({
      name: "RoleMatchEvaluationError",
      phase: "invoke",
    });
    expect(callsOf(cdp).at(-1)?.[0]).toBe("Runtime.releaseObjectGroup");
  });

  it("keeps the result of a page function when the context goes away right after", async () => {
    progress = new Progress("role match", 0);
    const cdp = session([axNode(9, "Save")]);
    cdp.send.mockImplementation(async (method: string, params?: Params) => {
      const response = await cdp.respond(method, params);
      if (method === "Runtime.callFunctionOn")
        cdp.emit("Runtime.executionContextDestroyed", { executionContextId: 3 });
      return response;
    });
    await expect(
      evaluateWithRoleMatches(cdp as never, 3, "() => 1", [{ role: "button" }], progress),
    ).resolves.toBe("done");
  });

  it("reports an exception in the page function with a typed error", async () => {
    progress = new Progress("role match", 0);
    const cdp = session([]);
    cdp.send.mockImplementation(async (method: string, params?: Params) =>
      method === "Runtime.callFunctionOn"
        ? { result: {}, exceptionDetails: { text: "x", exception: { description: "Error: boom" } } }
        : cdp.respond(method, params),
    );
    const result = evaluateWithRoleMatches(cdp as never, 3, "() => 1", [], progress);
    await expect(result).rejects.toBeInstanceOf(RoleMatchEvaluationError);
    await expect(result).rejects.toThrow("Role matching failed: Error: boom");
    await expect(result).rejects.toMatchObject({ phase: "invoke" });
    expect(callsOf(cdp).at(-1)?.[0]).toBe("Runtime.releaseObjectGroup");
  });
});
