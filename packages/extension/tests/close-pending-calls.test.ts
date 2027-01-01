import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import { STAGEHAND_PROTOCOL_VERSION } from "@browserbasehq/stagehand-protocol/schemas";
import { ChromeRuntimeClient } from "../clients/chromeRuntimeClient.js";
import { RPCClient } from "../clients/rpcClient.js";
import {
  performUnderstudyMethod,
  waitForDomNetworkQuiet,
} from "../handlers/handlerUtils/actHandlerUtils.js";
import { RPCRouter } from "../rpcRouter.js";
import { createStagehandRuntime, type StagehandBrowserSession } from "../runtime.js";
import type { Page } from "../understudy/page.js";

vi.mock("../handlers/handlerUtils/actHandlerUtils.js", () => ({
  performUnderstudyMethod: vi.fn(),
  waitForDomNetworkQuiet: vi.fn(),
}));
const performAction = vi.mocked(performUnderstudyMethod);

const snapshot = {
  combinedTree: "[0-1] button: Save",
  combinedXpathMap: { "0-1": "/html/body/button" },
  combinedUrlMap: {},
};
const element = { elementId: "0-1", method: "click", description: "Save", arguments: [] };
const answers: Record<string, unknown> = {
  Act: { action: element, twoStep: false },
  Observation: { elements: [element] },
  Extraction: { count: 1 },
  Metadata: { completed: true, progress: "Extracted count" },
};
const params = {
  act: { page_id: "page-1", instruction: "Click Save" },
  observe: { page_id: "page-1", instruction: "Find Save" },
  extract: {
    page_id: "page-1",
    instruction: "Count the buttons",
    schema: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
  },
};

type ModelRequest = { id: number; params: { response_format: { name: string } } };

/** A worker whose host answers `llm.generate` only when the test says so. */
async function connect() {
  const responses = new Map<unknown, { result?: unknown; error?: { message: string } }>();
  const modelRequests: ModelRequest[] = [];
  const transport = new ChromeRuntimeClient(
    {
      send(payload: string) {
        const message = JSON.parse(payload);
        if (message.method === "llm.generate") modelRequests.push(message);
        else if ("id" in message) responses.set(message.id, message);
      },
    },
    "send",
  );
  const runtime = createStagehandRuntime({
    clientLLMGenerate: (input, signal) => rpc.send(StagehandMethods.llmGenerate, input, { signal }),
    browserSessionFactory: async () =>
      ({
        connected: true,
        pages: () => [],
        getDomainPolicy: () => null,
        close: async () => {},
      }) as unknown as StagehandBrowserSession,
  });
  const rpc: RPCClient = new RPCClient(transport, new RPCRouter(runtime));
  await runtime.initialize({
    protocolVersion: STAGEHAND_PROTOCOL_VERSION,
    clientInfo: { name: "close-pending-calls-test", version: "1.0.0" },
    logLevel: "off",
    browserCdpUrl: "ws://browser.example",
    model: { source: "client" },
  });
  const captureSnapshot = vi.fn(async () => snapshot);
  const page = { captureSnapshot, mainFrame: () => ({}) } as unknown as Page;
  vi.spyOn(runtime, "resolvePage").mockReturnValue(page);
  vi.spyOn(runtime, "resolveUnderstudyPage").mockReturnValue(page);

  return {
    captureSnapshot,
    modelRequests,
    responses,
    rpc,
    send: (id: number, method: string, input: object = {}) =>
      transport.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params: input })),
    answerModel: ({ id, params: { response_format } }: ModelRequest) =>
      transport.receive(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            role: "assistant",
            content: { type: "text", text: "answer" },
            output_format: "json_schema",
            structured_content: answers[response_format.name],
          },
        }),
      ),
  };
}

beforeEach(() => {
  performAction.mockReset().mockResolvedValue();
  vi.mocked(waitForDomNetworkQuiet).mockReset().mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(["act", "observe", "extract"] as const)("stagehand.close() during %s()", (method) => {
  it("does not wait for the model & ignores a late answer", async () => {
    const worker = await connect();
    const call = worker.send(1, `stagehand.${method}`, params[method]);
    await vi.waitFor(() => expect(worker.modelRequests).toHaveLength(1));

    const closing = worker.send(2, "stagehand.close");
    await vi.waitFor(() => expect(worker.responses.get(2)).toBeDefined());
    await Promise.all([call, closing]);
    expect(worker.responses.get(1)?.error?.message).toBe("Stagehand instance disposed");
    expect(worker.responses.get(2)?.result).toEqual({ closed: true });
    expect(worker.rpc.pending.size).toBe(0);

    await worker.answerModel(worker.modelRequests[0]!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(worker.modelRequests).toHaveLength(1);
    expect(performAction).not.toHaveBeenCalled();
  });

  it("does not ask the model after the page is captured", async () => {
    const worker = await connect();
    const captured = Promise.withResolvers<typeof snapshot>();
    worker.captureSnapshot.mockReturnValueOnce(captured.promise);
    const call = worker.send(1, `stagehand.${method}`, params[method]);
    await vi.waitFor(() => expect(worker.captureSnapshot).toHaveBeenCalledOnce());

    await worker.send(2, "stagehand.close");
    captured.resolve(snapshot);
    await call;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(worker.modelRequests).toHaveLength(0);
    expect(performAction).not.toHaveBeenCalled();
  });
});

it("acts when the model answers before close()", async () => {
  const worker = await connect();
  const call = worker.send(1, "stagehand.act", params.act);
  await vi.waitFor(() => expect(worker.modelRequests).toHaveLength(1));
  await worker.answerModel(worker.modelRequests[0]!);
  await call;
  expect(worker.responses.get(1)?.error).toBeUndefined();
  expect(performAction).toHaveBeenCalledOnce();
  await worker.send(2, "stagehand.close");
  expect(worker.responses.get(2)?.result).toEqual({ closed: true });
});
