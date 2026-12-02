import { describe, expect, it, vi } from "vitest";
import type { JSONRPCMessage } from "@browserbasehq/stagehand-protocol/json-rpc/types";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import { DecisionChooseParamsSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type { DecisionChooseResult } from "@browserbasehq/stagehand-protocol/types";
import { wireSchema } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import fixture from "../../protocol/tests/fixtures/decision-wire.json" with { type: "json" };
import { Stagehand, type ClientDecisionModel } from "../../sdk-ts/src/index.js";
import { createBrowserFactoriesForTest } from "../../sdk-ts/src/browser/factories.js";
import type { CDPClient } from "../../sdk-ts/src/cdpClient.js";
import { ChromeRuntimeClient } from "../clients/chromeRuntimeClient.js";
import { RPCClient } from "../clients/rpcClient.js";
import {
  chooseWithClientDecision,
  DecisionModelNotConfiguredError,
} from "../clients/decisionClient.js";
import { createStagehandRuntime } from "../runtime.js";
import { RPCRouter } from "../rpcRouter.js";

const input = () => wireSchema(DecisionChooseParamsSchema).parse(fixture.params);

async function connect(decisionModel?: ClientDecisionModel) {
  const messages: JSONRPCMessage[] = [];
  const clientTransport = {
    webSocketDebuggerUrl: "ws://browser.example",
    onmessage: undefined as ((message: unknown) => void | Promise<void>) | undefined,
    async send(message: JSONRPCMessage) {
      messages.push(message);
      await workerTransport.receive(JSON.stringify(message));
    },
    async close() {},
    async sendCommand() {
      return {};
    },
  };
  const workerTransport = new ChromeRuntimeClient(
    {
      send(payload: string) {
        void clientTransport.onmessage?.(JSON.parse(payload));
      },
    },
    "send",
  );
  const runtime = createStagehandRuntime({
    clientDecisionChoose: (params) => rpc.send(StagehandMethods.decisionChoose, params),
    browserSessionFactory: async () => ({
      connected: true,
      pages: () => [],
      activePage: async () => undefined,
      setActivePage: async () => {},
      addInitScript: async () => {},
      setExtraHTTPHeaders: async () => {},
      getDomainPolicy: () => null,
      setDomainPolicy: async () => {},
      cookies: async () => [],
      addCookies: async () => {},
      clearCookies: async () => {},
      clipboard: {
        readText: async () => "",
        writeText: async () => {},
        clear: async () => {},
        paste: async () => {},
        copy: async () => {},
        cut: async () => {},
      },
      newPage: async () => {
        throw new Error("Not used by this test");
      },
      close: async () => {},
    }),
  });
  const rpc = new RPCClient(workerTransport, new RPCRouter(runtime));
  const { localBrowser } = createBrowserFactoriesForTest({
    connectCdp: async () => clientTransport as unknown as CDPClient,
  });
  const browser = await localBrowser.connect({ cdpUrl: clientTransport.webSocketDebuggerUrl });
  const stagehand = await Stagehand.create({
    browser,
    ...(decisionModel ? { decisionModel } : {}),
  });
  return {
    runtime,
    messages,
    async close() {
      await stagehand.close();
      await browser.close();
      rpc.close();
    },
  };
}

describe("client decision requests", () => {
  it.each(fixture.results)(
    "round-trips $status through runtime & public SDK configuration",
    async (wireResult) => {
      const result = wireSchema(
        StagehandMethods.decisionChoose.result,
        StagehandMethods.decisionChoose.resultWire,
      ).parse(wireResult);
      const choose = vi.fn<ClientDecisionModel["choose"]>((request, context) => {
        expect(request).toEqual({
          input: input().input,
          instructions: input().instructions,
          choices: input().choices,
        });
        expect(request).not.toHaveProperty("timeoutMs");
        expect(context.requestId).toEqual(expect.any(Number));
        expect(context.signal.aborted).toBe(false);
        expect(context.remainingMs()).toBeGreaterThan(0);
        expect(context.remainingMs()).toBeLessThanOrEqual(1500);
        return result;
      });
      const bridge = await connect({ choose });
      try {
        expect(bridge.messages[0]).toMatchObject({
          method: "stagehand.init",
          params: { decision_model: { source: "client" } },
        });
        expect(JSON.stringify(bridge.messages[0])).not.toContain("choose");
        await expect(bridge.runtime.chooseDecision(input())).resolves.toEqual(result);
        expect(choose).toHaveBeenCalledOnce();
      } finally {
        await bridge.close();
      }
    },
  );

  it("reports missing configuration without dispatching inference", async () => {
    const bridge = await connect();
    try {
      expect(bridge.messages[0]).not.toHaveProperty("params.decision_model");
      await expect(bridge.runtime.chooseDecision(input())).rejects.toBeInstanceOf(
        DecisionModelNotConfiguredError,
      );
    } finally {
      await bridge.close();
    }
    await expect(createStagehandRuntime().chooseDecision(input())).rejects.toBeInstanceOf(
      DecisionModelNotConfiguredError,
    );
  });

  it.each(["invalid answer", "provider failure"])(
    "preserves %s as an error across the connection",
    async (failure) => {
      const bridge = await connect({
        choose() {
          if (failure === "provider failure") throw new Error("provider unavailable");
          return { status: "answered", id: "unknown" };
        },
      });
      try {
        await expect(bridge.runtime.chooseDecision(input())).rejects.toThrow(
          failure === "provider failure" ? "provider unavailable" : "Answered ID must belong",
        );
      } finally {
        await bridge.close();
      }
    },
  );

  it("validates answers in the runtime against the original request", async () => {
    const request = vi.fn(async (params): Promise<DecisionChooseResult> => {
      params.choices[0].id = "injected";
      return { status: "answered", id: "injected" };
    });
    await expect(chooseWithClientDecision(request, input())).rejects.toThrow(
      "Answered ID must belong",
    );
  });
});
