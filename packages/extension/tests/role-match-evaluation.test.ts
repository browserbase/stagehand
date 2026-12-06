import { afterEach, describe, expect, it, vi } from "vitest";
import { Progress } from "../understudy/progress.js";
import { evaluateWithRoleMatches } from "../understudy/roleMatchEvaluation.js";

const element = (backendNodeId: number) => ({
  type: "node",
  value: { nodeType: 1, backendNodeId },
});

const axNode = (backendDOMNodeId: number, name: string, role = "button") => ({
  nodeId: String(backendDOMNodeId),
  backendDOMNodeId,
  ignored: false,
  role: { type: "role", value: role },
  name: { type: "computedString", value: name },
});

function session(nodes: Record<string, unknown[]>, closedRoots: number[] = []) {
  const send = vi.fn(
    async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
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
      if (method === "DOM.resolveNode")
        return { object: { objectId: `root-${String(params.backendNodeId)}` } };
      if (method === "Runtime.evaluate")
        return { result: { type: "object", objectId: "document" } };
      if (method === "Accessibility.queryAXTree")
        return { nodes: nodes[String(params.role)] ?? [] };
      if (method === "Runtime.callFunctionOn" && params.executionContextId !== undefined)
        return {
          result: {
            type: "object",
            objectId: "elements",
            deepSerializedValue: { type: "array", value: [element(7), element(8), element(9)] },
          },
        };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: "done" } };
      return {};
    },
  );
  return { send, on: vi.fn(), off: vi.fn() };
}

describe("main-world evaluation with native role matches", () => {
  let progress: Progress;
  afterEach(() => progress.dispose());

  it("joins each query's matches to the captured elements by backend node id", async () => {
    progress = new Progress("role match", 0);
    const cdp = session(
      { button: [axNode(9, "Close dialog"), axNode(7, "Open"), axNode(42, "Close")] },
      [5],
    );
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
    const calls = cdp.send.mock.calls as Array<[string, Record<string, unknown>]>;
    const capture = calls.find(
      ([method, params]) => method === "Runtime.callFunctionOn" && params.executionContextId === 3,
    )!;
    expect(capture[1].arguments).toEqual([{ objectId: "root-5" }]);
    const evaluation = calls.findLast(([method]) => method === "Runtime.callFunctionOn")!;
    expect(evaluation[1].objectId).toBe("elements");
    // #9 matches "close", #7 matches /^op/i, and #42 is not a captured element.
    expect(evaluation[1].arguments).toEqual([{ value: [[2], [0]] }, { objectId: "root-5" }]);
    expect(String(evaluation[1].functionDeclaration)).toContain("(roots, matches) => matches");
    expect(calls.filter(([method]) => method === "Accessibility.queryAXTree")).toHaveLength(2);
    expect(calls.at(-1)?.[0]).toBe("Runtime.releaseObjectGroup");
  });

  it("releases its handles when the page function throws", async () => {
    progress = new Progress("role match", 0);
    const cdp = session({});
    cdp.send.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "DOM.getDocument") return { root: { backendNodeId: 1 } };
      if (method === "Runtime.callFunctionOn" && params.executionContextId !== undefined)
        return {
          result: {
            type: "object",
            objectId: "elements",
            deepSerializedValue: { type: "array", value: [] },
          },
        };
      if (method === "Runtime.callFunctionOn")
        return {
          result: {},
          exceptionDetails: { text: "boom", exception: { description: "Error: boom" } },
        };
      return {};
    });
    await expect(evaluateWithRoleMatches(cdp as never, 3, "() => 1", [], progress)).rejects.toThrow(
      "Error: boom",
    );
    expect(cdp.send.mock.calls.at(-1)?.[0]).toBe("Runtime.releaseObjectGroup");
  });
});
