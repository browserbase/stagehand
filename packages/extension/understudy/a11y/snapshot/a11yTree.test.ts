import type { Protocol } from "devtools-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CDPSessionLike } from "../../cdp.js";
import { Progress } from "../../progress.js";
import { executionContexts } from "../../executionContextRegistry.js";
import { formatTreeLine } from "./treeFormatUtils.js";
import { a11yForFrame } from "./a11yTree.js";
import { resolveObjectIdForCss, resolveObjectIdForXPath } from "./focusSelectors.js";

vi.mock("./focusSelectors.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./focusSelectors.js")>()),
  resolveObjectIdForCss: vi.fn(),
  resolveObjectIdForXPath: vi.fn(),
}));

it("keeps multiline accessible names on their own node line", () => {
  const tree = formatTreeLine({
    nodeId: "0-1",
    role: "group",
    name: "Inbox\r\n[0-2] button: Fake\u2028label",
    children: [{ nodeId: "0-2", role: "button", name: "Archive" }],
  });
  expect(tree).toBe("[0-1] group: Inbox [0-2] button: Fake label\n  [0-2] button: Archive");
});

describe("a11yForFrame focused locators", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("recovers descendants flattened outside an ignored chain scope", async () => {
    const full = repeatedSubtreeNodes();
    const target = full.find((node) => node.nodeId === "second")!;
    const detail = full.find((node) => node.nodeId === "second-detail")!;
    detail.parentId = "root";
    detail.childIds = ["nested"];
    full[0].childIds = ["first", "second-detail"];
    full.push(
      axNode({
        nodeId: "nested",
        backendDOMNodeId: 22,
        role: "button",
        name: "Nested action",
        parentId: "second-detail",
      }),
    );
    const session = {
      send: vi.fn(async (method: string) => {
        if (method === "Accessibility.getFullAXTree")
          return { nodes: full.filter((node) => node !== target) };
        if (method === "Accessibility.getPartialAXTree")
          return {
            nodes: [
              { ...target, ignored: true, role: { type: "role", value: "none" }, name: undefined },
              { ...detail, parentId: "second", childIds: undefined },
            ],
          };
        return {};
      }),
    } as unknown as CDPSessionLike;
    const result = await a11yForFrame(session, "root-frame", {
      focusBackendNodeId: 20,
      tagNameMap: {},
      scrollableMap: {},
      encode: String,
    });
    expect(result.scopeApplied).toBe(true);
    expect(result.outline).toContain("Second detail");
    expect(result.outline).toContain("Nested action");
    expect(result.outline).not.toContain("First match");
    expect(result.outline).not.toContain("First detail");
    expect(detail.parentId).toBe("root");
  });

  it.each(["Accessibility.getFullAXTree", "DOM.describeNode"])(
    "does not fall back after %s exceeds the deadline",
    async (command) => {
      vi.useFakeTimers();
      const progress = new Progress("act()", 10);
      vi.mocked(resolveObjectIdForCss).mockResolvedValue("object-second");
      const session = fakeSession(20, (method) => {
        if (method === command) {
          vi.spyOn(performance, "now").mockReturnValue(10);
          throw new Error("Frame with the given id is not found");
        }
      });
      const send = vi.spyOn(session, "send");
      try {
        await expect(
          a11yForFrame(
            session,
            "frame",
            {
              focusLocator: { selector: ".card" },
              tagNameMap: {},
              scrollableMap: {},
              encode: String,
            },
            progress,
          ),
        ).rejects.toThrow(/act\(\) timed out/);
        expect(send.mock.calls.filter(([method]) => method === command)).toHaveLength(1);
        if (command === "DOM.describeNode") {
          expect(send).toHaveBeenCalledWith("Runtime.releaseObject", {
            objectId: "object-second",
          });
        }
      } finally {
        progress.dispose();
      }
    },
  );

  it.each([".card", "xpath=//article"])(
    "bounds a stalled %s focus lookup by the caller's deadline",
    async (selector) => {
      vi.useFakeTimers();
      const progress = new Progress("snapshot", 10);
      const actual =
        await vi.importActual<typeof import("./focusSelectors.js")>("./focusSelectors.js");
      vi.mocked(resolveObjectIdForCss).mockImplementation(actual.resolveObjectIdForCss);
      vi.mocked(resolveObjectIdForXPath).mockImplementation(actual.resolveObjectIdForXPath);
      const session = fakeSession(20, async (method) => {
        if (method === "Runtime.evaluate") await new Promise((resolve) => setTimeout(resolve, 25));
      });
      executionContexts.registerExtensionWorld(session, "frame", 1);
      const send = vi.spyOn(session, "send");
      let failure: unknown;
      const settled = a11yForFrame(
        session,
        "frame",
        {
          focusLocator: { selector },
          tagNameMap: {},
          scrollableMap: {},
          encode: String,
        },
        progress,
      ).catch((error: unknown) => {
        failure = error;
      });
      try {
        await vi.advanceTimersByTimeAsync(10);
        const failureAtDeadline = failure;
        await vi.advanceTimersByTimeAsync(15);
        await settled;
        expect(failureAtDeadline).toBe(progress.signal.reason);
        expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "object-second" });
        expect(send).not.toHaveBeenCalledWith("DOM.describeNode", expect.anything());
      } finally {
        progress.dispose();
      }
    },
  );

  it.each([
    {
      name: "CSS",
      selector: ".card",
      resolver: resolveObjectIdForCss,
    },
    {
      name: "XPath",
      selector: "xpath=//article",
      resolver: resolveObjectIdForXPath,
    },
  ])(
    "keeps the indexed $name focus subtree and excludes earlier matches",
    async ({ selector, resolver }) => {
      vi.mocked(resolver).mockResolvedValue("object-second");
      const session = fakeSession(20);
      const send = vi.spyOn(session, "send");

      const result = await a11yForFrame(session, "root-frame", {
        focusLocator: { selector, nth: 1 },
        tagNameMap: {},
        scrollableMap: {},
        encode: (backendNodeId) => `0-${backendNodeId}`,
      });

      expect(result.scopeApplied).toBe(true);
      expect(result.outline).toContain("Second match");
      expect(result.outline).toContain("Second detail");
      expect(result.outline).not.toContain("First match");
      expect(result.outline).not.toContain("First detail");
      expect(resolver).toHaveBeenCalledWith(session, selector, "root-frame", 1, undefined);
      expect(send).toHaveBeenCalledWith("Runtime.releaseObject", {
        objectId: "object-second",
      });
    },
  );
});

function fakeSession(
  focusedBackendNodeId: number,
  beforeSend?: (method: string) => void | Promise<void>,
): CDPSessionLike {
  return {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      await beforeSend?.(method);
      if (
        method === "Accessibility.enable" ||
        method === "Runtime.enable" ||
        method === "DOM.enable" ||
        method === "Runtime.releaseObject"
      ) {
        return {};
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: repeatedSubtreeNodes() };
      }
      if (method === "Runtime.evaluate") {
        return { result: { type: "object", objectId: "object-second" } };
      }
      if (method === "DOM.describeNode" && params?.objectId === "object-second") {
        return { node: { backendNodeId: focusedBackendNodeId } };
      }
      throw new Error(`Unexpected method: ${method}`);
    }),
  } as unknown as CDPSessionLike;
}

function repeatedSubtreeNodes(): Protocol.Accessibility.AXNode[] {
  return [
    axNode({
      nodeId: "root",
      backendDOMNodeId: 1,
      role: "RootWebArea",
      name: "Example",
      childIds: ["first", "second"],
    }),
    axNode({
      nodeId: "first",
      backendDOMNodeId: 10,
      role: "group",
      name: "First match",
      parentId: "root",
      childIds: ["first-detail"],
    }),
    axNode({
      nodeId: "first-detail",
      backendDOMNodeId: 11,
      role: "StaticText",
      name: "First detail",
      parentId: "first",
    }),
    axNode({
      nodeId: "second",
      backendDOMNodeId: 20,
      role: "group",
      name: "Second match",
      parentId: "root",
      childIds: ["second-detail"],
    }),
    axNode({
      nodeId: "second-detail",
      backendDOMNodeId: 21,
      role: "StaticText",
      name: "Second detail",
      parentId: "second",
    }),
  ];
}

function axNode({
  nodeId,
  backendDOMNodeId,
  role,
  name,
  parentId,
  childIds,
}: {
  nodeId: string;
  backendDOMNodeId: number;
  role: string;
  name: string;
  parentId?: string;
  childIds?: string[];
}): Protocol.Accessibility.AXNode {
  return {
    nodeId,
    backendDOMNodeId,
    role: { type: "role", value: role },
    name: { type: "computedString", value: name },
    ...(parentId ? { parentId } : {}),
    ...(childIds ? { childIds } : {}),
  } as Protocol.Accessibility.AXNode;
}
