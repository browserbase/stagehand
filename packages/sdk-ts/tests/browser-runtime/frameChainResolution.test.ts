/// <reference types="chrome" />
import { RPCRouter } from "../../../extension/rpcRouter.js";
import { createStagehandRuntime } from "../../../extension/runtime.js";

import { trace } from "@opentelemetry/api";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LocatorChain,
  RoleSelectorQuery,
  LocatorQueryStep,
  StagehandRpcRequest,
} from "@browserbasehq/stagehand-protocol/types";
import type { ElementChainResolution } from "../../../extension/dom/locatorScripts/resolveElementChain.js";
import type { CDPSessionLike } from "../../../extension/understudy/cdp.js";
import { StagehandLogger } from "../../../extension/logger.js";
import { browserWebSocketFactory } from "../../../extension/understudy/browserWebSocketTransport.js";
import { BrowserContext } from "../../../extension/understudy/context.js";
import type { ElementChainTarget } from "../../../extension/understudy/elementChainResolver.js";
import { FrameChainResolver } from "../../../extension/understudy/frameChainResolver.js";
import type { Page } from "../../../extension/understudy/page.js";
import { Progress } from "../../../extension/understudy/progress.js";
import { launchLocalBrowser } from "../../src/browser/localBrowser.js";
import { startFixtureServer, type FixtureServer } from "../integration/_support.js";

const query = (kind: "css" | "xpath" | "text" | "textMatch", value: string): LocatorQueryStep => ({
  type: "query",
  selector: { kind, value },
});
const css = (value: string) => query("css", value);

describe("iframe chain resolution in Chrome", () => {
  let chrome: Awaited<ReturnType<typeof launchLocalBrowser>> | undefined;
  let context: BrowserContext | undefined;
  let fixture: FixtureServer;
  let page: Page;
  let resolver: FrameChainResolver;

  beforeAll(async () => {
    fixture = await startFixtureServer({
      "/": '<!doctype html><body><button id="outside">Outside</button><div id="ordinary"></div></body>',
      "/child": `<!doctype html><body><section><button id="save" onclick="this.dataset.clicked = 'yes'">Save</button></section>
        <div id="open"></div><div id="closed"></div><script>
        for (const mode of ['open', 'closed']) {
          document.getElementById(mode).attachShadow({mode}).innerHTML = '<button id="' + mode + '-save">Shadow save</button>';
        }
      </script></body>`,
      "/empty": "<!doctype html><body></body>",
      "/nested": () => {
        const url = new URL("/child", fixture.url);
        url.hostname = "grandchild.test";
        return `<!doctype html><iframe id="inner" src="${url.href}"></iframe>`;
      },
    });
    chrome = await launchLocalBrowser({
      headless: true,
      args: [
        "--host-resolver-rules=MAP child.test 127.0.0.1,MAP grandchild.test 127.0.0.1",
        "--site-per-process",
        "--no-proxy-server",
      ],
    });
    const version = (await fetch(`${chrome.cdpUrl}/json/version`).then((response) =>
      response.json(),
    )) as { webSocketDebuggerUrl: string };
    context = await BrowserContext.create(version.webSocketDebuggerUrl, {
      websocketFactory: browserWebSocketFactory,
      blankPageUrl: "about:blank",
      fallbackLocatorScriptSource: await readFile(
        new URL("../../../extension/dist/content-script.js", import.meta.url),
        "utf8",
      ),
      chromeTabs: {
        activeTargetId: async () => undefined,
        targetIdForTabId: async () => undefined,
        tabIdForTargetId: async () => undefined,
        activateTarget: async () => {},
      },
      logger: new StagehandLogger(
        { tracer: trace.getTracer("frame-chain-test") },
        () => {},
        undefined,
        "off",
      ),
    });
    await context.conn.send("Extensions.loadUnpacked", {
      path: fileURLToPath(new URL("../../../extension/dist", import.meta.url)),
    });
    page = context.pages()[0]!;
  }, 60_000);

  afterAll(async () => {
    try {
      await context?.close();
    } finally {
      try {
        await chrome?.close();
      } finally {
        await fixture?.close();
      }
    }
  });

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    await page.goto(fixture.url);
    resolver = new FrameChainResolver(page);
  });

  async function addFrame(path = "/child", crossOrigin = false, id = "outer") {
    const url = new URL(path, fixture.url);
    if (crossOrigin) url.hostname = "child.test";
    await page.evaluate(
      ({ src, id }) =>
        new Promise<void>((resolve) => {
          const frame = document.createElement("iframe");
          frame.id = id;
          frame.onload = () => resolve();
          frame.src = src;
          document.body.append(frame);
        }),
      { src: url.href, id },
    );
  }

  async function resolve(
    steps: LocatorChain["steps"],
    mode: "all" | "count" | ElementChainResolution = "all",
  ) {
    const progress = new Progress("test frame chain", 10_000);
    try {
      return await resolver.resolve(
        { steps },
        typeof mode === "string" ? { mode } : mode,
        progress,
      );
    } finally {
      progress.dispose();
    }
  }

  async function targets(steps: LocatorChain["steps"]) {
    const result = await resolve(steps);
    if (result.mode === "count") throw new Error("Expected targets");
    return result.targets;
  }

  async function ids(matches: ElementChainTarget[]) {
    return Promise.all(
      matches.map(async (target) => {
        const { node } = await target.session.send<{ node: { attributes: string[] } }>(
          "DOM.describeNode",
          { backendNodeId: target.backendNodeId },
        );
        return node.attributes[node.attributes.indexOf("id") + 1];
      }),
    );
  }

  it("targets the iframe element until another query enters its document", async () => {
    await addFrame();
    const [frame] = await targets([css("iframe")]);
    expect(await ids([frame])).toEqual(["outer"]);
    expect(frame.frameId).toBe(page.mainFrame().frameId);
    expect(await ids(await targets([css("button")]))).toEqual(["outside"]);
    const child = await targets([css("iframe"), css("section"), css("button")]);
    expect(await ids(child)).toEqual(["save"]);
    expect(child[0].frameId).not.toBe(frame.frameId);
    expect(child[0].session).toBe(frame.session);
  });

  it.each([
    query("css", "section button"),
    query("xpath", "//section/button"),
    query("text", "Save"),
  ])("uses the $selector.kind engine inside the child document", async (selector) => {
    await addFrame();
    const matches = await targets([css("iframe"), selector]);
    expect(await ids(matches)).toEqual(
      selector.selector.kind === "text" ? ["save", "open-save", "closed-save"] : ["save"],
    );
  });

  it.each([false, true])(
    "enters open & closed shadow roots inside a child (cross-origin: %s)",
    async (crossOrigin) => {
      await addFrame("/child", crossOrigin);
      expect(
        await ids(await targets([css("iframe"), css("#open, #closed"), css("button")])),
      ).toEqual(["open-save", "closed-save"]);
    },
  );

  it("enters nested same-origin documents one query at a time", async () => {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const outer = document.createElement("iframe");
          outer.onload = () => resolve();
          outer.srcdoc = '<iframe srcdoc="<button id=deep>Deep</button>"></iframe>';
          document.body.append(outer);
        }),
    );
    expect(await ids(await targets([css("iframe"), css("iframe"), css("button")]))).toEqual([
      "deep",
    ]);
  });

  it("resolves explicit frame hops & rejects an ordinary element as their source", async () => {
    await addFrame();
    expect(
      await ids(
        await targets([css("iframe"), { type: "frame", selector: css("section button").selector }]),
      ),
    ).toEqual(["save"]);
    await expect(
      targets([css("#ordinary"), { type: "frame", selector: css("button").selector }]),
    ).rejects.toThrow("Explicit frame hop requires an iframe or frame element");
    expect(
      await targets([css(".missing"), { type: "frame", selector: css("button").selector }]),
    ).toEqual([]);
  });

  it("retains every matched frame & stops at empty child results", async () => {
    await addFrame("/child", false, "first");
    await addFrame("/child", true, "second");
    expect(await resolve([css("iframe"), css("section button")], "count")).toEqual({
      mode: "count",
      count: 2,
    });
    expect(await ids(await targets([css("iframe"), css("section button")]))).toEqual([
      "save",
      "save",
    ]);
    await addFrame("/empty", false, "empty");
    expect(await targets([css("#empty"), css("button"), css("#outside")])).toEqual([]);
  });

  it.each(["/child", "/nested"])(
    "uses the owning OOPIF session & acts on the exact target (%s)",
    async (path) => {
      await addFrame(path, true);
      const steps: LocatorChain["steps"] =
        path === "/nested"
          ? [
              css("#outer"),
              { type: "frame", selector: css("#inner").selector },
              { type: "frame", selector: css("#save").selector },
            ]
          : [css("#outer"), css("#save")];
      const [target] = await targets(steps);
      expect(target.session).not.toBe(page.mainSession);
      expect(page.getSessionForFrame(target.frameId)).toBe(target.session);
      expect(await ids([target])).toEqual(["save"]);
      const frame = page.frameForId(target.frameId);
      const send = target.session.send.bind(target.session);
      let inserted = false;
      vi.spyOn(target.session, "send").mockImplementation(async (method, params) => {
        if (
          !inserted &&
          method === "DOM.resolveNode" &&
          (params as { backendNodeId?: number }).backendNodeId === target.backendNodeId
        ) {
          inserted = true;
          await frame.evaluate(() => {
            const duplicate = document.createElement("button");
            duplicate.id = "save";
            duplicate.textContent = "Wrong button";
            document.body.prepend(duplicate);
          });
        }
        return send(method, params);
      });
      await wireClient()("locator.click", { chain: { steps } });
      expect(inserted).toBe(true);
      expect(
        await frame.evaluate(() =>
          Array.from(
            document.querySelectorAll("#save"),
            (element) => (element as HTMLElement).dataset.clicked ?? "no",
          ),
        ),
      ).toEqual(["no", "yes"]);
    },
  );
  function wireClient() {
    const runtime = createStagehandRuntime();
    runtime.registerPage(page);
    const router = new RPCRouter(runtime);
    return (method: string, params: Record<string, unknown>) =>
      router.route(
        {
          jsonrpc: "2.0",
          id: 1,
          method,
          params: { page_id: page.pageId, ...params },
        } as StagehandRpcRequest,
        { logger: page.logger, telemetryScope: Symbol("chain-test") },
      );
  }

  it("routes fill, type, selection & file upload options to exact chain targets", async () => {
    await page.evaluate(() => {
      document.body.innerHTML =
        '<section><input id="text"><select><option value="a">A</option><option value="b">B</option></select><input type="file"></section>';
    });
    const send = wireClient();
    const field = (selector: string) => ({ steps: [css("section"), css(selector)] });
    await send("locator.fill", {
      chain: field("#text"),
      value: "hello",
      options: { timeout: 5000 },
    });
    expect(await send("locator.input_value", { chain: field("#text") })).toBe("hello");
    await send("locator.type", { chain: field("#text"), text: "!", options: { delay: 1 } });
    expect(await send("locator.input_value", { chain: field("#text") })).toBe("hello!");
    expect(await send("locator.select_option", { chain: field("select"), values: ["b"] })).toEqual([
      "b",
    ]);
    await send("locator.set_input_files", {
      chain: field("[type=file]"),
      files: [{ name: "hello.txt", data: "aGVsbG8=" }],
    });
    expect(
      await page.evaluate(
        () => document.querySelector<HTMLInputElement>("[type=file]")!.files![0].name,
      ),
    ).toBe("hello.txt");
  });

  it("masks all chain targets in their owning documents & cleans the overlays", async () => {
    await mixedScopes();
    const [target] = await targets([css("iframe"), css("#save")]);
    const child = page.frameForId(target.frameId);
    const send = page.mainSession.send.bind(page.mainSession);
    let masksAtCapture: number[] | undefined;
    vi.spyOn(page.mainSession, "send").mockImplementation(async (method, params) => {
      if (method === "Page.captureScreenshot") {
        const count = () => document.querySelectorAll("[data-stagehand-mask]").length;
        masksAtCapture = [await page.evaluate(count), await child.evaluate(count)];
      }
      return send(method, params);
    });
    const result = (await wireClient()("page.screenshot", {
      options: {
        mask: [{ page_id: page.pageId, chain: { steps: [css(".scope"), css("button")] } }],
      },
    })) as { data: string };
    expect(result.data.length).toBeGreaterThan(0);
    expect(masksAtCapture).toEqual([2, 3]);
    expect(
      await page.evaluate(() => document.querySelectorAll("[data-stagehand-mask]").length),
    ).toBe(0);
    expect(
      await child.evaluate(() => document.querySelectorAll("[data-stagehand-mask]").length),
    ).toBe(0);
  });

  it("scopes snapshots to the exact chain target & excludes all requested matches", async () => {
    await addFrame("/child", true);
    const operation = new Progress("chain snapshot", 10_000);
    const chain: LocatorChain = { steps: [css("iframe"), css("section")] };
    try {
      const scoped = await page.captureSnapshot({ focusLocator: { chain } }, operation);
      expect(scoped.combinedTree).toContain("Save");
      expect(scoped.combinedTree).not.toContain("Outside");
      expect(scoped.combinedTree).not.toContain("Shadow save");
      expect(
        Object.values(scoped.combinedXpathMap).some((path) => path.includes("/iframe[1]/html[1]")),
      ).toBe(true);
      const excluded = await page.captureSnapshot(
        { ignoreLocators: [{ chain: { steps: [css("iframe"), css("button")] } }] },
        operation,
      );
      expect(excluded.combinedTree).toContain("Outside");
      expect(excluded.combinedTree).not.toContain("Save");
      expect(excluded.combinedTree).not.toContain("Shadow save");
      await expect(
        page.captureSnapshot({ focusLocator: { chain: { steps: [css(".missing")] } } }, operation),
      ).rejects.toThrow("scope did not match");
    } finally {
      operation.dispose();
    }
  });

  async function mixedScopes() {
    await page.evaluate(() => {
      document.body.innerHTML = '<section class="scope"><button id="a">Save</button></section>';
    });
    await addFrame("/child", true);
    await page.evaluate(() => {
      document.querySelector("iframe")!.className = "scope";
      document.body.insertAdjacentHTML(
        "beforeend",
        '<section class="scope"><button id="b">Save</button></section>',
      );
    });
  }

  it("preserves mixed-document scope order in all, count, first & nth modes", async () => {
    await mixedScopes();
    const steps: LocatorChain["steps"] = [css(".scope"), css("button")];
    const all = await targets(steps);
    expect(await ids(all)).toEqual(["a", "save", "open-save", "closed-save", "b"]);
    expect(await resolve(steps, "count")).toEqual({ mode: "count", count: 5 });
    for (const index of [0, 1, 4, 5]) {
      const selected = await resolve(steps, { mode: "selected", index });
      expect(selected).toEqual({ mode: "selected", targets: all.slice(index, index + 1) });
    }
    expect(await ids(await targets([...steps, { type: "nth", index: 4 }]))).toEqual(["b"]);
    expect(
      await ids(await targets([css(".scope"), { type: "nth", index: 1 }, css("#save")])),
    ).toEqual(["save"]);
    expect(await targets([css(".scope"), { type: "nth", index: 9 }, css("button")])).toEqual([]);
  });

  it("preserves filtered order across documents in all, count & selected modes", async () => {
    await mixedScopes();
    const steps: LocatorChain["steps"] = [
      css(".scope"),
      css("button"),
      { type: "filter", hasText: "save", hasNotText: "shadow" },
    ];
    const all = await targets(steps);
    expect(await ids(all)).toEqual(["a", "save", "b"]);
    expect(await resolve(steps, "count")).toEqual({ mode: "count", count: 3 });
    expect(await resolve(steps, { mode: "selected", index: 1 })).toEqual({
      mode: "selected",
      targets: [all[1]],
    });
    expect(await ids(await targets([...steps, { type: "nth", index: 2 }]))).toEqual(["b"]);
    expect(await targets([...steps, { type: "nth", index: 3 }])).toEqual([]);
    expect(await ids(await targets([css(".scope, body"), css("button"), steps[2]!]))).toEqual([
      "a",
      "b",
      "save",
    ]);
  });

  it("deduplicates overlapping scopes by document identity before selecting positions", async () => {
    await mixedScopes();
    await page.evaluate(() => {
      document.body.insertAdjacentHTML(
        "beforeend",
        '<section class="scope"><div class="scope"><button id="same">Save</button><button id="same">Save</button></div></section>',
      );
    });
    const steps: LocatorChain["steps"] = [css(".scope, body"), css("button")];
    const all = await targets(steps);
    expect(await ids(all)).toEqual(["a", "b", "same", "same", "save", "open-save", "closed-save"]);
    expect(all[2].backendNodeId).not.toBe(all[3].backendNodeId);
    expect(await ids(await targets([...steps, { type: "nth", index: 4 }]))).toEqual(["save"]);
  });

  function recordTraffic() {
    const calls: {
      session: CDPSessionLike;
      method: string;
      params?: Record<string, unknown>;
      result?: unknown;
    }[] = [];
    // Observe the connection so sessions attached after recording starts are included.
    const send = page.conn._sendViaSession.bind(page.conn);
    const spy = vi
      .spyOn(page.conn, "_sendViaSession")
      .mockImplementation(async (sessionId, method, params) => {
        const session = page.getSessionById(sessionId);
        if (!session) return send(sessionId, method, params);
        const call: (typeof calls)[number] = {
          session,
          method,
          params: params as Record<string, unknown>,
        };
        calls.push(call);
        const result = await send(sessionId, method, params);
        call.result = result;
        return result;
      });
    return { calls, stop: () => spy.mockRestore() };
  }

  it.each([
    query("css", "button"),
    query("text", "Save"),
    query("xpath", ".//button"),
    query("textMatch", "Save"),
  ])(
    "batches $selector.kind scopes at 500 & 1,000 matches per document",
    async (selector) => {
      await mixedScopes();
      const [childTarget] = await targets([css("iframe"), css("#save")]);
      const child = page.frameForId(childTarget.frameId);
      for (const size of [500, 1000]) {
        await page.evaluate((size) => {
          for (const [side, section] of Array.from(
            document.querySelectorAll("section"),
          ).entries()) {
            section.innerHTML = Array.from(
              { length: size / 2 },
              (_, i) =>
                '<div class="card"><button id="main-' +
                ((side * size) / 2 + i) +
                '">Save</button></div>',
            ).join("");
          }
        }, size);
        await child.evaluate((size) => {
          document.body.innerHTML = Array.from(
            { length: size },
            (_, i) => '<div class="card"><button id="child-' + i + '">Save</button></div>',
          ).join("");
        }, size);
        const steps: LocatorChain["steps"] = [css(".card, iframe"), selector];
        for (const mode of [
          { mode: "count" },
          { mode: "selected", index: 0 },
          { mode: "selected", index: 2 * size - 1 },
          { mode: "all" },
        ] satisfies ElementChainResolution[]) {
          const traffic = recordTraffic();
          let result;
          try {
            result = await resolve(steps, mode);
          } finally {
            traffic.stop();
          }
          const queries = traffic.calls.filter((call) =>
            String(call.params?.functionDeclaration).includes("this.query("),
          );
          expect(queries).toHaveLength(3);
          expect(traffic.calls.filter((call) => call.method === "DOM.describeNode")).toHaveLength(
            1 + (mode.mode === "count" ? 0 : mode.mode === "all" ? 2 * size : 1),
          );
          if (result.mode === "count") expect(result.count).toBe(2 * size);
          else if (mode.mode === "selected")
            expect(await ids(result.targets)).toEqual([
              mode.index === 0 ? "main-0" : "main-" + (size - 1),
            ]);
          else
            expect(await ids(result.targets)).toEqual([
              ...Array.from({ length: size / 2 }, (_, i) => "main-" + i),
              ...Array.from({ length: size }, (_, i) => "child-" + i),
              ...Array.from({ length: size / 2 }, (_, i) => "main-" + (size / 2 + i)),
            ]);
        }
      }
    },
    30_000,
  );

  it("batches text filters at 500 & 1,000 candidates per document", async () => {
    await mixedScopes();
    const [childTarget] = await targets([css("iframe"), css("#save")]);
    const child = page.frameForId(childTarget.frameId);
    for (const size of [500, 1000]) {
      await page.evaluate((size) => {
        for (const [side, section] of Array.from(document.querySelectorAll("section")).entries()) {
          section.innerHTML = Array.from(
            { length: size / 2 },
            (_, i) =>
              '<div class="card">Billing <button id="main-' +
              ((side * size) / 2 + i) +
              '">' +
              (i % 2 ? "Archived" : "Pay") +
              "</button></div>",
          ).join("");
        }
      }, size);
      await child.evaluate((size) => {
        document.body.innerHTML = Array.from(
          { length: size },
          (_, i) =>
            '<div class="card">Billing <button id="child-' +
            i +
            '">' +
            (i % 2 ? "Archived" : "Pay") +
            "</button></div>",
        ).join("");
      }, size);
      const steps: LocatorChain["steps"] = [
        css(".scope"),
        css(".card"),
        { type: "filter", hasText: "Billing", hasNotText: "Archived" },
        css("button"),
      ];
      for (const mode of [
        { mode: "count" },
        { mode: "selected", index: size / 4 },
      ] satisfies ElementChainResolution[]) {
        const traffic = recordTraffic();
        let result;
        try {
          result = await resolve(steps, mode);
        } finally {
          traffic.stop();
        }
        const filters = traffic.calls.filter((call) =>
          String(call.params?.functionDeclaration).includes("this.filter("),
        );
        expect(filters).toHaveLength(2);
        for (const call of filters) {
          expect((call.params!.arguments as { value: unknown }[])[1].value).toHaveLength(size);
          expect((call.result as { result: { value: unknown } }).result.value).toHaveLength(
            size / 2,
          );
        }
        expect(
          traffic.calls.filter((call) =>
            String(call.params?.functionDeclaration).includes("this.query("),
          ),
        ).toHaveLength(5);
        expect(traffic.calls.filter(({ method }) => method === "DOM.describeNode")).toHaveLength(
          mode.mode === "count" ? 1 : 2,
        );
        expect(
          traffic.calls.filter(({ method }) => method === "Runtime.releaseObjectGroup"),
        ).toHaveLength(2);
        expect(
          traffic.calls.filter(({ method }) => method === "Runtime.releaseObject"),
        ).toHaveLength(0);
        if (result.mode === "count") expect(result.count).toBe(size);
        else expect(await ids(result.targets)).toEqual(["child-0"]);
      }
    }
  }, 30_000);

  it("releases temporary objects in every session while consumer handles stay usable", async () => {
    const steps: LocatorChain["steps"] = [css(".scope"), css("button")];
    const traffic = recordTraffic();
    let matches: ElementChainTarget[];
    try {
      // Start recording before the child session exists to cover late iframe attachment.
      await mixedScopes();
      matches = await targets(steps);
    } finally {
      traffic.stop();
    }
    const sessions = new Set(matches.map((target) => target.session));
    expect(sessions.size).toBe(2);
    for (const session of sessions) {
      expect(
        traffic.calls.filter(
          (call) => call.session === session && call.method === "Runtime.releaseObjectGroup",
        ),
      ).toHaveLength(1);
    }
    for (const call of traffic.calls) {
      const response = call.result as { result?: { objectId?: string } } | undefined;
      if (!call.params?.objectGroup || !response?.result?.objectId) continue;
      await expect(
        call.session.send("Runtime.callFunctionOn", {
          objectId: response.result.objectId,
          functionDeclaration: "function() { return true; }",
        }),
      ).rejects.toThrow();
    }
    const target = matches[1];
    const { object } = await target.session.send<{ object: { objectId: string } }>(
      "DOM.resolveNode",
      { backendNodeId: target.backendNodeId },
    );
    try {
      await resolve(steps, "count");
      const result = await target.session.send<{ result: { value: string } }>(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          functionDeclaration: "function() { return this.id; }",
          returnByValue: true,
        },
      );
      expect(result.result.value).toBe("save");
    } finally {
      await target.session.send("Runtime.releaseObject", { objectId: object.objectId });
    }
  });

  it("rejects an iframe removed after matching but before entry", async () => {
    await addFrame();
    const send = page.mainSession.send.bind(page.mainSession);
    let removed = false;
    vi.spyOn(page.mainSession, "send").mockImplementation(async (method, params) => {
      const result = await send(method, params);
      if (
        !removed &&
        method === "Runtime.callFunctionOn" &&
        String((params as { functionDeclaration?: string }).functionDeclaration).includes(
          "this.query(",
        )
      ) {
        removed = true;
        await page.evaluate(() => document.querySelector("iframe")!.remove());
      }
      return result;
    });
    await expect(targets([css("iframe"), css("button")])).rejects.toThrow(
      "Chain iframe detached before entry",
    );
  });

  it.each(["detach", "navigate"])(
    "rejects %s during a child query & cleans both sessions",
    async (change) => {
      await addFrame("/child", true);
      const [target] = await targets([css("iframe"), css("#save")]);
      const send = target.session.send.bind(target.session);
      let changed = false;
      const releases: string[] = [];
      const parentSend = page.mainSession.send.bind(page.mainSession);
      vi.spyOn(page.mainSession, "send").mockImplementation(async (method, params) => {
        if (method === "Runtime.releaseObjectGroup") releases.push("main");
        return parentSend(method, params);
      });
      vi.spyOn(target.session, "send").mockImplementation(async (method, params) => {
        if (method === "Runtime.releaseObjectGroup") releases.push("child");
        const result = await send(method, params);
        if (
          !changed &&
          method === "Runtime.callFunctionOn" &&
          String((params as { functionDeclaration?: string }).functionDeclaration).includes(
            "this.query(",
          )
        ) {
          changed = true;
          if (change === "detach") {
            await page.evaluate(() => document.querySelector("iframe")!.remove());
            await expect.poll(() => page.registry.frames.has(target.frameId)).toBe(false);
          } else {
            const oldLoader = page.registry.frames.get(target.frameId)?.lastSeen?.loaderId;
            await page.evaluate(
              (url) =>
                new Promise<void>((resolve) => {
                  const iframe = document.querySelector("iframe")!;
                  iframe.onload = () => resolve();
                  iframe.src = url;
                }),
              new URL("/child", fixture.url).href,
            );
            await expect
              .poll(() => page.registry.frames.get(target.frameId)?.lastSeen?.loaderId)
              .not.toBe(oldLoader);
          }
        }
        return result;
      });
      await expect(targets([css("iframe"), css("#save")])).rejects.toThrow(
        /Chain frame (detached|changed)/,
      );
      expect(releases).toEqual(expect.arrayContaining(["main", "child"]));
    },
  );
  describe("role chains", () => {
    const role = (
      value: RoleSelectorQuery["value"],
      options: Omit<RoleSelectorQuery, "kind" | "value"> = {},
    ): LocatorQueryStep => ({
      type: "query",
      selector: { kind: "role", value, ...options },
    });

    it.each(["comment", "mark", "suggestion"] as const)(
      "resolves scoped %s roles",
      async (value) => {
        await page.evaluate((value) => {
          document.body.innerHTML =
            `<section id="scope"><div id="target" role="${value}"><span role="deletion">Old</span><span role="insertion">New</span></div></section>` +
            `<div role="${value}">Outside</div>`;
        }, value);
        expect(await ids(await targets([css("#scope"), role(value)]))).toEqual(["target"]);
      },
    );

    it("preserves DOM scope/order despite AX ownership & supports later queries & indices", async () => {
      await page.evaluate(() => {
        document.body.innerHTML =
          '<span id="label" hidden>Save</span>' +
          '<section class="scope" role="group" aria-label="Editor"><button id="a" aria-owns="outside" aria-labelledby="label"><span id="inner">Save</span></button>' +
          '<div class="scope"><button id="b">Save</button></div></section><button id="outside">Save</button>';
        document.body.setAttribute("aria-owns", "outside a");
      });
      expect(await ids(await targets([role("button")]))).toEqual(["a", "b", "outside"]);
      expect(await ids(await targets([css(".scope"), role("button")]))).toEqual(["a", "b"]);
      expect(await resolve([css("#a"), role("button")], "count")).toEqual({
        mode: "count",
        count: 0,
      });
      expect(
        await ids(
          await targets([
            role("group", { name: "Editor" }),
            role("button", { name: "Save", exact: true }),
            { type: "nth", index: 0 },
            css("span"),
          ]),
        ),
      ).toEqual(["inner"]);
      expect(
        await ids(await targets([css(".scope"), role("button"), { type: "nth", index: 1 }])),
      ).toEqual(["b"]);
      expect(await resolve([role("button"), { type: "nth", index: 99 }], "count")).toEqual({
        mode: "count",
        count: 0,
      });
    });

    it.each(["open", "closed"] as const)("keeps CSS ordering across %s roots", async (mode) => {
      await page.evaluate((mode) => {
        document.body.innerHTML = '<div id="host"></div><button id="light">Light</button>';
        document.getElementById("host")!.attachShadow({ mode }).innerHTML =
          '<button id="shadow">Shadow</button>';
      }, mode);
      for (const selector of [css("button"), role("button")]) {
        expect(await ids(await targets([selector]))).toEqual(["light", "shadow"]);
        expect(await ids(await targets([selector, { type: "nth", index: 1 }]))).toEqual(["shadow"]);
      }
    });

    it.each([
      {
        property: "checked",
        html: '<input type="checkbox">',
        query: role("checkbox", { checked: false }),
        value: true,
        count: 0,
      },
      {
        property: "indeterminate",
        html: '<input type="checkbox">',
        query: role("checkbox", { checked: false }),
        value: true,
        count: 0,
      },
      {
        property: "selected",
        html: "<select multiple><option>Item</option></select>",
        query: role("option", { selected: false }),
        value: true,
        count: 0,
      },
      {
        property: "value",
        html: '<input type="button" value="Before">',
        query: role("button", { name: "Before" }),
        value: "After",
        count: 0,
      },
      {
        property: "value",
        html: "<textarea>Before</textarea>",
        query: role("textbox"),
        value: "After",
        count: 1,
      },
    ])(
      "reads current native $property on each query for $html",
      async ({ property, html, query, value, count }) => {
        await page.evaluate((html) => {
          document.body.innerHTML = '<div id="host"></div>';
          const root = document.getElementById("host")!.attachShadow({ mode: "closed" });
          root.innerHTML = html;
          (globalThis as unknown as { control: Element }).control =
            root.querySelector("input,textarea,option")!;
        }, html);
        expect(await resolve([query], "count")).toEqual({ mode: "count", count: 1 });
        await page.evaluate(
          ({ property, value }) => {
            const { control } = globalThis as unknown as { control: Element };
            Reflect.set(control, property, value);
          },
          { property, value },
        );
        expect(await resolve([query], "count")).toEqual({ mode: "count", count });
      },
    );

    it("restarts the prefix if its scope detaches before role capture", async () => {
      await page.evaluate(() => {
        document.body.innerHTML = '<section class="scope"><button id="old">Save</button></section>';
      });
      const session = page.mainFrame().session;
      const send = session.send.bind(session);
      let captures = 0;
      vi.spyOn(session, "send").mockImplementation(async (method, params) => {
        if (
          method === "Runtime.callFunctionOn" &&
          String((params as { functionDeclaration?: string }).functionDeclaration).includes(
            "this.roleCandidates(",
          ) &&
          ++captures === 1
        ) {
          await page.evaluate(() => {
            document.querySelector(".scope")!.outerHTML =
              '<section class="scope"><button id="new">Save</button></section>';
          });
        }
        return send(method, params);
      });
      expect(await ids(await targets([css(".scope"), role("button")]))).toEqual(["new"]);
      expect(captures).toBe(2);
    });

    it.each([false, true])(
      "keeps child documents separate & enters same/cross-origin frames: %s",
      async (crossOrigin) => {
        await addFrame("/child", crossOrigin);
        expect(await ids(await targets([role("button")]))).toEqual(["outside"]);
        expect(await ids(await targets([css("iframe"), role("button", { name: "save" })]))).toEqual(
          ["save", "open-save", "closed-save"],
        );
        expect(
          await ids(
            await targets([
              css("iframe"),
              { type: "frame", selector: { kind: "role", value: "button", name: "Shadow save" } },
            ]),
          ),
        ).toEqual(["open-save", "closed-save"]);
        expect(await ids(await targets([css("iframe"), css("#closed"), role("button")]))).toEqual([
          "closed-save",
        ]);
      },
    );

    it("interleaves documents & preserves all/count/selected result contracts", async () => {
      await mixedScopes();
      const steps: LocatorChain["steps"] = [css(".scope"), role("button")];
      expect(await ids(await targets(steps))).toEqual([
        "a",
        "save",
        "open-save",
        "closed-save",
        "b",
      ]);
      expect(await resolve(steps, "count")).toEqual({ mode: "count", count: 5 });
      const selected = await resolve(steps, { mode: "selected", index: 4 });
      if (selected.mode === "count") throw new Error("Expected selected target");
      expect(await ids(selected.targets)).toEqual(["b"]);
    });

    it("matches native states & names through the role selector schema", async () => {
      await page.evaluate(() => {
        document.body.innerHTML =
          '<input id="checked" type="checkbox" checked aria-label=" Ready ">' +
          '<button id="disabled" disabled>Save</button><button hidden>Save</button>' +
          '<img id="image" alt="Diagram"><h3 id="heading">Report</h3>' +
          '<div role="listbox"><div role="option" aria-checked="true" id="option">Item</div></div>' +
          '<div role="tree"><div role="treeitem" aria-checked="mixed" id="treeitem">Branch</div></div>' +
          '<div role="grid"><div role="row"><div role="columnheader" aria-selected="true" id="header">Column</div></div></div>';
      });
      expect(
        await ids(await targets([role("checkbox", { checked: true, name: "ready" })])),
      ).toEqual(["checked"]);
      expect(
        await ids(await targets([role("button", { disabled: true, name: "Save", exact: true })])),
      ).toEqual(["disabled"]);
      expect(await ids(await targets([role("img", { name: "Diagram" })]))).toEqual(["image"]);
      expect(await ids(await targets([role("heading", { level: 3 })]))).toEqual(["heading"]);
      expect(await ids(await targets([role("option", { checked: true })]))).toEqual(["option"]);
      expect(await ids(await targets([role("treeitem", { checked: "mixed" })]))).toEqual([
        "treeitem",
      ]);
      expect(await ids(await targets([role("columnheader", { selected: true })]))).toEqual([
        "header",
      ]);
    });

    it("reads changed prefixes, external labels, & roles on fresh queries", async () => {
      await page.evaluate(() => {
        document.body.innerHTML =
          '<span id="label" hidden>Before</span><section class="scope"><button id="old" aria-labelledby="label"></button></section>' +
          '<section id="new"><div id="new-target" role="link" aria-labelledby="label"></div></section>';
      });
      expect(await ids(await targets([css(".scope"), role("button", { name: "Before" })]))).toEqual(
        ["old"],
      );
      await page.evaluate(() => {
        document.querySelector(".scope")!.classList.remove("scope");
        document.getElementById("new")!.className = "scope";
        document.getElementById("label")!.textContent = "After";
        document.getElementById("new-target")!.setAttribute("role", "button");
      });
      expect(await ids(await targets([css(".scope"), role("button", { name: "After" })]))).toEqual([
        "new-target",
      ]);
      expect(await resolve([css(".scope"), role("button", { name: "Before" })], "count")).toEqual({
        mode: "count",
        count: 0,
      });
    });

    it.each(["open", "closed"] as const)(
      "reads changed names & newly attached %s roots on fresh queries",
      async (mode) => {
        await page.evaluate((mode) => {
          document.body.innerHTML = '<div id="host"></div><div id="new-host"></div>';
          const root = document.getElementById("host")!.attachShadow({ mode });
          root.innerHTML = '<button id="shadow">Before</button>';
          (globalThis as unknown as { mutateRoot: () => void }).mutateRoot = () => {
            root.querySelector("button")!.textContent = "After";
            document.getElementById("new-host")!.attachShadow({ mode }).innerHTML =
              '<button id="added">After</button>';
          };
        }, mode);
        expect(await ids(await targets([role("button", { name: "Before" })]))).toEqual(["shadow"]);
        await page.evaluate("globalThis.mutateRoot()");
        expect(await ids(await targets([role("button", { name: "After" })]))).toEqual([
          "shadow",
          "added",
        ]);
        expect(await resolve([role("button", { name: "Before" })], "count")).toEqual({
          mode: "count",
          count: 0,
        });
      },
    );

    it.each(["until-deadline", "none"] as const)(
      "resolves during unrelated animation with readiness retries %s",
      async (readinessRetries) => {
        resolver = new FrameChainResolver(page, page.mainFrame(), { readinessRetries });
        await page.evaluate(() => {
          document.body.innerHTML =
            '<section class="scope"><button id="save">Save</button></section><div id="animated"></div>';
          const state = { ticks: 0, frame: 0 };
          (globalThis as unknown as { animation: typeof state }).animation = state;
          const element = document.getElementById("animated")!;
          const tick = () => {
            element.style.transform = `translateX(${++state.ticks % 100}px)`;
            state.frame = requestAnimationFrame(tick);
          };
          tick();
        });
        const session = page.mainFrame().session;
        const send = session.send.bind(session);
        let queries = 0;
        let mutationsDuringQuery = 0;
        vi.spyOn(session, "send").mockImplementation(async (method, params) => {
          const result = await send(method, params);
          if (method === "Accessibility.queryAXTree") {
            queries++;
            mutationsDuringQuery += await page.evaluate(async () => {
              const { animation } = globalThis as unknown as { animation: { ticks: number } };
              const before = animation.ticks;
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              );
              return animation.ticks - before;
            });
          }
          return result;
        });
        try {
          expect(
            await ids(await targets([css(".scope"), role("button", { name: "Save" })])),
          ).toEqual(["save"]);
          expect(mutationsDuringQuery).toBeGreaterThan(0);
          expect(queries).toBe(1);
        } finally {
          await page.evaluate(() => {
            const { animation } = globalThis as unknown as { animation: { frame: number } };
            cancelAnimationFrame(animation.frame);
          });
        }
      },
    );

    it("releases captured handles after an AX failure", async () => {
      const session = page.mainFrame().session;
      const send = session.send.bind(session);
      const handles: string[] = [];
      vi.spyOn(session, "send").mockImplementation(async (method, params) => {
        if (method === "Accessibility.queryAXTree") throw new Error("test AX failure");
        const result = await send(method, params);
        const objectId = (result as { result?: { objectId?: string } }).result?.objectId;
        if ((params as { objectGroup?: string })?.objectGroup && objectId) handles.push(objectId);
        return result;
      });
      await expect(resolve([role("button")], "count")).rejects.toThrow("test AX failure");
      expect(handles.length).toBeGreaterThan(1);
      for (const objectId of handles) {
        await expect(
          send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: "function() { return true; }",
          }),
        ).rejects.toThrow();
      }
    });

    it.each(["button", "img"] as const)(
      "keeps %s query call counts constant at 500 & 1,000 scopes, including role-to-CSS chains",
      async (queryRole) => {
        const callCounts: number[] = [];
        const payloadSizes: number[] = [];
        for (const size of [500, 1000]) {
          await page.evaluate(
            ({ size, queryRole }) => {
              document.body.innerHTML = Array.from(
                { length: size },
                (_, i) =>
                  `<section class="card"><div role="${queryRole}" aria-label="Save"><span id="label-${i}">Save</span></div></section>`,
              ).join("");
            },
            { size, queryRole },
          );
          const traffic = recordTraffic();
          try {
            expect(
              await resolve(
                [css(".card"), role(queryRole, { name: "Save" }), css("span")],
                "count",
              ),
            ).toEqual({ mode: "count", count: size });
          } finally {
            traffic.stop();
          }
          const queryCalls = traffic.calls.filter(({ method }) =>
            ["Runtime.callFunctionOn", "Accessibility.queryAXTree"].includes(method),
          );
          callCounts.push(queryCalls.length);
          expect(
            traffic.calls.filter(({ method }) => method === "Accessibility.queryAXTree"),
          ).toHaveLength(queryRole === "img" ? 2 : 1);
          expect(
            traffic.calls.some(({ method }) =>
              ["DOM.resolveNode", "DOM.describeNode", "Runtime.getProperties"].includes(method),
            ),
          ).toBe(false);
          payloadSizes.push(JSON.stringify(queryCalls.map(({ result }) => result)).length);
        }
        expect(callCounts[0]).toBe(callCounts[1]);
        expect(callCounts[0]).toBeLessThanOrEqual(queryRole === "img" ? 7 : 6);
        expect(payloadSizes[1]).toBeGreaterThan(payloadSizes[0]);
      },
    );
  });
});
