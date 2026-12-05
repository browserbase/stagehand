import type { Protocol } from "devtools-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CDPSessionLike } from "../cdp.js";
import { executionContexts } from "../executionContextRegistry.js";
import type { Page } from "../page.js";
import { Progress } from "../progress.js";
import type { AnnotatedPageContent } from "./decode.js";
import { queryAnnotatedPageContentCandidates, type ApcLocatorOperation } from "./query.js";
import type { ApcScope } from "./scopes.js";
import type { ApcAttributes, ApcContentNode } from "./types.js";

function control(
  id: number,
  type: NonNullable<
    ApcAttributes["formControlData"]
  >["formControlType"] = "FORM_CONTROL_TYPE_BUTTON_BUTTON",
): ApcContentNode {
  return {
    contentAttributes: {
      commonAncestorDomNodeId: id,
      label: `Control ${id}`,
      interactionInfo: {},
      formControlData: { formControlType: type },
    },
  };
}

function serialized(ids: number[], groups: number[][]): Protocol.Runtime.DeepSerializedValue {
  const array = (
    value: Protocol.Runtime.DeepSerializedValue[],
  ): Protocol.Runtime.DeepSerializedValue => ({ type: "array", value });
  return array([
    array(ids.map((backendNodeId) => ({ type: "node", value: { backendNodeId, nodeType: 1 } }))),
    array(
      groups.map((group) => array(group.map((id) => ({ type: "number", value: ids.indexOf(id) })))),
    ),
  ]);
}

describe("scoped APC candidates", () => {
  let progress: Progress;
  let page: Page;
  let content: AnnotatedPageContent;
  let main: CDPSessionLike;
  let child: CDPSessionLike;
  let nested: CDPSessionLike;
  let send: ReturnType<typeof vi.fn>;
  let capture: ReturnType<typeof vi.fn<() => Promise<AnnotatedPageContent>>>;
  let live: Map<string, number[]>;
  let descendants: Map<number, number[]>;

  beforeEach(() => {
    progress = new Progress("APC query", 0);
    content = { rootNode: { childrenNodes: [control(1), control(2), control(3)] } };
    live = new Map([
      ["main", [1, 2, 3]],
      ["child", [1]],
      ["nested", [1]],
    ]);
    descendants = new Map([
      [10, [2, 3]],
      [20, [1, 2]],
      [1, []],
    ]);
    send = vi.fn(async (method: string, params: Record<string, any>) => {
      if (method === "DOM.getFrameOwner")
        return { backendNodeId: params.frameId === "child" ? 50 : 60 };
      if (method === "DOM.resolveNode")
        return { object: { objectId: `root-${params.backendNodeId}` } };
      if (method === "Runtime.callFunctionOn") {
        const ids = live.get(["main", "child", "nested"][params.executionContextId - 1]!)!;
        const groups = params.arguments.map((arg: { value?: null; objectId?: string }) =>
          arg.objectId ? (descendants.get(Number(arg.objectId.slice(5))) ?? []) : ids,
        );
        return { result: { deepSerializedValue: serialized(ids, groups) } };
      }
      if (method === "Runtime.releaseObjectGroup") return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });
    const session = (id: string): CDPSessionLike => ({
      id,
      send: send as CDPSessionLike["send"],
      on: vi.fn(),
      off: vi.fn(),
      close: vi.fn(),
    });
    main = session("main");
    child = session("child");
    nested = session("nested");
    const sessions = new Map([
      ["main", main],
      ["child", child],
      ["nested", nested],
    ]);
    capture = vi.fn(async () => content);
    page = {
      registry: {
        frames: new Map(
          [...sessions.keys()].map((id) => [id, { lastSeen: { loaderId: `${id}-loader` } }]),
        ),
      },
      mainFrameId: () => "main",
      getSessionForFrame: (id: string) => sessions.get(id)!,
      getFullFrameTree: () => ({
        frame: { id: "main" },
        childFrames: [{ frame: { id: "child" }, childFrames: [{ frame: { id: "nested" } }] }],
      }),
      captureAnnotatedPageContent: capture,
    } as unknown as Page;
    vi.spyOn(executionContexts, "waitForLocatorWorld").mockImplementation(
      async (_session, frameId) => ({
        contextId: ["main", "child", "nested"].indexOf(frameId) + 1,
        kind: "extension",
        capabilities: { closedShadowRoots: true },
      }),
    );
  });
  afterEach(() => {
    progress.dispose();
    vi.restoreAllMocks();
  });

  const documentScope = (frameId = "main"): ApcScope => ({ type: "document", frameId });
  const elementScope = (session: CDPSessionLike, backendNodeId: number): ApcScope => ({
    type: "element",
    target: { session, frameId: session.id!, backendNodeId },
  });
  const query = (scopes: ApcScope[], operation: ApcLocatorOperation = "click") =>
    queryAnnotatedPageContentCandidates(page, { scopes, operation }, progress);

  it("requires explicit scopes & does no capture for an empty list", async () => {
    await expect(
      queryAnnotatedPageContentCandidates(page, { operation: "click" } as never, progress),
    ).rejects.toThrow("explicit scope list");
    await expect(query([documentScope()], "count" as never)).rejects.toThrow(
      "Unsupported APC action",
    );
    expect((await query([])).candidates).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("preserves scope order & dedupes overlapping scopes by exact identity", async () => {
    const result = await query([elementScope(main, 10), elementScope(main, 20), documentScope()]);
    expect(
      result.candidates.map((candidate) => result.targetsById.get(candidate.id)!.backendNodeId),
    ).toEqual([2, 3, 1]);
    expect(capture).toHaveBeenCalledOnce();
    expect(send.mock.calls.filter(([method]) => method === "Runtime.callFunctionOn")).toHaveLength(
      1,
    );
    expect(send.mock.calls.filter(([method]) => method === "DOM.resolveNode")).toHaveLength(2);
    expect((await query([elementScope(main, 1)])).candidates).toEqual([]);
  });

  it("joins frame owners, not URLs, & never lets an element scope enter child documents", async () => {
    content.rootNode!.childrenNodes!.push({
      contentAttributes: {
        commonAncestorDomNodeId: 50,
        iframeData: { frameData: { url: "same" } },
      },
      childrenNodes: [
        control(1),
        {
          contentAttributes: {
            commonAncestorDomNodeId: 60,
            iframeData: { frameData: { url: "same" } },
          },
          childrenNodes: [control(1)],
        },
      ],
    });
    const frameScope: ApcScope = {
      type: "frame",
      target: { session: main, frameId: "main", backendNodeId: 50 },
    };
    const result = await query([elementScope(main, 10), frameScope, documentScope()]);
    expect(
      [...result.targetsById.values()].map(({ frameId, backendNodeId, session }) => [
        frameId,
        backendNodeId,
        session.id,
      ]),
    ).toEqual([
      ["main", 2, "main"],
      ["main", 3, "main"],
      ["child", 1, "child"],
      ["main", 1, "main"],
    ]);
    expect((await query([elementScope(main, 50)])).candidates).toEqual([]);
    expect([...(await query([documentScope("nested")])).targetsById.values()][0]!.session).toBe(
      nested,
    );
  });

  it("supports child documents sharing the main CDP session", async () => {
    vi.spyOn(page, "getSessionForFrame").mockReturnValue(main);
    content.rootNode!.childrenNodes!.push({
      contentAttributes: { commonAncestorDomNodeId: 50, iframeData: {} },
      childrenNodes: [control(1)],
    });
    const result = await query([documentScope("child")]);
    expect([...result.targetsById.values()]).toEqual([
      { session: main, frameId: "child", backendNodeId: 1 },
    ]);
  });

  it("counts absent, detached & unmapped identities without falling back to an ancestor", async () => {
    const missing = control(0);
    delete missing.contentAttributes!.commonAncestorDomNodeId;
    content.rootNode!.childrenNodes!.push(missing, control(99), {
      contentAttributes: { commonAncestorDomNodeId: 999, iframeData: {} },
      childrenNodes: [control(1)],
    });
    const result = await query([documentScope()]);
    expect(result.unresolvedCount).toBe(3);
    expect(result.candidates).toHaveLength(3);
  });

  it.each([
    ["fill", "FORM_CONTROL_TYPE_INPUT_TEXT"],
    ["type", "FORM_CONTROL_TYPE_INPUT_TEXT"],
    ["selectOption", "FORM_CONTROL_TYPE_SELECT_ONE"],
    ["setInputFiles", "FORM_CONTROL_TYPE_INPUT_FILE"],
  ] as const)(
    "filters final candidates for %s while allowing non-actionable scopes",
    async (operation, type) => {
      content.rootNode!.childrenNodes!.push(control(4, type));
      live.get("main")!.push(4);
      descendants.set(10, [1, 4]);
      const result = await query([elementScope(main, 10)], operation);
      expect([...result.targetsById.values()].map((target) => target.backendNodeId)).toEqual([4]);
    },
  );

  it("keeps disabled, redacted & native-control internal nodes out of choices", async () => {
    content.rootNode!.childrenNodes![0]!.contentAttributes!.interactionInfo!.isDisabled = true;
    content.rootNode!.childrenNodes![1]!.contentAttributes!.redactionDecision =
      "REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD";
    content.rootNode!.childrenNodes![2]!.childrenNodes = [control(4)];
    live.get("main")!.push(4);
    const result = await query([documentScope()], "sendClickEvent");
    expect([...result.targetsById.values()].map((target) => target.backendNodeId)).toEqual([3]);
  });

  it("filters hover & scrolling candidates separately", async () => {
    content.rootNode = {
      childrenNodes: [
        {
          contentAttributes: {
            commonAncestorDomNodeId: 1,
            interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_MOUSE_HOVER"] },
          },
        },
        {
          contentAttributes: {
            commonAncestorDomNodeId: 2,
            interactionInfo: { scrollerInfo: { userScrollableVertical: true } },
          },
        },
      ],
    };
    expect(
      [...(await query([documentScope()], "hover")).targetsById.values()].map(
        (target) => target.backendNodeId,
      ),
    ).toEqual([1]);
    expect(
      [...(await query([documentScope()], "scrollTo")).targetsById.values()].map(
        (target) => target.backendNodeId,
      ),
    ).toEqual([2]);
  });

  it("does not add protocol round trips per candidate", async () => {
    content.rootNode = { childrenNodes: Array.from({ length: 1000 }, (_, i) => control(i + 1)) };
    live.set(
      "main",
      Array.from({ length: 1000 }, (_, i) => i + 1),
    );
    const result = await query([documentScope()]);
    expect(result.candidates).toHaveLength(1000);
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "Runtime.callFunctionOn",
      "Runtime.releaseObjectGroup",
    ]);
  });

  it.each(["navigation", "session swap"])("rejects %s during capture", async (change) => {
    capture.mockImplementation(async () => {
      if (change === "navigation")
        page.registry.frames.get("main")!.lastSeen!.loaderId = "new-loader";
      else vi.spyOn(page, "getSessionForFrame").mockReturnValue(child);
      return content;
    });
    await expect(query([documentScope()])).rejects.toThrow("APC frame changed");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects stale scope ownership & preserves capture failures", async () => {
    await expect(
      query([{ type: "element", target: { session: child, frameId: "main", backendNodeId: 1 } }]),
    ).rejects.toThrow("stale APC scope");
    const error = new Error("capture failed");
    capture.mockRejectedValue(error);
    await expect(query([documentScope()])).rejects.toBe(error);
  });
});
