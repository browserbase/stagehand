import * as browserApi from "@browserbasehq/stagehand-browser-api/page";
import type { StagehandCommandClient } from "@browserbasehq/stagehand-browser-api/commandClient";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ClientDecisionModelReference,
  DecisionRequestResult,
  StagehandRpcRequest,
} from "@browserbasehq/stagehand-protocol/types";
import { encodeWireValue } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import { STAGEHAND_PROTOCOL_VERSION } from "@browserbasehq/stagehand-protocol/schemas";
import { DecisionModelNotConfiguredError } from "../clients/decisionClient.js";
import { createStagehandRuntime } from "../runtime.js";
import { RPCRouter } from "../rpcRouter.js";
import * as apc from "../understudy/annotatedPageContent/query.js";
import type { CDPSessionLike } from "../understudy/cdp.js";
import { executionContexts } from "../understudy/executionContextRegistry.js";
import { Frame } from "../understudy/frame.js";
import { FrameChainResolver } from "../understudy/frameChainResolver.js";
import { Locator } from "../understudy/locator.js";
import type { Page } from "../understudy/page.js";
import { Progress } from "../understudy/progress.js";
import { PromptTargetLocator } from "../understudy/promptLocator.js";

function setup(
  decisionModel: ClientDecisionModelReference | null = {
    source: "client",
    supports: ["choice", "boolean"],
  },
) {
  const runtime = createStagehandRuntime();
  runtime.state.setState({
    status: "initialized",
    initParams: {
      protocolVersion: STAGEHAND_PROTOCOL_VERSION,
      clientInfo: { name: "test", version: "1" },
      logLevel: "off",
      ...(decisionModel ? { decisionModel } : {}),
    },
  });
  const send = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    // The attachment check resolves the same node again, in the selected frame's own world.
    if (method === "DOM.resolveNode")
      return {
        object: { objectId: params?.executionContextId === 7 ? "frame-view" : "selected-node" },
      };
    if (method === "Runtime.callFunctionOn") {
      return {
        result: {
          value: params?.functionDeclaration?.toString().includes("isConnected") ? true : undefined,
        },
      };
    }
    return {};
  });
  const session: CDPSessionLike = {
    id: "session",
    send: send as CDPSessionLike["send"],
    on: vi.fn(),
    off: vi.fn(),
    close: vi.fn(),
  };
  const page = {
    pageId: "p",
    browserIsRemote: false,
    logger: runtime.logger,
    mainFrameId: () => "main",
    mainFrame: () => new Frame(session, "main", "p", false, runtime.logger),
    getSessionForFrame: () => session,
    registry: { frames: new Map([["main", { lastSeen: { loaderId: "loader" } }]]) },
  } as unknown as Page;
  vi.spyOn(runtime, "resolveUnderstudyPage").mockReturnValue(page);
  vi.spyOn(executionContexts, "waitForMainWorld").mockResolvedValue(7);
  const query = vi.spyOn(apc, "queryAnnotatedPageContentCandidates").mockResolvedValue({
    candidates: [
      { id: "save", description: "Save button" },
      { id: "cancel", description: "Cancel button" },
    ],
    targetsById: new Map([
      ["save", { frameId: "main", session, backendNodeId: 42 }],
      ["cancel", { frameId: "main", session, backendNodeId: 43 }],
    ]),
    tree: 'region: "Settings"\n  [save] button: "Save"\n  [cancel] button: "Cancel"',
  });
  const choose = vi.spyOn(runtime, "decide").mockResolvedValue({
    answers: {
      target: { type: "choice", choice: "save" },
      match: { type: "boolean", probability: 1 },
    },
  });
  const router = new RPCRouter(runtime);
  const dispatch = (method = "locator.click", params: Record<string, unknown> = {}) =>
    router.handle({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { page_id: "p", prompt: { value: "save settings" }, ...params },
    } as StagehandRpcRequest);
  const sdkPage = new browserApi.Page(
    {
      send: async (method, params) =>
        dispatch(method.name, encodeWireValue(params) as Record<string, unknown>),
    } as StagehandCommandClient,
    { pageId: "p" },
  );
  return { runtime, page, session, send, query, choose, dispatch, sdkPage };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const actions = [
  {
    operation: "click",
    decisionOperation: "click",
    method: "locator.click",
    fields: { options: { button: "right", clickCount: 2, position: { x: 0, y: 10 } } },
    args: [{ button: "right", clickCount: 2, position: { x: 0, y: 10 } }],
    result: { clicked: true },
  },
  {
    operation: "hover",
    decisionOperation: "hover",
    method: "locator.hover",
    fields: {},
    args: [],
    result: { hovered: true },
  },
  {
    operation: "fill",
    decisionOperation: "fill",
    method: "locator.fill",
    fields: { value: "hello" },
    args: ["hello"],
    result: { filled: true },
  },
  {
    operation: "type",
    decisionOperation: "type",
    method: "locator.type",
    fields: { text: "hello", options: { delay: 10 } },
    args: ["hello", { delay: 10 }],
    result: { typed: true },
  },
  {
    operation: "scrollTo",
    decisionOperation: "scroll",
    method: "locator.scroll_to",
    fields: { percent: "bottom" },
    args: ["bottom"],
    result: { scrolled: true },
  },
  {
    operation: "sendClickEvent",
    decisionOperation: "click",
    method: "locator.send_click_event",
    fields: { options: { bubbles: false, cancelable: false, composed: false, detail: 2 } },
    args: [{ bubbles: false, cancelable: false, composed: false, detail: 2 }],
    result: { clicked: true },
  },
  {
    operation: "selectOption",
    decisionOperation: "select",
    method: "locator.select_option",
    fields: { values: ["pro"] },
    args: [["pro"]],
    result: ["pro"],
  },
  {
    operation: "setInputFiles",
    decisionOperation: "upload",
    method: "locator.set_input_files",
    fields: {
      files: [{ name: "secret.txt", data: "c2VjcmV0", mimeType: "text/plain", lastModified: 123 }],
    },
    args: [
      [
        {
          name: "secret.txt",
          buffer: new TextEncoder().encode("secret"),
          mimeType: "text/plain",
          lastModified: 123,
        },
      ],
    ],
    result: { set: true },
  },
] as const;

describe("terminal prompt action dispatch", () => {
  it.each<{
    name: string;
    decisionModel: ClientDecisionModelReference | null;
    error: string;
  }>([
    { name: "missing callback", decisionModel: null, error: "not configured" },
    {
      name: "choice-only callback",
      decisionModel: { source: "client", supports: ["choice"] },
      error: 'requires type "boolean"',
    },
    {
      name: "boolean-only callback",
      decisionModel: { source: "client", supports: ["boolean"] },
      error: 'requires type "choice"',
    },
    {
      name: "one-question limit",
      decisionModel: {
        source: "client",
        supports: ["choice", "boolean"],
        limits: { maxQuestions: 1 },
      },
      error: "maxQuestions limit of 1",
    },
  ])(
    "rejects $name before resolving an empty scope or capturing an empty page",
    async ({ decisionModel, error }) => {
      const { dispatch, query, choose, send } = setup(decisionModel);
      const scopes = vi
        .spyOn(FrameChainResolver.prototype, "resolve")
        .mockResolvedValue({ mode: "all", targets: [] });
      query.mockResolvedValue({
        tree: "",
        candidates: [],
        targetsById: new Map(),
      });
      for (const prompt of [
        { value: "save" },
        {
          value: "save",
          prefix: { steps: [{ type: "query", selector: { kind: "css", value: ".missing" } }] },
        },
      ]) {
        await expect(dispatch("locator.click", { prompt })).rejects.toThrow(error);
      }
      expect(scopes).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(choose).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(actions)(
    "delegates $operation once with its original arguments & exact target",
    async ({ operation, decisionOperation, method, fields, args, result }) => {
      const { dispatch, query, choose, send } = setup();
      let actionProgress: Progress | undefined;
      const action = vi.spyOn(Locator.prototype, operation).mockImplementation(async function (
        this: Locator,
        ...values: unknown[]
      ) {
        expect(this).toBeInstanceOf(PromptTargetLocator);
        actionProgress = values.at(-1) as Progress;
        expect(values.slice(0, -1)).toEqual(args);
        const node = await this.resolveNode(actionProgress);
        await this.getFrame().session.send("Runtime.releaseObject", { objectId: node.objectId });
        return operation === "selectOption" ? ["pro"] : undefined;
      } as never);
      expect(await dispatch(method, encodeWireValue(fields) as Record<string, unknown>)).toEqual(
        result,
      );
      expect(action).toHaveBeenCalledOnce();
      expect(query.mock.calls[0]![1].operation).toBe(operation);
      expect(query.mock.calls[0]![2]).toBe(actionProgress);
      expect(choose.mock.calls[0]![1]).toBe(actionProgress);
      expect(choose).toHaveBeenCalledOnce();
      expect(choose.mock.calls[0]![0]).toEqual({
        state: [
          {
            type: "text",
            text: 'region: "Settings"\n  [save] button: "Save"\n  [cancel] button: "Cancel"',
          },
        ],
        questions: {
          target: {
            type: "choice",
            instructions: expect.stringContaining(`${decisionOperation} action`),
            criteria: { save: null, cancel: null },
          },
          match: {
            type: "boolean",
            instructions: expect.stringContaining(
              "Is that element one of the elements marked with an [ID]?",
            ),
          },
        },
        metadata: { source: "getByPrompt", operation: decisionOperation },
      });
      expect(JSON.stringify(choose.mock.calls[0]![0])).not.toContain("secret");
      expect(send).toHaveBeenCalledWith("DOM.resolveNode", { backendNodeId: 42 });
      expect(send.mock.calls.some(([command]) => command === "DOM.querySelector")).toBe(false);
    },
  );

  it.each<{
    status: string;
    answers: DecisionRequestResult["answers"];
    error: string;
    message?: string;
  }>([
    {
      status: "no_match",
      answers: {
        target: { type: "choice", choice: "save", confidence: 1 },
        match: { type: "boolean", probability: 0.09 },
      },
      error: "PromptLocatorNoMatchError",
      message: "No element matched the prompt: the decision model gave a match probability of 0.09",
    },
    {
      status: "no_match with a refused target",
      answers: { target: { type: "refusal" }, match: { type: "boolean", probability: 0.09 } },
      error: "PromptLocatorNoMatchError",
      message: "No element matched the prompt: the decision model gave a match probability of 0.09",
    },
    {
      status: "target refused",
      answers: { target: { type: "refusal" }, match: { type: "boolean", probability: 1 } },
      error: "PromptLocatorRefusedError",
    },
    {
      status: "match refused",
      answers: { target: { type: "choice", choice: "save" }, match: { type: "refusal" } },
      error: "PromptLocatorRefusedError",
    },
  ])("reports $status without acting", async ({ answers, error, message }) => {
    const { dispatch, choose, send } = setup();
    choose.mockResolvedValue({ answers });
    await expect(dispatch()).rejects.toMatchObject({
      name: error,
      ...(message ? { message, reason: "below_match_threshold", matchProbability: 0.09 } : {}),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for a tree of the decision model's target size", async () => {
    const { dispatch, query } = setup();
    vi.spyOn(Locator.prototype, "click").mockResolvedValue();
    await dispatch();
    expect(query.mock.calls[0]![1]).toMatchObject({ targetStateChars: 24_000, maxChoices: 255 });
  });

  it("fails without asking when the scope is too large for the decision model", async () => {
    const { dispatch, query, choose, send, session } = setup();
    query.mockResolvedValue({
      candidates: [
        { id: "1", description: "Save button" },
        { id: "2", description: "Cancel button" },
      ],
      targetsById: new Map([
        ["1", { frameId: "main", session, backendNodeId: 42 }],
        ["2", { frameId: "main", session, backendNodeId: 43 }],
      ]),
      tree: "x".repeat(90_001),
    });
    await expect(dispatch()).rejects.toMatchObject({
      name: "PromptLocatorTooLargeError",
      message:
        "The prompt's scope is too large for the decision model: 2 elements support this action & need 90001 characters of page context, over the limit of 90000. Narrow the scope with a locator before getByPrompt()",
    });
    expect(choose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("asks about each group of a divided scope, then acts on the one that matches", async () => {
    const { dispatch, query, choose, send, session } = setup();
    const ids = ["1", "2", "3", "4"];
    query.mockResolvedValue({
      candidates: ids.map((id) => ({ id, description: "Save button" })),
      targetsById: new Map(
        ids.map((id) => [id, { frameId: "main", session, backendNodeId: 40 + Number(id) }]),
      ),
      tree: "whole",
      split: {
        groups: [
          ["1", "2"],
          ["3", "4"],
        ],
        treeFor: (asked) => `tree:${asked.join(",")}`,
      },
    });
    const action = vi.spyOn(Locator.prototype, "click").mockImplementation(async function (
      this: Locator,
      ...values: unknown[]
    ) {
      await this.resolveNode(values.at(-1) as Progress);
    } as never);
    choose.mockImplementation(async (input) => {
      const asked = Object.keys(
        input.questions.target?.type === "choice" ? input.questions.target.criteria : {},
      );
      return {
        answers: {
          target: { type: "choice", choice: asked[1]! },
          match: { type: "boolean", probability: asked.includes("3") ? 1 : 0 },
        },
      };
    });
    await expect(dispatch()).resolves.toEqual({ clicked: true });
    expect(choose.mock.calls.map(([input]) => input.state[0]!.text)).toEqual([
      "tree:1,2",
      "tree:3,4",
    ]);
    expect(action).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith("DOM.resolveNode", { backendNodeId: 44 });
  });

  it("fails without asking when the scope would take too many requests", async () => {
    const { dispatch, query, choose, send, session } = setup();
    const groups = Array.from({ length: 25 }, (_, index) => [String(index + 1)]);
    query.mockResolvedValue({
      candidates: groups.flat().map((id) => ({ id, description: "Save button" })),
      targetsById: new Map(
        groups.flat().map((id) => [id, { frameId: "main", session, backendNodeId: Number(id) }]),
      ),
      tree: "whole",
      split: { groups, treeFor: () => "tree" },
    });
    await expect(dispatch()).rejects.toMatchObject({
      name: "PromptLocatorTooLargeError",
      message:
        "The prompt's scope is too large for the decision model: 25 elements support this action & would take 25 decision requests, over the limit of 24. Narrow the scope with a locator before getByPrompt()",
    });
    expect(choose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("asks only whether a single candidate matches, & acts on it", async () => {
    const { dispatch, choose, query, session } = setup();
    query.mockResolvedValue({
      candidates: [{ id: "save", description: "Save button" }],
      targetsById: new Map([["save", { frameId: "main", session, backendNodeId: 42 }]]),
      tree: '[save] button: "Save"',
    });
    const action = vi.spyOn(Locator.prototype, "click").mockResolvedValue();
    choose.mockResolvedValue({ answers: { match: { type: "boolean", probability: 0.9 } } });
    await expect(dispatch()).resolves.toEqual({ clicked: true });
    expect(Object.keys(choose.mock.calls[0]![0].questions)).toEqual(["match"]);
    expect(action).toHaveBeenCalledOnce();
  });

  it("acts at the match threshold with answers in reverse order", async () => {
    const { dispatch, choose } = setup();
    const action = vi.spyOn(Locator.prototype, "click").mockResolvedValue();
    choose.mockResolvedValue({
      answers: {
        match: { type: "boolean", probability: 0.1 },
        target: { type: "choice", choice: "save" },
      },
    });
    await expect(dispatch()).resolves.toEqual({ clicked: true });
    expect(action).toHaveBeenCalledOnce();
  });

  it("skips inference & action for an empty candidate set", async () => {
    const { dispatch, query, choose, send } = setup();
    query.mockResolvedValue({
      tree: "",
      candidates: [],
      targetsById: new Map(),
    });
    await expect(dispatch()).rejects.toMatchObject({
      name: "PromptLocatorNoMatchError",
      reason: "no_candidates",
      message: "No element matched the prompt: the scope has no elements that support this action",
    });
    expect(choose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([new DecisionModelNotConfiguredError(), new Error("provider failed")])(
    "preserves %s",
    async (error) => {
      const { dispatch, choose, send } = setup();
      choose.mockRejectedValue(error);
      await expect(dispatch()).rejects.toBe(error);
      expect(choose).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each<{ name: string; answers: DecisionRequestResult["answers"] }>([
    {
      name: "unknown choice even when the match probability is low",
      answers: {
        target: { type: "choice", choice: "injected" },
        match: { type: "boolean", probability: 0 },
      },
    },
    {
      name: "missing match answer",
      answers: { target: { type: "choice", choice: "save" } },
    },
    {
      name: "missing target answer",
      answers: { match: { type: "boolean", probability: 1 } },
    },

    {
      name: "mismatched answer type",
      answers: {
        target: { type: "choice", choice: "save" },
        match: { type: "choice", choice: "save" },
      },
    },
    ...[-0.1, 1.1, NaN, Infinity].map((probability) => ({
      name: `invalid match probability ${probability}`,
      answers: {
        target: { type: "choice" as const, choice: "save" },
        match: { type: "boolean" as const, probability },
      },
    })),
  ])("rejects $name without resolving a target", async ({ answers }) => {
    const { dispatch, choose, send } = setup();
    choose.mockResolvedValue({ answers });
    await expect(dispatch()).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["locator.count", "locator.text_content", "locator.highlight", "locator.centroid"])(
    "rejects %s before capture",
    async (method) => {
      const { dispatch, query, choose } = setup();
      await expect(dispatch(method)).rejects.toThrow();
      expect(query).not.toHaveBeenCalled();
      expect(choose).not.toHaveBeenCalled();
    },
  );

  it.each([
    { nth: 0 },
    { selector: "button" },
    { prompt: { value: "  " } },
    { prompt: { value: "save", prefix: null } },
  ])("rejects invalid action input %j before capture", async (fields) => {
    const { dispatch, query, choose } = setup();
    await expect(dispatch("locator.click", fields)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
  });

  it("parses direct runtime prompt calls too", async () => {
    const { runtime, query } = setup();
    await expect(
      runtime.locatorClick({ pageId: "p", prompt: { value: "save" }, nth: 0 } as never),
    ).rejects.toThrow();
    await expect(
      runtime.locatorCount({ pageId: "p", prompt: { value: "save" } } as never),
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it("refuses to dispatch an event to a detached node & releases its handle", async () => {
    const { dispatch, send } = setup();
    send.mockImplementation(async (method, params) =>
      method === "DOM.resolveNode"
        ? { object: { objectId: params?.executionContextId === 7 ? "frame-view" : "detached" } }
        : { result: { value: false } },
    );
    await expect(dispatch("locator.send_click_event")).rejects.toThrow("no longer attached");
    expect(send.mock.calls.filter(([method]) => method === "Runtime.callFunctionOn")).toEqual([
      ["Runtime.callFunctionOn", expect.objectContaining({ objectId: "frame-view" })],
    ]);
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "frame-view" });
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "detached" });
    expect(send.mock.calls.some(([method]) => method === "DOM.scrollIntoViewIfNeeded")).toBe(false);
  });

  it("executes the existing event action once & releases the selected handle", async () => {
    const { dispatch, send } = setup();
    expect(await dispatch("locator.send_click_event")).toEqual({ clicked: true });
    expect(
      send.mock.calls.filter(
        ([method, params]) =>
          method === "Runtime.callFunctionOn" &&
          !params?.functionDeclaration?.toString().includes("isConnected"),
      ),
    ).toHaveLength(1);
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "selected-node" });
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "frame-view" });
  });

  it("treats a node the selected frame can no longer reach as detached", async () => {
    const { dispatch, send } = setup();
    const respond = send.getMockImplementation()!;
    send.mockImplementation(async (method, params) => {
      if (method === "DOM.resolveNode" && params?.executionContextId === 7)
        throw new Error("Node belongs to another origin");
      return respond(method, params);
    });
    await expect(dispatch("locator.send_click_event")).rejects.toThrow("no longer attached");
    expect(send.mock.calls.some(([method]) => method === "Runtime.callFunctionOn")).toBe(false);
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "selected-node" });
  });

  it("names the prompt, not a placeholder selector, when the target cannot be acted on", async () => {
    const { sdkPage } = setup();
    await expect(sdkPage.getByPrompt("save settings").hover()).rejects.toThrow(
      'Element not visible (no box model): prompt "save settings"',
    );
  });

  it("does not repeat selection or replay a failing action", async () => {
    const { sdkPage, choose, query } = setup();
    const error = new Error("action failed after dispatch");
    const action = vi.spyOn(Locator.prototype, "click").mockRejectedValue(error);
    await expect(sdkPage.getByPrompt("save settings").click()).rejects.toBe(error);
    expect(action).toHaveBeenCalledOnce();
    expect(choose).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledOnce();
  });

  it("rejects a frame change between selection & action without resolving another element", async () => {
    const { dispatch, page, send } = setup();
    vi.spyOn(Locator.prototype, "click").mockImplementation(async function (options, progress) {
      page.registry.frames.get("main")!.lastSeen!.loaderId = "new-document";
      await this.resolveNode(progress);
    });
    await expect(dispatch()).rejects.toThrow("APC frame changed");
    expect(send).not.toHaveBeenCalled();
  });

  it("does not retry when the selected backend node is no longer available", async () => {
    const { dispatch, send, choose } = setup();
    send.mockResolvedValue({ object: {} });
    await expect(dispatch("locator.send_click_event")).rejects.toThrow("no longer available");
    expect(send).toHaveBeenCalledExactlyOnceWith("DOM.resolveNode", { backendNodeId: 42 });
    expect(choose).toHaveBeenCalledOnce();
  });
});

describe("prompt action budget", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));

  it("spends the same deadline on capture, choice, & action", async () => {
    const { sdkPage, query, choose } = setup();
    query.mockImplementationOnce(async (...args) => {
      await vi.advanceTimersByTimeAsync(20);
      return query.getMockImplementation()!(...args);
    });
    choose.mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(30);
      return {
        answers: {
          target: { type: "choice", choice: "save" },
          match: { type: "boolean", probability: 1 },
        },
      };
    });
    const action = vi
      .spyOn(Locator.prototype, "click")
      .mockImplementation(async (_options, progress) => {
        expect(progress!.remainingMs()).toBe(50);
      });
    await sdkPage.getByPrompt("save settings").click({ timeout: 100 });
    expect(action).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not dispatch an action after the decision times out", async () => {
    const { sdkPage, choose, send } = setup();
    const work = Promise.withResolvers<Awaited<ReturnType<typeof choose>>>();
    choose.mockReturnValue(work.promise);
    const pending = sdkPage.getByPrompt("save settings").click({ timeout: 100 });
    const stopped = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    work.resolve({
      answers: {
        target: { type: "choice", choice: "save" },
        match: { type: "boolean", probability: 1 },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases the selected handle when its attachment check times out", async () => {
    const { sdkPage, send } = setup();
    const check = Promise.withResolvers<unknown>();
    send.mockImplementation(async (method, params) => {
      if (method === "DOM.resolveNode")
        return {
          object: { objectId: params?.executionContextId === 7 ? "frame-view" : "selected-node" },
        };
      if (method === "Runtime.callFunctionOn") return check.promise;
      return {};
    });
    const stopped = expect(
      sdkPage.getByPrompt("save settings").sendClickEvent({ timeout: 100 }),
    ).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "selected-node" });
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "frame-view" });
    check.resolve({ result: { value: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls.some(([method]) => method === "DOM.scrollIntoViewIfNeeded")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
