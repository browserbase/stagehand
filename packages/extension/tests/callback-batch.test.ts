import { describe, expect, it, vi } from "vitest";
import type {
  CallbackBatchOptions,
  StagehandRpcRequest,
} from "@browserbasehq/stagehand-protocol/types";
import { assertBridgeAllows } from "../bridgePolicy.js";
import {
  createCallbackBatchController,
  type CallbackBatchExecutor,
  type CallbackBatchFunction,
} from "../callbackBatch.js";
import { inProcessCallbackExecutor } from "./helpers/inProcessCallbackExecutor.js";
import type { HandlerContext, RPCRouter } from "../rpcRouter.js";

// Wraps the real policy check so tests can see which method a bridge call was gated on.
vi.mock("../bridgePolicy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bridgePolicy.js")>();
  return { ...actual, assertBridgeAllows: vi.fn(actual.assertBridgeAllows) };
});

const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
const zeroMetadata = {
  cache: { status: "DISABLED" },
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    inferenceTimeMs: 0,
  },
};

async function runCallbackBatch(
  router: RPCRouter,
  callback: CallbackBatchFunction,
  input: unknown,
  options: CallbackBatchOptions,
) {
  return await createCallbackBatchController(router, inProcessCallbackExecutor).run(
    {
      callbackSource: Function.prototype.toString.call(callback),
      input: input as never,
      options,
    },
    {
      traceContext: { traceparent },
      runtimeAttachments: { callback },
    } as HandlerContext,
  );
}

describe("callback batch runner", () => {
  it.each(["upload", "page script", "context script", "screenshot", "pdf"] as const)(
    "rejects filesystem paths for %s inside a callback even when hosted in Node",
    async (operation) => {
      const router = {
        handle: vi.fn(async (request: StagehandRpcRequest) => {
          if (request.method === "context.active_page")
            return { pageId: "page-1", url: "about:blank" };
          if (request.method === "page.screenshot" || request.method === "page.pdf")
            return { data: "aGVsbG8=" };
          throw new Error(`Unexpected method: ${request.method}`);
        }),
      } as unknown as RPCRouter;
      await expect(
        runCallbackBatch(
          router,
          async ({ page, context }) => {
            switch (operation) {
              case "upload":
                return page.locator("input").nth(1).setInputFiles("example.txt");
              case "page script":
                return page.addInitScript({ path: "init.js" });
              case "context script":
                return context.addInitScript({ path: "init.js" });
              case "screenshot":
                return page.screenshot({ path: "capture.png" });
              case "pdf":
                return page.pdf({ path: "capture.pdf" });
            }
          },
          null,
          { timeout: 1_000 },
        ),
      ).rejects.toThrow("only supported in Node.js");
    },
  );

  it("supports in-memory files, scripts, and captures through the batch browser adapter", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.active_page")
          return { pageId: "page-1", url: "about:blank" };
        if (request.method === "context.pages") return [{ pageId: "page-2", url: "about:blank" }];
        if (request.method === "locator.set_input_files") return { set: true };
        if (
          request.method === "page.add_init_script" ||
          request.method === "context.add_init_script"
        )
          return { ok: true };
        if (request.method === "page.screenshot" || request.method === "page.pdf")
          return { data: "aGVsbG8=" };
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const result = await runCallbackBatch(
      router,
      async ({ context }) => {
        const page = (await context.pages())[0]!;
        await page
          .locator("input")
          .nth(1)
          .setInputFiles([
            { name: "bytes.bin", buffer: new Uint8Array([0, 127, 255]) },
            { name: "hello.txt", buffer: "hello" },
          ]);
        await page.addInitScript({ content: "globalThis.ready = true" });
        await context.addInitScript({ content: "globalThis.ready = true" });
        return {
          screenshot: Array.from(await page.screenshot()),
          pdf: Array.from(await page.pdf()),
        };
      },
      null,
      { timeout: 1_000 },
    );
    expect(result).toEqual({
      value: { screenshot: [104, 101, 108, 108, 111], pdf: [104, 101, 108, 108, 111] },
    });
    expect(
      requests.find((request) => request.method === "locator.set_input_files")?.params,
    ).toEqual({
      pageId: "page-2",
      selector: "input",
      nth: 1,
      files: [
        { name: "bytes.bin", data: "AH//" },
        { name: "hello.txt", data: "aGVsbG8=" },
      ],
    });
  });

  it("rejects callback batches when no isolated run host is set up", async () => {
    const router = {} as RPCRouter;
    await expect(
      createCallbackBatchController(router).run(
        { callbackSource: "async () => undefined", options: { timeout: 1_000 } },
        { runtimeAttachments: { callback: async () => undefined } } as HandlerContext,
      ),
    ).rejects.toThrow("no isolated run host");
  });

  it("hands the executor the callback source, input and options", async () => {
    const router = {} as RPCRouter;
    const executor = vi.fn<CallbackBatchExecutor>(async () => ({ value: "done" }));
    await expect(
      createCallbackBatchController(router, executor).run(
        { callbackSource: "async () => 1", input: { a: 1 }, options: { timeout: 1_000 } },
        {} as HandlerContext,
      ),
    ).resolves.toEqual({ value: "done" });
    expect(executor).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "async () => 1",
        input: { a: 1 },
        options: { timeout: 1_000 },
      }),
      undefined,
    );
  });

  it.each([
    "stagehand.callback_batch",
    "stagehand.init",
    "stagehand.close",
    "browserbase.request",
    "llm.generate",
    "decision.request",
    "context.set_domain_policy",
    "page.on",
    "page.off",
    "page.event",
    "not.a_method",
  ])("does not let a batch call %s through its bridge", async (method) => {
    const handle = vi.fn();
    const router = { handle } as unknown as RPCRouter;
    const executor: CallbackBatchExecutor = async ({ bridge }) => {
      await bridge.request({ jsonrpc: "2.0", id: 1, method, params: {} });
      return {};
    };
    await expect(
      createCallbackBatchController(router, executor).run(
        { callbackSource: "async () => 1", options: { timeout: 1_000 } },
        {} as HandlerContext,
      ),
    ).rejects.toThrow("not available inside callback batches");
    expect(handle).not.toHaveBeenCalled();
  });

  it("routes allowed methods through the bridge", async () => {
    const handle = vi.fn(async () => ({ pageId: "page-1", url: "about:blank" }));
    const router = { handle } as unknown as RPCRouter;
    const executor: CallbackBatchExecutor = async ({ bridge }) => ({
      value: (await bridge.request({
        jsonrpc: "2.0",
        id: 1,
        method: "context.active_page",
        params: {},
      })) as never,
    });
    await expect(
      createCallbackBatchController(router, executor).run(
        { callbackSource: "async () => 1", options: { timeout: 1_000 } },
        {} as HandlerContext,
      ),
    ).resolves.toEqual({ value: { page_id: "page-1", url: "about:blank" } });
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ method: "context.active_page" }));
  });

  it("gates shadow-root evaluation on the page.evaluate policy", async () => {
    const evaluateWithShadowRoots = vi.fn(async () => 3);
    const router = { runtime: { evaluateWithShadowRoots } } as unknown as RPCRouter;
    const executor: CallbackBatchExecutor = async ({ bridge }) => ({
      value: (await bridge.evaluateWithShadowRoots("page-1", "roots => roots.length")) as never,
    });
    const run = () =>
      createCallbackBatchController(router, executor).run(
        { callbackSource: "async () => 1", options: { timeout: 1_000 } },
        {} as HandlerContext,
      );
    const gate = vi.mocked(assertBridgeAllows);
    gate.mockClear();
    await expect(run()).resolves.toEqual({ value: 3 });
    expect(gate).toHaveBeenCalledWith("page.evaluate");
    // Were page.evaluate denied, shadow-root evaluation would be denied with it.
    gate.mockImplementationOnce(() => {
      throw new Error("page.evaluate is not available inside callback batches");
    });
    evaluateWithShadowRoots.mockClear();
    await expect(run()).rejects.toThrow("page.evaluate is not available");
    expect(evaluateWithShadowRoots).not.toHaveBeenCalled();
  });

  it("rejects bridge calls once the batch has finished", async () => {
    const handle = vi.fn(async () => ({ pageId: "page-1", url: "about:blank" }));
    const router = { handle } as unknown as RPCRouter;
    let bridge: Parameters<CallbackBatchExecutor>[0]["bridge"] | undefined;
    await createCallbackBatchController(router, async (job) => {
      bridge = job.bridge;
      return {};
    }).run({ callbackSource: "async () => 1", options: { timeout: 1_000 } }, {} as HandlerContext);
    await expect(
      bridge!.request({ jsonrpc: "2.0", id: 1, method: "context.active_page", params: {} }),
    ).rejects.toThrow("has completed");
    expect(handle).not.toHaveBeenCalled();
  });

  it("requires the runtime callback attachment when running in-process", async () => {
    const router = {} as RPCRouter;
    await expect(
      createCallbackBatchController(router, inProcessCallbackExecutor).run(
        { callbackSource: "async () => undefined", options: { timeout: 1_000 } },
        {} as HandlerContext,
      ),
    ).rejects.toThrow("runtime callback attachment");
  });

  it("runs the shared Page and Locator wrappers through the in-process router", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1", url: "https://example.com" }];
        }
        if (request.method === "context.active_page") {
          return { pageId: "page-1", url: "https://example.com" };
        }
        if (request.method === "locator.click") return { clicked: true };
        if (request.method === "page.title") return "Example";
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const result = await runCallbackBatch(
      router,
      async ({ page }) => {
        await page.locator("button").click();
        return { title: await page.title() };
      },
      null,
      { timeout: 1_000 },
    );

    expect(result).toEqual({ value: { title: "Example" } });
    expect(requests.map((request) => request.method)).toEqual([
      "context.active_page",
      "locator.click",
      "page.title",
    ]);
    expect(requests[1]?.params).toEqual({ pageId: "page-1", selector: "button" });
    expect(requests.every((request) => request.traceparent === traceparent)).toBe(true);
  });

  it("resolves an explicitly selected page without querying the active page", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1" }, { pageId: "page-2", title: "Selected" }];
        }
        if (request.method === "page.title") return "Selected";
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const result = await runCallbackBatch(
      router,
      async ({ page }) => ({ pageId: page.pageId, title: await page.title() }),
      null,
      { pageId: "page-2", timeout: 1_000 },
    );

    expect(result).toEqual({
      value: { pageId: "page-2", title: "Selected" },
    });
    expect(requests.map((request) => request.method)).toEqual(["context.pages", "page.title"]);
  });

  it("represents undefined by omitting the value", async () => {
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        if (request.method === "context.pages") return [{ pageId: "page-1" }];
        if (request.method === "context.active_page") return { pageId: "page-1" };
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    await expect(
      runCallbackBatch(router, async () => undefined, null, { timeout: 1_000 }),
    ).resolves.toEqual({});
  });

  it("rejects operations started after the callback completes", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.active_page") return { pageId: "page-1" };
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    let capturedBatch: Parameters<CallbackBatchFunction>[0] | undefined;

    await runCallbackBatch(
      router,
      async (batch) => {
        capturedBatch = batch;
        return "done";
      },
      null,
      { timeout: 1_000 },
    );

    if (!capturedBatch) throw new Error("missing captured batch context");
    await expect(capturedBatch.page.title()).rejects.toThrow(
      "Stagehand callback batch has completed",
    );
    expect(requests.map((request) => request.method)).toEqual(["context.active_page"]);
  });

  it("enforces the callback timeout in the worker", async () => {
    vi.useFakeTimers();
    try {
      const requests: StagehandRpcRequest[] = [];
      const router = {
        handle: vi.fn(async (request: StagehandRpcRequest) => {
          requests.push(request);
          if (request.method === "context.active_page") return { pageId: "page-1" };
          throw new Error(`Unexpected method: ${request.method}`);
        }),
      } as unknown as RPCRouter;
      let releaseCallback: () => void = () => {};
      const callbackGate = new Promise<void>((resolve) => {
        releaseCallback = resolve;
      });
      let recordLateOperationError: (error: unknown) => void = () => {};
      const lateOperationError = new Promise<unknown>((resolve) => {
        recordLateOperationError = resolve;
      });
      const pending = runCallbackBatch(
        router,
        async (batch) => {
          await callbackGate;
          try {
            await batch.act("click Continue", { page: batch.page });
            recordLateOperationError(undefined);
          } catch (error) {
            recordLateOperationError(error);
          }
        },
        null,
        { timeout: 25 },
      );
      const rejected = expect(pending).rejects.toThrow(
        "Stagehand callback batch timed out after 25ms",
      );

      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      releaseCallback();

      const lateError = await lateOperationError;
      expect(lateError).toBeInstanceOf(Error);
      expect((lateError as Error).message).toBe("Stagehand callback batch timed out after 25ms");
      expect(requests.map((request) => request.method)).toEqual(["context.active_page"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows independent callback batches to run concurrently", async () => {
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        if (request.method === "context.active_page") return { pageId: "page-1" };
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const controller = createCallbackBatchController(router, inProcessCallbackExecutor);
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const first = controller.run(
      { callbackSource: "async () => 'first'", options: { timeout: 1_000 } },
      {
        runtimeAttachments: {
          callback: async () => {
            markFirstStarted?.();
            await firstGate;
            return "first";
          },
        },
      } as HandlerContext,
    );
    await firstStarted;

    await expect(
      controller.run({ callbackSource: "async () => 'second'", options: { timeout: 1_000 } }, {
        runtimeAttachments: { callback: async () => "second" },
      } as HandlerContext),
    ).resolves.toEqual({ value: "second" });
    releaseFirst?.();
    await expect(first).resolves.toEqual({ value: "first" });
  });

  it("does not expose context lifecycle or internals to callbacks", async () => {
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        if (request.method === "context.pages") return [{ pageId: "page-1" }];
        if (request.method === "context.active_page") return { pageId: "page-1" };
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const result = await runCallbackBatch(
      router,
      async ({ context }) => {
        const pages = await context.pages();
        return {
          hasClose: "close" in context,
          close: (context as unknown as { close?: unknown }).close,
          prototype: Object.getPrototypeOf(context),
          constructor: (context as unknown as { constructor?: unknown }).constructor,
          rpcClient: (context as unknown as { rpcClient?: unknown }).rpcClient,
          clipboardRef: (context as unknown as { clipboardRef?: unknown }).clipboardRef,
          pageCount: pages.length,
        };
      },
      null,
      { timeout: 1_000 },
    );

    expect(result).toEqual({
      value: { hasClose: false, prototype: null, pageCount: 1 },
    });
  });

  it("resolves the active page when each default operation runs", async () => {
    const requests: StagehandRpcRequest[] = [];
    let activePageId = "page-1";
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1" }, { pageId: "page-2" }];
        }
        if (request.method === "context.active_page") return { pageId: activePageId };
        if (request.method === "context.set_active_page") {
          activePageId = (request.params as { pageId: string }).pageId;
          return { ok: true };
        }
        if (request.method === "stagehand.act") {
          return {
            data: { success: true, message: "done", actionDescription: "done", actions: [] },
            metadata: zeroMetadata,
          };
        }
        if (request.method === "stagehand.observe") return { data: [], metadata: zeroMetadata };
        if (request.method === "stagehand.extract") {
          return { data: { extraction: "done" }, metadata: zeroMetadata };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;

    await runCallbackBatch(
      router,
      async (stagehand) => {
        const pages = await stagehand.context.pages();
        const nextPage = pages[1];
        if (!nextPage) throw new Error("missing second page");
        await stagehand.context.setActivePage(nextPage);
        await stagehand.act("act");
        await stagehand.observe("observe");
        await stagehand.extract("extract");
      },
      null,
      { timeout: 10_000 },
    );

    const operationRequests = requests.filter((request) => request.method.startsWith("stagehand."));
    expect(
      operationRequests.map((request) => (request.params as { pageId: string }).pageId),
    ).toEqual(["page-2", "page-2", "page-2"]);
  });

  it("keeps AI operation defaults on the active page when the batch selects a page", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1" }, { pageId: "page-2" }];
        }
        if (request.method === "context.active_page") return { pageId: "page-2" };
        if (request.method === "stagehand.act") {
          return {
            data: { success: true, message: "done", actionDescription: "done", actions: [] },
            metadata: zeroMetadata,
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;

    const result = await runCallbackBatch(
      router,
      async (stagehand) => {
        await stagehand.act("act");
        return stagehand.page.pageId;
      },
      null,
      { pageId: "page-1", timeout: 10_000 },
    );

    expect(result).toEqual({ value: "page-1" });
    const actRequest = requests.find((request) => request.method === "stagehand.act");
    expect((actRequest?.params as { pageId: string } | undefined)?.pageId).toBe("page-2");
    expect(requests.filter((request) => request.method === "context.active_page")).toHaveLength(1);
  });

  it("normalizes extract schema and options overloads", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") return [{ pageId: "page-1" }];
        if (request.method === "context.active_page") return { pageId: "page-1" };
        if (request.method === "stagehand.extract") {
          return {
            data: { extraction: "Example" },
            metadata: {
              cache: { status: "DISABLED" },
              usage: {
                inputTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                cachedInputTokens: 0,
                inferenceTimeMs: 0,
              },
            },
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const result = await runCallbackBatch(
      router,
      async (stagehand) => {
        await stagehand.extract("options only", { timeout: 1_000 });
        await stagehand.extract("schema only", { type: "object" });
        await stagehand.extract("schema and options", { type: "object" }, { timeout: 2_000 });
        await stagehand.extract("empty schema", {}, undefined);
        return true;
      },
      null,
      { timeout: 10_000 },
    );

    expect(result).toEqual({ value: true });
    const extractParams = requests
      .filter((request) => request.method === "stagehand.extract")
      .map((request) => request.params as Record<string, unknown>);
    expect(extractParams[0]).toMatchObject({
      instruction: "options only",
      options: { timeout: 1_000 },
    });
    expect(extractParams[0]?.schema).not.toEqual({ timeout: 1_000 });
    expect(extractParams[1]).toMatchObject({
      instruction: "schema only",
      schema: { type: "object" },
    });
    expect(extractParams[2]).toMatchObject({
      instruction: "schema and options",
      schema: { type: "object" },
      options: { timeout: 2_000 },
    });
    expect(extractParams[3]).toMatchObject({
      instruction: "empty schema",
      schema: {},
    });
  });

  it("normalizes and strips per-operation page options", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1" }, { pageId: "page-2" }];
        }
        if (request.method === "context.active_page") return { pageId: "page-1" };
        if (request.method === "stagehand.act") {
          return {
            data: { success: true, message: "done", actionDescription: "done", actions: [] },
            metadata: zeroMetadata,
          };
        }
        if (request.method === "stagehand.observe") return { data: [], metadata: zeroMetadata };
        if (request.method === "stagehand.extract") {
          return { data: { extraction: "done" }, metadata: zeroMetadata };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;
    const result = await runCallbackBatch(
      router,
      async (stagehand) => {
        const pages = await stagehand.context.pages();
        const operationPage = pages[1];
        if (!operationPage) throw new Error("missing second page");
        await stagehand.act("act", {
          page: operationPage,
          locator: operationPage.locator("main"),
          ignoreLocators: [operationPage.locator("nav")],
          timeout: 1_000,
        });
        await stagehand.observe("observe", {
          page: operationPage,
          locator: operationPage.locator("section"),
          timeout: 2_000,
        });
        await stagehand.extract("extract", {
          page: operationPage,
          ignoreLocators: [operationPage.locator(".ad")],
          timeout: 3_000,
        });
        return true;
      },
      null,
      { timeout: 10_000 },
    );

    expect(result).toEqual({ value: true });
    const operationRequests = requests.filter((request) => request.method.startsWith("stagehand."));
    expect(operationRequests.map((request) => request.params)).toEqual([
      {
        pageId: "page-2",
        instruction: "act",
        options: {
          locator: { selector: "main" },
          ignoreLocators: [{ selector: "nav" }],
          timeout: 1_000,
        },
      },
      {
        pageId: "page-2",
        instruction: "observe",
        options: { locator: { selector: "section" }, timeout: 2_000 },
      },
      expect.objectContaining({
        pageId: "page-2",
        instruction: "extract",
        options: { ignoreLocators: [{ selector: ".ad" }], timeout: 3_000 },
      }),
    ]);
  });

  it("serializes observe and extract locators inside callback batches", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1" }, { pageId: "page-2" }];
        }
        if (request.method === "context.active_page") return { pageId: "page-1" };
        if (request.method === "stagehand.observe") return { data: [], metadata: zeroMetadata };
        if (request.method === "stagehand.extract") {
          return { data: { extraction: "done" }, metadata: zeroMetadata };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;

    await runCallbackBatch(
      router,
      async (stagehand) => {
        const pages = await stagehand.context.pages();
        const operationPage = pages[1];
        if (!operationPage) throw new Error("missing second page");

        await stagehand.observe("observe", {
          page: operationPage,
          locator: operationPage.locator("main").nth(2),
          ignoreLocators: [operationPage.locator("nav").nth(1)],
        });
        await stagehand.extract("extract", {
          page: operationPage,
          locator: operationPage.locator("section.content").nth(3),
          ignoreLocators: [operationPage.locator("aside.ads").nth(0)],
        });
      },
      null,
      { timeout: 10_000 },
    );

    const operationRequests = requests.filter((request) => request.method.startsWith("stagehand."));
    expect(operationRequests.map((request) => request.params)).toEqual([
      {
        pageId: "page-2",
        instruction: "observe",
        options: {
          locator: { selector: "main", nth: 2 },
          ignoreLocators: [{ selector: "nav", nth: 1 }],
        },
      },
      expect.objectContaining({
        pageId: "page-2",
        instruction: "extract",
        options: {
          locator: { selector: "section.content", nth: 3 },
          ignoreLocators: [{ selector: "aside.ads", nth: 0 }],
        },
      }),
    ]);
  });

  it("rejects callback-batch observe and extract locators from another page", async () => {
    const requests: StagehandRpcRequest[] = [];
    const router = {
      handle: vi.fn(async (request: StagehandRpcRequest) => {
        requests.push(request);
        if (request.method === "context.pages") {
          return [{ pageId: "page-1" }, { pageId: "page-2" }];
        }
        if (request.method === "context.active_page") return { pageId: "page-1" };
        if (request.method === "stagehand.observe") return { data: [], metadata: zeroMetadata };
        if (request.method === "stagehand.extract") {
          return { data: { extraction: "done" }, metadata: zeroMetadata };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }),
    } as unknown as RPCRouter;

    await expect(
      runCallbackBatch(
        router,
        async (stagehand) => {
          const pages = await stagehand.context.pages();
          const operationPage = pages[0];
          const otherPage = pages[1];
          if (!operationPage || !otherPage) throw new Error("missing pages");

          await stagehand.observe("observe", {
            page: operationPage,
            locator: otherPage.locator("main"),
          });
        },
        null,
        { timeout: 10_000 },
      ),
    ).rejects.toThrow("observe(): locator must belong to the target page");

    await expect(
      runCallbackBatch(
        router,
        async (stagehand) => {
          const pages = await stagehand.context.pages();
          const operationPage = pages[0];
          const otherPage = pages[1];
          if (!operationPage || !otherPage) throw new Error("missing pages");

          await stagehand.extract("extract", {
            page: operationPage,
            ignoreLocators: [otherPage.locator("nav")],
          });
        },
        null,
        { timeout: 10_000 },
      ),
    ).rejects.toThrow("extract(): locator must belong to the target page");

    expect(requests.filter((request) => request.method.startsWith("stagehand."))).toHaveLength(0);
  });
});

describe("callback batch extra HTTP headers", () => {
  // A runtime holding the context's and each page's own headers, as the real one does.
  function headerRouter() {
    let contextHeaders: Record<string, string> = { "x-host": "kept" };
    const pages = new Map<string, Record<string, string>>([["page-1", { "x-page": "kept" }]]);
    const resolvePage = (pageId: string) => {
      if (!pages.has(pageId)) throw new Error(`Stagehand page "${pageId}" was not found`);
      return {};
    };
    const runtime = {
      resolvePage,
      contextExtraHTTPHeaders: () => ({ ...contextHeaders }),
      pageExtraHTTPHeaders: (pageId: string) => (resolvePage(pageId), { ...pages.get(pageId) }),
      contextSetExtraHTTPHeaders: vi.fn(
        async ({ headers }: { headers: Record<string, string> }) => {
          contextHeaders = headers;
          return { ok: true };
        },
      ),
      pageSetExtraHTTPHeaders: vi.fn(
        async ({ pageId, headers }: { pageId: string; headers: Record<string, string> }) => {
          pages.set(pageId, headers);
          return { ok: true };
        },
      ),
    };
    const handle = vi.fn(async (request: StagehandRpcRequest) => {
      const params = request.params as { page_id?: string; headers: Record<string, string> };
      if (request.method === "context.set_extra_http_headers") {
        contextHeaders = params.headers;
      } else if (request.method === "page.set_extra_http_headers") {
        pages.set(params.page_id!, params.headers);
      }
      return { ok: true };
    });
    return {
      router: { handle, runtime } as unknown as RPCRouter,
      runtime,
      pages,
      contextHeaders: () => contextHeaders,
    };
  }

  const setContextHeaders = (headers: Record<string, string>) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "context.set_extra_http_headers",
    params: { headers },
  });
  const setPageHeaders = (pageId: string, headers: Record<string, string>) => ({
    jsonrpc: "2.0",
    id: 2,
    method: "page.set_extra_http_headers",
    params: { page_id: pageId, headers },
  });
  const run = (router: RPCRouter, executor: CallbackBatchExecutor, timeout = 1_000) =>
    createCallbackBatchController(router, executor).run(
      { callbackSource: "async () => 1", options: { timeout } },
      {} as HandlerContext,
    );

  it("lets a batch set headers, then puts the previous ones back when it ends", async () => {
    const fake = headerRouter();
    let seenDuringBatch: Record<string, string> | undefined;
    await run(fake.router, async ({ bridge }) => {
      await bridge.request(setContextHeaders({ "x-batch": "1" }));
      await bridge.request(setContextHeaders({ "x-batch": "2" }));
      await bridge.request(setPageHeaders("page-1", { "x-batch-page": "1" }));
      seenDuringBatch = fake.contextHeaders();
      return {};
    });
    expect(seenDuringBatch).toEqual({ "x-batch": "2" });
    expect(fake.contextHeaders()).toEqual({ "x-host": "kept" });
    expect(fake.pages.get("page-1")).toEqual({ "x-page": "kept" });
    // Each layer is put back once, to what it held before the batch's first change.
    expect(fake.runtime.contextSetExtraHTTPHeaders).toHaveBeenCalledTimes(1);
    expect(fake.runtime.pageSetExtraHTTPHeaders).toHaveBeenCalledTimes(1);
  });

  it("restores nothing for a batch that leaves headers alone", async () => {
    const fake = headerRouter();
    await run(fake.router, async () => ({}));
    expect(fake.runtime.contextSetExtraHTTPHeaders).not.toHaveBeenCalled();
    expect(fake.runtime.pageSetExtraHTTPHeaders).not.toHaveBeenCalled();
  });

  it("restores headers after a batch that fails", async () => {
    const fake = headerRouter();
    await expect(
      run(fake.router, async ({ bridge }) => {
        await bridge.request(setContextHeaders({ "x-batch": "1" }));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(fake.contextHeaders()).toEqual({ "x-host": "kept" });
  });

  it("waits for a header call still running when the batch times out", async () => {
    const fake = headerRouter();
    let finishCall!: () => void;
    fake.router.handle = vi.fn(async (request: StagehandRpcRequest) => {
      await new Promise<void>((resolve) => (finishCall = resolve));
      return fake.runtime.contextSetExtraHTTPHeaders({
        headers: (request.params as { headers: Record<string, string> }).headers,
      });
    }) as RPCRouter["handle"];
    const result = run(
      fake.router,
      async ({ bridge }) => {
        void bridge.request(setContextHeaders({ "x-batch": "late" })).catch(() => {});
        return await new Promise<never>(() => {});
      },
      20,
    );
    const rejected = expect(result).rejects.toThrow("timed out");
    await new Promise((resolve) => setTimeout(resolve, 40));
    // The late call lands after the timeout; the restore must still come after it.
    finishCall();
    await rejected;
    expect(fake.contextHeaders()).toEqual({ "x-host": "kept" });
  });

  // Makes header calls on `hungMethod` wait for the returned `finish`, then apply as usual.
  function hangCalls(fake: ReturnType<typeof headerRouter>, hungMethod: string) {
    const handle = fake.router.handle.bind(fake.router);
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    fake.router.handle = vi.fn(async (request: StagehandRpcRequest) => {
      if (request.method === hungMethod) await finished;
      return handle(request);
    }) as RPCRouter["handle"];
    return finish;
  }

  it("does not let a hung header call hold back the timeout, and restores once it lands", async () => {
    vi.useFakeTimers();
    try {
      const fake = headerRouter();
      const finishCall = hangCalls(fake, "context.set_extra_http_headers");
      let outcome: unknown;
      run(
        fake.router,
        async ({ bridge }) => {
          void bridge.request(setContextHeaders({ "x-batch": "late" })).catch(() => {});
          return await new Promise<never>(() => {});
        },
        20,
      ).catch((error: unknown) => (outcome = error));
      // The batch's timeout, then the bounded wait for its header cleanup.
      await vi.advanceTimersByTimeAsync(20 + 1_000);
      expect(outcome).toEqual(new Error("Stagehand callback batch timed out after 20ms"));
      // The call lands after the batch returned; the cleanup still puts the original back.
      finishCall();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.contextHeaders()).toEqual({ "x-host": "kept" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the context's headers without waiting for a hung page call", async () => {
    vi.useFakeTimers();
    try {
      const fake = headerRouter();
      const finishCall = hangCalls(fake, "page.set_extra_http_headers");
      let done = false;
      void run(fake.router, async ({ bridge }) => {
        await bridge.request(setContextHeaders({ "x-batch": "1" }));
        void bridge.request(setPageHeaders("page-1", { "x-batch-page": "1" })).catch(() => {});
        return {};
      }).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.contextHeaders()).toEqual({ "x-host": "kept" });
      // The page's restore is still waiting on its call, up to the bound.
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(done).toBe(true);
      finishCall();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.pages.get("page-1")).toEqual({ "x-page": "kept" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["the first batch ends first", ["a", "b"]],
    ["the second batch ends first", ["b", "a"]],
  ] as const)(
    "restores the original headers when overlapping batches end and %s",
    async (_, order) => {
      const fake = headerRouter();
      const release: Record<string, () => void> = {};
      const started: Record<string, Promise<void>> = {};
      const batch = (name: "a" | "b") => {
        let markStarted!: () => void;
        started[name] = new Promise<void>((resolve) => (markStarted = resolve));
        return run(fake.router, async ({ bridge }) => {
          await bridge.request(setContextHeaders({ [`x-${name}`]: "1" }));
          markStarted();
          await new Promise<void>((resolve) => (release[name] = resolve));
          return {};
        });
      };
      const runs = { a: batch("a") } as Record<string, Promise<unknown>>;
      await started.a;
      runs.b = batch("b");
      await started.b;
      const [first, second] = order;
      release[first]!();
      await runs[first];
      // The other batch is still running, so its headers stay.
      expect(fake.contextHeaders()).toEqual({ "x-b": "1" });
      release[second]!();
      await runs[second];
      expect(fake.contextHeaders()).toEqual({ "x-host": "kept" });
    },
  );

  it("skips a page that closed during the batch", async () => {
    const fake = headerRouter();
    await run(fake.router, async ({ bridge }) => {
      await bridge.request(setPageHeaders("page-1", { "x-batch-page": "1" }));
      fake.pages.delete("page-1");
      return {};
    });
    expect(fake.runtime.pageSetExtraHTTPHeaders).not.toHaveBeenCalled();
  });
});
