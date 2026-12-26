import type {
  DecisionChoiceQuestion,
  DecisionRequestParams,
  DecisionRequestResult,
} from "@browserbasehq/stagehand-protocol/types";
import { STAGEHAND_PROTOCOL_VERSION } from "@browserbasehq/stagehand-protocol/schemas";
import type { z } from "zod/v4";
import type { RPCMethod } from "@browserbasehq/stagehand-protocol/json-rpc/schemas";
import { trace } from "@opentelemetry/api";
import * as browserApi from "@browserbasehq/stagehand-browser-api/page";
import type { StagehandCommandClient } from "@browserbasehq/stagehand-browser-api/commandClient";
import { encodeWireValue } from "@browserbasehq/stagehand-protocol/json-rpc/wire-casing";
import { StagehandRpcRequestSchema } from "@browserbasehq/stagehand-protocol/schema-registry";
import { createStagehandRuntime } from "../../../extension/runtime.js";
import { RPCRouter } from "../../../extension/rpcRouter.js";
import type { LocatorChain } from "@browserbasehq/stagehand-protocol/types";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StagehandLogger } from "../../../extension/logger.js";
import {
  decideWithClientDecision,
  type ClientDecisionRequest,
} from "../../../extension/clients/decisionClient.js";
import {
  queryAnnotatedPageContentCandidates,
  type ApcCandidateResult,
  type ApcLocatorOperation,
} from "../../../extension/understudy/annotatedPageContent/query.js";
import type { ApcScope } from "../../../extension/understudy/annotatedPageContent/scopes.js";
import { browserWebSocketFactory } from "../../../extension/understudy/browserWebSocketTransport.js";
import { BrowserContext } from "../../../extension/understudy/context.js";
import type { ElementChainTarget } from "../../../extension/understudy/elementChainResolver.js";
import { FrameChainResolver } from "../../../extension/understudy/frameChainResolver.js";
import type { Page } from "../../../extension/understudy/page.js";
import { runWithProgress } from "../../../extension/understudy/progress.js";
import {
  PromptTargetResolver,
  type PromptDecision,
  type PromptTargetRequest,
  type PromptTargetResult,
} from "../../../extension/understudy/promptTargetResolver.js";
import { withPromptAmbiguityGuard, type DecisionCallback } from "../../src/index.js";
import { launchLocalBrowser } from "../../src/browser/localBrowser.js";
import { startFixtureServer, type FixtureServer } from "../integration/_support.js";
import {
  candidatePage,
  controlsPage,
  childPage,
  dropdownsPage,
  editablePage,
  iconsPage,
  fieldsetPage,
  modalPage,
  shadowPage,
  styledControlsPage,
  tallPage,
  togglesPage,
} from "./fixtures/apcCandidates.js";

describe("scoped APC candidates in Chrome", () => {
  let chrome: Awaited<ReturnType<typeof launchLocalBrowser>> | undefined;
  let context: BrowserContext | undefined;
  let fixture: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    const url = (path: string, hostname?: string) => {
      const value = new URL(path, fixture.url);
      if (hostname) value.hostname = hostname;
      return value.href;
    };
    fixture = await startFixtureServer({
      "/": candidatePage,
      "/controls": controlsPage,
      "/fieldset": fieldsetPage,
      "/editable": editablePage,
      "/styled": styledControlsPage,
      "/dropdowns": dropdownsPage,
      "/modal": modalPage,
      "/toggles": togglesPage,
      "/tall": tallPage,
      "/framed-tall": () =>
        `<!doctype html><iframe id="tall-frame" src="${url("/tall")}" style="width:400px;height:300px"></iframe>`,
      "/icons": iconsPage,
      "/child": childPage,
      "/slow-child": async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return childPage;
      },
      "/half-parsed-child": `<!doctype html><p>Loading</p><script src="/slow-script"></script>
        <div id="pay">${childPage}</div>`,
      "/slow-script": async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return { body: "", headers: { "content-type": "text/javascript" } };
      },
      "/text": "<!doctype html><p>Nothing to press</p>",
      "/text-with-slow-image": '<!doctype html><p>Nothing to press</p><img src="/slow-image">',
      "/slow-image": async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        return { status: 404, body: "" };
      },
      "/siblings": (request) => {
        const count = Number(new URL(request.url!, fixture.url).searchParams.get("count"));
        return `<!doctype html><button id="main-button" onclick="document.body.dataset.clicked='main'">Main action</button>${Array.from(
          { length: count },
          (_, index) => `<iframe id="frame-${index}" src="${url("/child")}"></iframe>`,
        ).join("")}`;
      },
      "/shadows": shadowPage,
      "/nested": () =>
        `${childPage}<iframe id="inner-frame" src="${url("/child", "grandchild.test")}"></iframe>`,
      "/frames": () => `<!doctype html><button id="main-button">Main action</button>
        <iframe id="same-a" src="${url("/child")}"></iframe>
        <iframe id="same-b" src="${url("/child")}"></iframe>
        <iframe id="cross" src="${url("/nested", "child.test")}"></iframe>`,
    });
    chrome = await launchLocalBrowser(
      {
        headless: true,
        args: [
          "--host-resolver-rules=MAP child.test 127.0.0.1,MAP grandchild.test 127.0.0.1",
          "--site-per-process",
          "--no-proxy-server",
        ],
      },
      AbortSignal.timeout(60_000),
    );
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
        { tracer: trace.getTracer("apc-candidates-test") },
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

  beforeEach(async () => {
    await page.goto(fixture.url);
  });
  afterEach(() => vi.restoreAllMocks());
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

  const documentScope = (frameId = page.mainFrameId()): ApcScope => ({ type: "document", frameId });
  const elementScope = (target: ElementChainTarget): ApcScope => ({ type: "element", target });
  const frameScope = ({ isFrame: _, contentFrameId, ...target }: ElementChainTarget): ApcScope => ({
    type: "frame",
    target,
    frameId: contentFrameId!,
  });
  const query = (scopes: ApcScope[], operation: ApcLocatorOperation = "click") =>
    runWithProgress({ name: "query APC candidates", timeout: 10_000 }, (progress) =>
      queryAnnotatedPageContentCandidates(page, { scopes, operation }, progress),
    );

  async function target(
    selector: string | LocatorChain,
    frameId = page.mainFrameId(),
  ): Promise<ElementChainTarget> {
    const result = await runWithProgress(
      { name: "resolve test scope", timeout: 10_000 },
      (progress) =>
        new FrameChainResolver(page, page.frameForId(frameId)).resolve(
          typeof selector === "string"
            ? { steps: [{ type: "query", selector: { kind: "css", value: selector } }] }
            : selector,
          { mode: "all" },
          progress,
        ),
    );
    if (result.mode === "count") throw new Error("Expected resolved scope targets");
    expect(result.targets).toHaveLength(1);
    return result.targets[0]!;
  }

  async function ids(result: ApcCandidateResult): Promise<string[]> {
    const markers = [...result.tree.matchAll(/^\s*\[(\d+)\]/gm)].map((match) => match[1]);
    expect(markers.sort()).toEqual(result.candidates.map((candidate) => candidate.id).sort());
    expect(new Set(markers).size).toBe(markers.length);
    const values: string[] = [];
    for (const candidate of result.candidates) {
      const target = result.targetsById.get(candidate.id)!;
      const { node } = await target.session.send<{
        node: { nodeType: number; attributes?: string[] };
      }>("DOM.describeNode", { backendNodeId: target.backendNodeId });
      const attributes = new Map<string, string>();
      for (let i = 0; i < (node.attributes?.length ?? 0); i += 2)
        attributes.set(node.attributes![i]!, node.attributes![i + 1]!);
      expect(node.nodeType).toBe(1);
      values.push(attributes.get("id") ?? "");
    }
    return values;
  }

  async function callTarget(target: ElementChainTarget, functionDeclaration: string) {
    const { object } = await target.session.send<{ object: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId: target.backendNodeId },
    );
    expect(object.objectId).toBeDefined();
    try {
      const response = await target.session.send<{
        result: { value?: unknown };
        exceptionDetails?: unknown;
      }>("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration,
        returnByValue: true,
      });
      expect(response.exceptionDetails).toBeUndefined();
      return response.result.value;
    } finally {
      await target.session.send("Runtime.releaseObject", { objectId: object.objectId });
    }
  }

  function choiceQuestion(
    request: Omit<DecisionRequestParams, "remainingTimeoutMs">,
  ): DecisionChoiceQuestion {
    const question = request.questions.target!;
    if (question.type !== "choice") throw new Error("Expected choice question");
    return question;
  }

  /** Answers what was asked: a lone candidate is asked only whether it matches. */
  function answering(
    request: Omit<DecisionRequestParams, "remainingTimeoutMs">,
    choose: (ids: string[]) => string,
    probability: number,
  ): DecisionRequestResult {
    const target = request.questions.target;
    return {
      answers: {
        ...(target?.type === "choice"
          ? { target: { type: "choice" as const, choice: choose(Object.keys(target.criteria)) } }
          : {}),
        match: { type: "boolean", probability },
      },
    };
  }

  function choiceFromTree(request: Parameters<PromptDecision>[0], text: string): string {
    const matches = request.state[0]!.text.split("\n").filter(
      (line) => line.includes(text) && /^\s*\[\d+\]/.test(line),
    );
    expect(matches).toHaveLength(1);
    const id = matches[0]!.match(/^\s*\[(\d+)\]/)![1]!;
    expect(choiceQuestion(request).criteria).toHaveProperty(id, null);
    return id;
  }

  it("captures once, preserves scope order & dedupes overlapping live targets", async () => {
    const a = await target("#a");
    const b = await target("#b");
    const inner = await target("#inner");
    const capture = vi.spyOn(page, "captureAnnotatedPageContent");
    const result = await query([elementScope(b), elementScope(a), elementScope(inner)]);
    expect(capture).toHaveBeenCalledOnce();
    expect(await ids(result)).toEqual(["third", "first", "second"]);
    expect(new Set(result.candidates.map((candidate) => candidate.id)).size).toBe(3);
    const profile = result.tree.indexOf("Profile settings");
    const billing = result.tree.indexOf("Billing settings");
    expect(profile).toBeGreaterThanOrEqual(0);
    expect(billing).toBeGreaterThan(profile);
    for (const candidate of result.candidates.slice(1)) {
      const marker = result.tree.indexOf(`[${candidate.id}]`);
      expect(marker).toBeGreaterThan(profile);
      expect(marker).toBeLessThan(billing);
    }
    expect(result.tree.indexOf(`[${result.candidates[0]!.id}]`)).toBeGreaterThan(billing);
    expect(result.tree).not.toContain("Outside");
    const first = result.targetsById.get(result.candidates[1]!.id)!;
    await callTarget(first, "function() { this.click(); }");
    expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("first");
  });

  it("keeps empty scopes empty & excludes an element scope's root", async () => {
    const button = await target("#first");
    const capture = vi.spyOn(page, "captureAnnotatedPageContent");
    expect((await query([])).candidates).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
    const empty = await query([elementScope(button)]);
    expect(empty.candidates).toEqual([]);
    expect(empty.tree).toBe("");
    expect(await ids(await query([documentScope()]))).toEqual([
      "first",
      "second",
      "third",
      "outside",
    ]);
  });

  it.each(["open", "closed"] as const)(
    "includes %s shadow descendants, nested roots & slotted controls",
    async (mode) => {
      await page.goto(new URL("/shadows", fixture.url).href);
      const host = await target(`#${mode}`);
      const result = await query([elementScope(host)]);
      expect((await ids(result)).sort()).toEqual(
        [`${mode}-button`, `${mode}-nested`, `${mode}-slotted`].sort(),
      );
      expect(result.tree).not.toContain("Outside");
      expect(result.tree).toContain("Shadow action");
      expect(result.tree).toContain("Nested action");
      expect(result.tree).toContain("Slotted action");
      expect(result.candidates.every((candidate) => candidate.description.includes("action"))).toBe(
        true,
      );
    },
  );

  it("maps identical URLs to distinct frames & requires explicit entry into nested OOPIFs", async () => {
    await page.goto(new URL("/frames", fixture.url).href, { waitUntil: "load" });
    const sameA = await target("#same-a");
    const sameB = await target("#same-b");
    const cross = await target("#cross");
    const main = await query([documentScope()]);
    expect(await ids(main)).toEqual(["main-button"]);
    expect(main.tree).not.toContain("Child action");
    expect((await query([elementScope(cross)])).candidates).toEqual([]);

    const a = await query([frameScope(sameA)]);
    const b = await query([frameScope(sameB)]);
    const outer = await query([frameScope(cross)]);
    for (const result of [a, b, outer]) {
      expect(await ids(result)).toEqual(["child-button"]);
      expect(result.tree).not.toContain("Main action");
    }
    const [aTarget, bTarget, outerTarget] = [a, b, outer].map(
      (result) => [...result.targetsById.values()][0]!,
    );
    expect(aTarget.frameId).not.toBe(bTarget.frameId);
    expect(aTarget.session).toBe(page.mainSession);
    expect(bTarget.session).toBe(page.mainSession);
    expect(outerTarget.session).not.toBe(page.mainSession);
    const inner = await target("#inner-frame", outerTarget.frameId);
    const nested = await query([frameScope(inner)]);
    expect(await ids(nested)).toEqual(["child-button"]);
    const nestedTarget = [...nested.targetsById.values()][0]!;
    expect(nestedTarget.session).not.toBe(outerTarget.session);
    await callTarget(nestedTarget, "function() { this.click(); }");
    expect(
      await page.frameForId(nestedTarget.frameId).evaluate(() => document.body.dataset.clicked),
    ).toBe("yes");
  });

  it("filters controls by the requested action & does not expose redacted values", async () => {
    await page.goto(new URL("/controls", fixture.url).href);
    const controls = elementScope(await target("#controls"));
    const fill = await query([controls], "fill");
    // Filled password fields stay targets; only their values are withheld.
    expect(await ids(fill)).toEqual(["email", "password", "revealed"]);
    expect(fill.tree).toMatch(/\[\d+\] input_password: "Password" \[name="password"\]$/m);
    const click = await query([controls]);
    // A readonly input can be clicked, but not filled.
    expect(await ids(click)).toEqual([
      "email",
      "readonly",
      "password",
      "revealed",
      "single",
      "multiple",
      "upload",
    ]);
    expect(JSON.stringify([fill.candidates, click.candidates])).not.toContain("secret-");
    expect(fill.tree + click.tree).not.toContain("secret-");
    expect(fill.tree).not.toMatch(/Fixed|Basic|Pro|Closed|Blue/);

    const selects = await query([controls], "selectOption");
    expect(await ids(selects)).toEqual(["single", "multiple"]);
    // Some Chrome versions omit option disabled state from APC.
    expect(selects.candidates[0]!.description).toMatch(/^  option: "Pro" \[value="pro"\]$/m);
    expect(selects.candidates[0]!.description).toMatch(
      /^  option: "Closed" \[value="closed"(?:; disabled)?\]$/m,
    );
    expect(
      await callTarget(
        [...selects.targetsById.values()][0]!,
        'function() { this.value="pro"; return this.value; }',
      ),
    ).toBe("pro");

    const scrolling = await query([elementScope(await target("#scroll-scope"))], "scrollTo");
    expect(await ids(scrolling)).toEqual(["scroller"]);
    expect(
      await callTarget(
        [...scrolling.targetsById.values()][0]!,
        "function() { this.scrollTop=100; return this.scrollTop; }",
      ),
    ).toBeGreaterThan(0);
  });

  it("offers controls inside a fieldset & keeps their labels as context", async () => {
    await page.goto(new URL("/fieldset", fixture.url).href);
    const click = await query([documentScope()]);
    expect(await ids(click)).toEqual(["city", "fast", "country", "apply", "help"]);
    expect(click.tree).toMatch(/\[\d+\] anchor: "Help"$/m);
    expect(click.tree).not.toContain("/child");
    expect(click.tree.match(/Help/g)).toHaveLength(1);
    expect(await ids(await query([documentScope()], "fill"))).toEqual(["city"]);
    const selects = await query([documentScope()], "selectOption");
    expect(await ids(selects)).toEqual(["country"]);
    expect(selects.tree).toContain("Shipping");
    expect(selects.tree).toMatch(/\[\d+\] select_one: "Country"/);
    expect(selects.tree).toContain('option: "Canada" [value="ca"');
  });

  it("leaves contenteditable & aria-hidden text out of another target's context", async () => {
    await page.goto(new URL("/editable", fixture.url).href);
    const selects = await query([documentScope()], "selectOption");
    expect(await ids(selects)).toEqual(["folder"]);
    expect(selects.tree).toContain("Compose");
    expect(selects.tree).not.toContain("SECRET");
    expect(selects.tree).not.toContain("bold");
    expect(selects.tree).toContain("VISIBLE-NOTE");
    expect(selects.tree).not.toContain("ARIA-HIDDEN-NOTE");
    const fill = await query([documentScope()], "fill");
    expect((await ids(fill))[0]).toBe("draft");
    expect(fill.tree).toContain("DRAFT-SECRET");
    expect(fill.tree).not.toContain("LOCKED-SECRET");
  });

  it("does not offer text fields behind an open modal for filling or typing", async () => {
    await page.goto(new URL("/modal", fixture.url).href);
    const scope = [documentScope()];
    for (const operation of ["fill", "type", "click"] as const)
      expect(await ids(await query(scope, operation))).toEqual(["in-dialog"]);
  });

  it("keeps selecting & uploading for controls a pointer cannot reach", async () => {
    await page.goto(new URL("/styled", fixture.url).href);
    const scope = [documentScope()];
    // Clicking needs a reachable position; readonly inputs are reachable & often open a picker.
    expect(await ids(await query(scope))).toEqual(["newsletter", "readonly-picker"]);
    // An unreachable text field looks the same as one behind a modal, so it is not offered.
    expect((await query(scope, "fill")).candidates).toEqual([]);
    expect(await ids(await query(scope, "selectOption"))).toEqual(["off-select"]);
    const uploads = await query(scope, "setInputFiles");
    expect(await ids(uploads)).toEqual(["off-file"]);
    expect(uploads.tree).toMatch(/\[\d+\] input_file: "Resume" \[name=""\]$/m);
    expect(uploads.tree).not.toContain("disabled");
  });

  it("prints a few options of a long dropdown & keeps a short one whole", async () => {
    await page.goto(new URL("/dropdowns", fixture.url).href);
    const result = await query([documentScope()], "selectOption");
    expect(await ids(result)).toEqual(["board", "license"]);
    const options = result.tree.split("\n").filter((line) => /^\s*(option|…)/u.test(line));
    expect(options.map((line) => line.trim())).toEqual([
      'option: "Accountancy" [value="a"; selected]',
      'option: "Acupuncture" [value="b"]',
      'option: "Architects" [value="c"]',
      'option: "License 1" [value="1"]',
      'option: "License 2" [value="2"]',
      'option: "License 3" [value="3"]',
      'option: "License 4" [value="4"]',
      'option: "License 5" [value="5"]',
      'option: "License 200" [value="200"; selected]',
      "… 294 more options",
    ]);
  });

  it("makes a document that scrolls a scroll target, for a whole-document scope only", async () => {
    await page.goto(new URL("/tall", fixture.url).href);
    const whole = await query([documentScope()], "scrollTo");
    expect(await ids(whole)).toEqual(["doc", "panel"]);
    expect(whole.tree).toMatch(/^\[1\] page \[scrollable\]$/m);
    expect(
      await callTarget(
        [...whole.targetsById.values()][0]!,
        "function() { return this === document.scrollingElement; }",
      ),
    ).toBe(true);
    expect(await ids(await query([elementScope(await target("#wrap"))], "scrollTo"))).toEqual([
      "panel",
    ]);
    expect((await query([documentScope()], "hover")).tree).not.toContain("page [scrollable]");

    await page.goto(new URL("/child", fixture.url).href);
    expect((await query([documentScope()], "scrollTo")).candidates).toEqual([]);

    await page.goto(new URL("/framed-tall", fixture.url).href);
    expect((await query([documentScope()], "scrollTo")).candidates).toEqual([]);
    const framed = await query([frameScope(await target("#tall-frame"))], "scrollTo");
    expect(await ids(framed)).toEqual(["doc", "panel"]);
  });

  it("makes the label of a checkbox or radio a pointer cannot reach the click target", async () => {
    await page.goto(new URL("/toggles", fixture.url).href);
    const result = await query([documentScope()]);
    expect(await ids(result)).toEqual([
      "terms",
      "news",
      "basic",
      "pro",
      "clipped-input",
      "dark",
      "large",
      "beta",
      "signed-in",
      "card",
      "xl",
    ]);
    expect(
      result.tree
        .split("\n")
        .filter((line) => /\[\d+\]/.test(line))
        .map((line) => line.trim()),
    ).toEqual([
      expect.stringMatching(/^\[1\] input_checkbox: ".* Accept the terms" \[name=""; unchecked\]$/),
      '[2] input_checkbox: "Send me news" [name=""; checked]',
      '[3] input_radio: "Basic plan" [name="plan"; checked]',
      '[4] input_radio: "Pro plan" [name="plan"; unchecked]',
      '[5] input_checkbox: "Remember me" [name=""; unchecked]',
      '[6] input_checkbox: "Dark mode" [name=""; unchecked]',
      '[7] input_radio: "Large size" [name="size"; unchecked]',
      '[8] input_checkbox: "Beta features" [name=""; unchecked]',
      '[9] input_checkbox: "Keep me signed in" [name=""; unchecked]',
      expect.stringMatching(/^\[10\] /),
      '[11] input_radio: "Extra large size" [name="size"; unchecked]',
    ]);
    expect(result.tree.match(/Extra large size/g)).toHaveLength(1);
    expect(result.tree.match(/Accept the terms/g)).toHaveLength(1);
    for (const operation of ["fill", "hover", "selectOption", "setInputFiles"] as const)
      expect((await query([documentScope()], operation)).candidates).toEqual([]);
  });

  it("leaves a hidden checkbox's label behind an open modal alone", async () => {
    await page.goto(new URL("/modal", fixture.url).href);
    expect(await ids(await query([documentScope()]))).not.toContain("background-terms");
  });

  it("keeps an icon button's long label, & uses real visible text over one", async () => {
    await page.goto(new URL("/icons", fixture.url).href);
    const result = await query([documentScope()]);
    expect(await ids(result)).toEqual(["info", "named"]);
    const lines = result.tree.split("\n").filter((line) => /\[\d+\]/.test(line));
    expect(lines[0]).toMatch(
      /^\s*\[1\] button_button: "Show product details for the wireless keyboard, including/,
    );
    expect(lines[1]).toMatch(/^\s*\[2\] anchor: "Wireless keyboard"$/);
  });

  it("offers captured file controls while leaving omitted hidden inputs undiscovered", async () => {
    await page.goto(new URL("/controls", fixture.url).href);
    expect(await ids(await query([documentScope()], "setInputFiles"))).toEqual(["upload"]);
    expect(
      (await query([elementScope(await target("#hidden-uploads"))], "setInputFiles")).candidates,
    ).toEqual([]);
    for (const id of ["hidden-upload", "display-none-upload"]) {
      await page.locator(`#${id}`).setInputFiles({
        name: "test.txt",
        mimeType: "text/plain",
        buffer: new TextEncoder().encode("test"),
      });
    }
    expect(
      await page.evaluate(() =>
        Array.from(
          document.querySelectorAll<HTMLInputElement>("#hidden-uploads input"),
          (input) => input.files?.[0]?.name,
        ),
      ),
    ).toEqual(["test.txt", "test.txt"]);
  });

  it("retains exact identities after attribute changes & never substitutes a replacement element", async () => {
    const capture = page.captureAnnotatedPageContent.bind(page);
    const spy = vi
      .spyOn(page, "captureAnnotatedPageContent")
      .mockImplementation(async (progress) => {
        const content = await capture(progress);
        await page.evaluate(() => {
          document.getElementById("first")!.id = "renamed";
          document.getElementById("second")!.outerHTML = '<button id="second">Replacement</button>';
        });
        return content;
      });
    const result = await query([documentScope()]);
    expect(spy).toHaveBeenCalledOnce();
    expect(await ids(result)).toEqual(["renamed", "third", "outside"]);
    expect(
      result.candidates.some((candidate) => candidate.description.includes("Replacement")),
    ).toBe(false);
  });

  describe("public prompt actions", () => {
    function publicPage() {
      const runtime = createStagehandRuntime();
      runtime.state.setState({
        status: "initialized",
        initParams: {
          protocolVersion: STAGEHAND_PROTOCOL_VERSION,
          clientInfo: { name: "test", version: "1" },
          logLevel: "off",
          decisionModel: { source: "client", supports: ["choice", "boolean"] },
        },
      });
      vi.spyOn(runtime, "resolveUnderstudyPage").mockReturnValue(page);
      const choose = vi
        .spyOn(runtime, "decide")
        .mockImplementation(async (input) => answering(input, (ids) => ids[0]!, 1));
      const router = new RPCRouter(runtime);
      let id = 0;
      const client: StagehandCommandClient = {
        async send<Method extends RPCMethod>(
          method: Method,
          params: z.input<Method["params"]>,
        ): Promise<z.output<Method["result"]>> {
          return method.result.parse(
            await router.handle(
              StagehandRpcRequestSchema.parse({
                jsonrpc: "2.0",
                id: ++id,
                method: method.name,
                params: encodeWireValue(method.params.parse(params), method.paramsWire),
              }),
            ),
          ) as z.output<Method["result"]>;
        },
        onNotification: () => () => {},
      };
      return { sdkPage: new browserApi.Page(client, { pageId: page.pageId }), choose };
    }

    it("selects the billing Save button from shared context & acts without recapturing", async () => {
      const expected = await target("#third");
      await callTarget(
        expected,
        "function() { this.addEventListener('click', () => { this.ownerDocument.body.dataset.clicked = this.id; }); }",
      );
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const { sdkPage, choose } = publicPage();
      choose.mockImplementation(async (request) => {
        expect(request.state[0]!.text).toContain("Profile settings");
        expect(request.state[0]!.text).toContain("Billing settings");
        expect(request.state[0]!.text).not.toContain("Outside");
        expect(choiceQuestion(request).instructions).toContain(
          'They described the element as "save billing settings".',
        );
        const billing = request.state[0]!.text.slice(
          request.state[0]!.text.indexOf("Billing settings"),
        );
        return {
          answers: {
            target: {
              type: "choice",
              choice: choiceFromTree(
                { ...request, state: [{ type: "text", text: billing }] },
                "Save",
              ),
            },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      await sdkPage
        .locator("section")
        .getByPrompt("save billing settings")
        .click({ timeout: 10_000 });
      expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("third");
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
    });

    it("acts on the original scoped element after it is renamed & moved", async () => {
      const { sdkPage, choose } = publicPage();
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const action = sdkPage
        .locator("section")
        .filter({ hasText: "Save" })
        .first()
        .getByPrompt("save the first section");
      choose.mockImplementation(async (input) => {
        await page.evaluate(() => {
          const element = document.getElementById("first")!;
          element.id = "renamed";
          document.body.append(element);
        });
        return {
          answers: {
            target: { type: "choice", choice: Object.keys(choiceQuestion(input).criteria)[0]! },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      await action.click({ timeout: 10_000 });
      expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("renamed");
      expect(choose).toHaveBeenCalledOnce();
      expect(capture).toHaveBeenCalledOnce();
    });

    it("fails on a detached selection without clicking its identical replacement", async () => {
      const { sdkPage, choose } = publicPage();
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      choose.mockImplementation(async (input) => {
        await page.evaluate(() => {
          const original = document.getElementById("first")!;
          Reflect.set(window, "detachedPromptTarget", original);
          original.replaceWith(original.cloneNode(true));
        });
        return {
          answers: {
            target: { type: "choice", choice: Object.keys(choiceQuestion(input).criteria)[0]! },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      await expect(
        sdkPage.locator("#a").getByPrompt("save").click({ timeout: 10_000 }),
      ).rejects.toThrow("no longer attached");
      expect(await page.evaluate(() => document.body.dataset.clicked)).toBeUndefined();
      expect(choose).toHaveBeenCalledOnce();
      expect(capture).toHaveBeenCalledOnce();
    });

    it("fails on a selection that was moved into another document while still connected", async () => {
      const { sdkPage, choose } = publicPage();
      choose.mockImplementation(async (input) => {
        const moved = await page.evaluate(() => {
          const button = document.getElementById("first")!;
          const frame = document.body.appendChild(document.createElement("iframe"));
          frame.contentDocument!.body.append(button);
          return [button.isConnected, button.ownerDocument === document];
        });
        expect(moved).toEqual([true, false]);
        return {
          answers: {
            target: { type: "choice", choice: Object.keys(choiceQuestion(input).criteria)[0]! },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      await expect(
        sdkPage.locator("#a").getByPrompt("save").click({ timeout: 10_000 }),
      ).rejects.toThrow("no longer attached");
      expect(await page.evaluate(() => document.body.dataset.clicked)).toBeUndefined();
      expect(choose).toHaveBeenCalledOnce();
    });

    it.each(["open", "closed"] as const)(
      "dispatches to a target inside a %s shadow root",
      async (mode) => {
        await page.goto(new URL("/shadows", fixture.url).href);
        const expected = await target(`#${mode}-nested`);
        await callTarget(
          expected,
          `function() { this.addEventListener('click', () => { this.dataset.clicked = 'yes'; }); }`,
        );
        const { sdkPage, choose } = publicPage();
        choose.mockImplementation(async (request) =>
          answering(request, () => choiceFromTree(request, "Nested action"), 1),
        );
        await sdkPage.locator(`#${mode}`).getByPrompt("nested action").click({ timeout: 10_000 });
        expect(await callTarget(expected, "function() { return this.dataset.clicked; }")).toBe(
          "yes",
        );
        expect(choose).toHaveBeenCalledOnce();
      },
    );

    it("acts within explicitly scoped same-origin & out-of-process frames", async () => {
      await page.goto(new URL("/frames", fixture.url).href, { waitUntil: "load" });
      const { sdkPage, choose } = publicPage();
      const childTargets: Array<{
        selectors: string[];
        clicked: boolean;
        target: ElementChainTarget;
      }> = [];
      for (const scope of [
        { selectors: ["#same-a"], clicked: true },
        { selectors: ["#same-b"], clicked: false },
        { selectors: ["#cross"], clicked: true },
        { selectors: ["#cross", "#inner-frame"], clicked: false },
      ]) {
        const child = await target({
          steps: [
            { type: "query", selector: { kind: "css", value: scope.selectors[0]! } },
            ...[...scope.selectors.slice(1), "#child-button"].map((value) => ({
              type: "query" as const,
              selector: { kind: "css" as const, value },
            })),
          ],
        });
        expect(child.session === page.mainSession).toBe(scope.selectors[0] !== "#cross");
        childTargets.push({ ...scope, target: child });
      }
      for (const selector of ["#same-a", "#cross"]) {
        await sdkPage.locator(selector).getByPrompt("child action").click({ timeout: 10_000 });
        expect(Object.keys(choose.mock.calls.at(-1)![0].questions)).toEqual(["match"]);
      }
      for (const { selectors, target: child, clicked } of childTargets) {
        expect(
          await callTarget(
            child,
            "function() { return this.ownerDocument.body.dataset.clicked === 'yes'; }",
          ),
          selectors.join(" -> "),
        ).toBe(clicked);
      }
      expect(await page.evaluate(() => document.body.dataset.clicked)).toBeUndefined();
      expect(choose).toHaveBeenCalledTimes(2);
    });

    const childUrl = (path: string, hostname?: string) => {
      const value = new URL(path, fixture.url);
      if (hostname) value.hostname = hostname;
      return value.href;
    };

    describe("frame lookups on a page with many iframes", () => {
      const open = (count: number) =>
        page.goto(new URL(`/siblings?count=${count}`, fixture.url).href, { waitUntil: "load" });
      const ownerLookups = () => {
        const send = vi.spyOn(page.mainSession, "send");
        return () => send.mock.calls.filter(([method]) => method === "DOM.getFrameOwner").length;
      };

      it("makes none for a prompt on the page", async () => {
        await open(20);
        const { sdkPage, choose } = publicPage();
        const lookups = ownerLookups();
        await sdkPage.getByPrompt("main action").click({ timeout: 10_000 });
        expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("main");
        expect(Object.keys(choose.mock.calls[0]![0].questions)).toEqual(["match"]);
        expect(lookups()).toBe(0);
      });

      it("makes the same number for a prompt on one iframe, however many siblings it has", async () => {
        const counts: number[] = [];
        for (const siblings of [2, 20]) {
          await open(siblings);
          const { sdkPage } = publicPage();
          const lookups = ownerLookups();
          await sdkPage.locator("#frame-1").getByPrompt("child action").click({ timeout: 10_000 });
          counts.push(lookups());
          vi.restoreAllMocks();
        }
        expect(counts).toEqual([1, 1]);
      });

      it("reads the page once while an unrelated iframe keeps reloading", async () => {
        await open(3);
        const { sdkPage, choose } = publicPage();
        const capture = vi.spyOn(page, "captureAnnotatedPageContent");
        await page.evaluate((src) => {
          const frame = document.getElementById("frame-2") as HTMLIFrameElement;
          setInterval(() => (frame.src = `${src}?${Math.random()}`), 20);
        }, childUrl("/child"));
        await sdkPage.locator("#frame-0").getByPrompt("child action").click({ timeout: 10_000 });
        expect(capture).toHaveBeenCalledOnce();
        expect(choose).toHaveBeenCalledOnce();
      });
    });

    describe("a scope on an iframe that is still loading", () => {
      const insert = (src: string) =>
        page.evaluate((url) => {
          const frame = document.createElement("iframe");
          frame.id = "fresh";
          frame.src = url;
          document.body.append(frame);
        }, src);
      it.each([
        { name: "a same-origin iframe", path: "/child" },
        { name: "a slow same-origin iframe", path: "/slow-child" },
        { name: "a slow out-of-process iframe", path: "/slow-child", hostname: "child.test" },
      ])("waits for $name inserted just before the action", async ({ path, hostname }) => {
        const { sdkPage, choose } = publicPage();
        await insert(childUrl(path, hostname));
        await sdkPage.locator("#fresh").getByPrompt("child action").click({ timeout: 10_000 });
        const button = await target({
          steps: [
            { type: "query", selector: { kind: "css", value: "#fresh" } },
            { type: "query", selector: { kind: "css", value: "#child-button" } },
          ],
        });
        expect(
          await callTarget(
            button,
            "function() { return this.ownerDocument.body.dataset.clicked; }",
          ),
        ).toBe("yes");
        expect(choose).toHaveBeenCalledOnce();
      });

      it("knows which prefix matches are iframes", async () => {
        await page.goto(new URL("/frames", fixture.url).href, { waitUntil: "load" });
        const iframe = await target("#same-a");
        expect(iframe.isFrame).toBe(true);
        expect(page.registry.getParent(iframe.contentFrameId!)).toBe(page.mainFrameId());
        const button = await target("#main-button");
        expect(button.isFrame).toBeUndefined();
        expect(button.contentFrameId).toBeUndefined();
      });

      it("reports no match once the iframe's document is parsed, while an image still loads", async () => {
        const { sdkPage, choose } = publicPage();
        await insert(childUrl("/text-with-slow-image"));
        await sdkPage.locator("#fresh").locator("p").textContent({ timeout: 10_000 });
        const started = performance.now();
        await expect(
          sdkPage.locator("#fresh").getByPrompt("child action").click({ timeout: 10_000 }),
        ).rejects.toThrow("the scope has no elements that support this action");
        expect(performance.now() - started).toBeLessThan(2_500);
        expect(choose).not.toHaveBeenCalled();
      });

      it.each([
        { name: "a same-origin iframe" },
        { name: "an out-of-process iframe", hostname: "child.test" },
      ])("waits for a prefix inside $name that is still being parsed", async ({ hostname }) => {
        const { sdkPage, choose } = publicPage();
        await insert(childUrl("/half-parsed-child", hostname));
        await sdkPage.locator("#fresh").locator("p").textContent({ timeout: 10_000 });
        await sdkPage
          .locator("#fresh")
          .locator("#pay")
          .getByPrompt("child action")
          .click({ timeout: 10_000 });
        const button = await target({
          steps: [
            { type: "query", selector: { kind: "css", value: "#fresh" } },
            { type: "query", selector: { kind: "css", value: "#child-button" } },
          ],
        });
        expect(
          await callTarget(
            button,
            "function() { return this.ownerDocument.body.dataset.clicked; }",
          ),
        ).toBe("yes");
        expect(choose).toHaveBeenCalledOnce();
      });

      it("fails at once on a prefix that matches nothing in a loaded page or iframe", async () => {
        const { sdkPage, choose } = publicPage();
        await insert(childUrl("/text"));
        await sdkPage.locator("#fresh").locator("p").textContent({ timeout: 10_000 });
        for (const prefix of [
          sdkPage.locator("#chekout"),
          sdkPage.locator("#fresh").locator("#chekout"),
        ]) {
          const started = performance.now();
          await expect(prefix.getByPrompt("pay").click({ timeout: 10_000 })).rejects.toThrow(
            "the scope before the prompt matched no elements",
          );
          expect(performance.now() - started).toBeLessThan(2_000);
        }
        expect(choose).not.toHaveBeenCalled();
      });

      it("times out when the iframe takes longer than the action allows", async () => {
        const { sdkPage, choose } = publicPage();
        await insert(childUrl("/slow-child"));
        await expect(
          sdkPage.locator("#fresh").getByPrompt("child action").click({ timeout: 300 }),
        ).rejects.toThrow("timed out after 300ms");
        expect(choose).not.toHaveBeenCalled();
      });

      it.each([{ name: "same-origin" }, { name: "out-of-process", hostname: "child.test" }])(
        "reports no match at once for a loaded $name iframe with no candidates",
        async ({ hostname }) => {
          const { sdkPage, choose } = publicPage();
          await insert(childUrl("/text", hostname));
          await sdkPage.locator("#fresh").locator("p").textContent({ timeout: 10_000 });
          const started = performance.now();
          await expect(
            sdkPage.locator("#fresh").getByPrompt("child action").click({ timeout: 10_000 }),
          ).rejects.toThrow("the scope has no elements that support this action");
          expect(performance.now() - started).toBeLessThan(3_000);
          expect(choose).not.toHaveBeenCalled();
        },
      );
    });

    it("toggles hidden checkboxes & picks a radio card through their labels", async () => {
      await page.goto(new URL("/toggles", fixture.url).href);
      const { sdkPage, choose } = publicPage();
      let wanted = "";
      choose.mockImplementation(async (request) =>
        answering(request, () => choiceFromTree(request, wanted), 1),
      );
      for (const [prompt, line] of [
        ["accept the terms", "Accept the terms"],
        ["stop sending me news", "Send me news"],
        ["the pro plan", "Pro plan"],
        ["turn on dark mode", "Dark mode"],
        ["the large size", "Large size"],
        ["beta features", "Beta features"],
        ["the extra large size", "Extra large size"],
      ]) {
        wanted = line!;
        await sdkPage.getByPrompt(prompt!).click({ timeout: 10_000 });
      }
      expect(
        await page.evaluate(() =>
          [
            "terms-input",
            "news-input",
            "basic-input",
            "pro-input",
            "dark-input",
            "large-input",
            "beta-input",
            "xl-input",
          ].map((id) => (document.getElementById(id) as HTMLInputElement).checked),
        ),
      ).toEqual([true, false, false, true, true, false, true, true]);
      expect(choose).toHaveBeenCalledTimes(7);
    });

    it("scrolls the page by prompt", async () => {
      await page.goto(new URL("/tall", fixture.url).href);
      const { sdkPage, choose } = publicPage();
      await sdkPage.getByPrompt("the page").scrollTo(50, { timeout: 10_000 });
      await expect
        .poll(() =>
          page.evaluate(() =>
            Math.round((scrollY / (document.documentElement.scrollHeight - innerHeight)) * 100),
          ),
        )
        .toBe(50);
      expect(
        await page.evaluate(() => (document.getElementById("panel") as HTMLElement).scrollTop),
      ).toBe(0);
      expect(choose).toHaveBeenCalledOnce();
    });

    it("preserves form action values & file payloads", async () => {
      await page.goto(new URL("/controls", fixture.url).href);
      const { sdkPage, choose } = publicPage();
      const controls = sdkPage.locator("#controls");
      await controls.getByPrompt("email").fill("first@example.com", { timeout: 10_000 });
      expect(await page.locator("#email").inputValue()).toBe("first@example.com");
      await controls.getByPrompt("email").type("x", { timeout: 10_000, delay: 0 });
      expect(await page.locator("#email").inputValue()).toContain("x");
      expect(await controls.getByPrompt("plan").selectOption("pro", { timeout: 10_000 })).toEqual([
        "pro",
      ]);
      await controls
        .getByPrompt("attachment")
        .setInputFiles({ name: "secret.txt", buffer: "secret-file-content" }, { timeout: 10_000 });
      expect(
        await page.evaluate(
          () => (document.getElementById("upload") as HTMLInputElement).files![0]!.name,
        ),
      ).toBe("secret.txt");
      expect(JSON.stringify(choose.mock.calls.map(([request]) => request))).not.toContain(
        "secret-file-content",
      );
      expect(choose).toHaveBeenCalledTimes(4);
    });
  });

  describe("prompt target resolution", () => {
    const css = (value: string): LocatorChain => ({
      steps: [{ type: "query", selector: { kind: "css", value } }],
    });
    const resolvePrompt = (
      choose: PromptDecision,
      request: Partial<PromptTargetRequest> = {},
      timeout = 10_000,
    ) =>
      runWithProgress({ name: "resolve prompt target", timeout }, (progress) =>
        new PromptTargetResolver(page, choose).resolve(
          { prompt: "choose the requested control", operation: "click", ...request },
          progress,
        ),
      );
    const selected = (result: PromptTargetResult) => {
      expect(result.status).toBe("selected");
      if (result.status !== "selected") throw new Error("Expected a selected prompt target");
      return result.target;
    };
    const chooseFirst = () =>
      vi.fn<PromptDecision>(async (input) => answering(input, (ids) => ids[0]!, 1));

    it("offers all scoped matches & selects a live target under the later section", async () => {
      const expected = await target("#third");
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const choose = vi.fn<PromptDecision>(async (input) => answering(input, (ids) => ids[2]!, 1));
      const result = await resolvePrompt(choose, {
        prompt: "save in the last section",
        prefix: css("section"),
      });
      expect(selected(result)).toEqual(expected);
      expect(
        await callTarget(selected(result), "function() { return [this.id, this.isConnected]; }"),
      ).toEqual(["third", true]);
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
      const input = choose.mock.calls[0]![0];
      expect(input.state[0]!.text).toContain("Profile settings");
      expect(input.state[0]!.text).toContain("Billing settings");
      expect(input.state[0]!.text).not.toContain("save in the last section");
      expect(choiceQuestion(input).instructions).toContain(
        'They described the element as "save in the last section".',
      );
      expect(Object.keys(choiceQuestion(input).criteria)).toHaveLength(3);
      const elementIds = [...input.state[0]!.text.matchAll(/^\s*\[(\d+)\]/gm)].map(
        (match) => match[1]!,
      );
      expect(choiceQuestion(input).criteria).toEqual(
        Object.fromEntries(elementIds.map((id) => [id, null])),
      );
      expect(input.state[0]!.text).not.toContain("Outside");
    });

    it("applies deterministic filters & indices before selecting from one candidate", async () => {
      const choose = chooseFirst();
      const result = await resolvePrompt(choose, {
        prefix: {
          steps: [
            ...css("section").steps,
            { type: "filter", hasText: "Save" },
            { type: "nth", index: 1 },
          ],
        },
      });
      expect(selected(result)).toEqual(await target("#third"));
      expect(choose).toHaveBeenCalledOnce();
      expect(Object.keys(choose.mock.calls[0]![0].questions)).toEqual(["match"]);
    });

    it("skips inference for empty prefixes & scopes without eligible descendants", async () => {
      const choose = chooseFirst();
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      expect(await resolvePrompt(choose, { prefix: css(".missing") })).toEqual({
        status: "no_match",
        reason: "no_scope",
      });
      expect(capture).not.toHaveBeenCalled();
      expect(await resolvePrompt(choose, { prefix: css("#first") })).toEqual({
        status: "no_match",
        reason: "no_candidates",
      });
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).not.toHaveBeenCalled();
    });

    it.each([
      [1, "refused"],
      [0, "no_match"],
    ] as const)(
      "guards ambiguous Save buttons with match probability %s",
      async (probability, status) => {
        const decide: DecisionCallback = (input) => {
          expect(input.questions.ambiguous.instructions).toContain('"Save"');
          const choice = Object.keys(choiceQuestion(input).criteria)[0]!;
          return {
            answers: {
              target: { type: "choice", choice },
              match: { type: "boolean", probability },
              ambiguous: { type: "boolean", probability: 0.9 },
            },
          };
        };
        const guarded = withPromptAmbiguityGuard({ decide }, 0.9);
        const result = await resolvePrompt(
          async (input, progress) =>
            guarded.decide(input, {
              requestId: 1,
              signal: progress.signal,
              remainingMs: () => progress.remainingMs(),
            }),
          { prompt: "Save", prefix: css("section") },
        );
        expect(result.status).toBe(status);
      },
    );

    it("keeps no match & refusal distinct even with one eligible candidate", async () => {
      const choose = vi.fn<PromptDecision>(async (input) => answering(input, (ids) => ids[0]!, 0));
      expect(await resolvePrompt(choose, { prefix: css("#b") })).toEqual({
        status: "no_match",
        reason: "below_match_threshold",
        matchProbability: 0,
        decision: { answers: { match: { type: "boolean", probability: 0 } } },
      });
      expect(Object.keys(choose.mock.calls[0]![0].questions)).toEqual(["match"]);
      choose.mockResolvedValue({ answers: { match: { type: "refusal" } } });
      expect(await resolvePrompt(choose, { prefix: css("#b") })).toEqual({
        status: "refused",
        decision: { answers: { match: { type: "refusal" } } },
      });
    });

    it("uses action eligibility before sending choices to the callback", async () => {
      await page.goto(new URL("/controls", fixture.url).href);
      const choose = chooseFirst();
      const result = await resolvePrompt(choose, { prefix: css("#controls"), operation: "fill" });
      expect(selected(result)).toEqual(await target("#email"));
      expect(Object.keys(choiceQuestion(choose.mock.calls[0]![0]).criteria)).toHaveLength(3);
      expect(choose.mock.calls[0]![0].questions.target!.instructions).toContain("fill action");
      expect(JSON.stringify(choose.mock.calls[0]![0])).not.toContain("secret-");
    });

    it.each(["open", "closed"] as const)(
      "selects live nested & slotted targets within a %s shadow root scope",
      async (mode) => {
        await page.goto(new URL("/shadows", fixture.url).href);
        const choose = vi.fn<PromptDecision>(async (request) =>
          answering(request, () => choiceFromTree(request, "Nested action"), 1),
        );
        const result = await resolvePrompt(choose, { prefix: css(`#${mode}`) });
        expect(Object.keys(choiceQuestion(choose.mock.calls[0]![0]).criteria)).toHaveLength(3);
        expect(
          await callTarget(selected(result), "function() { return [this.id, this.isConnected]; }"),
        ).toEqual([`${mode}-nested`, true]);
        choose.mockImplementation(async (request) =>
          answering(request, () => choiceFromTree(request, "Slotted action"), 1),
        );
        const slotted = await resolvePrompt(choose, { prefix: css(`#${mode}`) });
        expect(
          await callTarget(selected(slotted), "function() { return [this.id, this.isConnected]; }"),
        ).toEqual([`${mode}-slotted`, true]);
      },
    );

    it("requires explicit frame scopes & retains identity across same-origin & nested OOPIFs", async () => {
      await page.goto(new URL("/frames", fixture.url).href, { waitUntil: "load" });
      const choose = chooseFirst();
      const unscoped = await resolvePrompt(choose);
      expect(selected(unscoped)).toEqual(await target("#main-button"));
      expect(Object.keys(choose.mock.calls[0]![0].questions)).toEqual(["match"]);
      const frameTargets: ElementChainTarget[] = [];
      for (const selector of ["#same-a", "#same-b", "#cross"]) {
        const result = await resolvePrompt(choose, { prefix: css(selector) });
        const resolved = selected(result);
        expect(
          await callTarget(resolved, "function() { return [this.id, this.isConnected]; }"),
        ).toEqual(["child-button", true]);
        expect(Object.keys(choose.mock.calls.at(-1)![0].questions)).toEqual(["match"]);
        frameTargets.push(resolved);
      }
      const [a, b, cross] = frameTargets;
      expect(a!.frameId).not.toBe(b!.frameId);
      expect(a!.session).toBe(page.mainSession);
      expect(b!.session).toBe(page.mainSession);
      expect(cross!.session).not.toBe(page.mainSession);
      const nested = selected(
        await resolvePrompt(choose, {
          prefix: { steps: [...css("#cross").steps, ...css("#inner-frame").steps] },
        }),
      );
      expect(nested.session).not.toBe(cross!.session);
      expect(nested.frameId).not.toBe(cross!.frameId);
      expect(
        await callTarget(nested, "function() { return [this.id, this.isConnected]; }"),
      ).toEqual(["child-button", true]);
    });

    it("keeps the original target when its attributes & position change during the decision", async () => {
      const original = await target("#first");
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const choose = vi.fn<PromptDecision>(async (input) => {
        await page.evaluate(() => {
          const element = document.getElementById("first")!;
          element.id = "renamed";
          document.body.append(element);
        });
        return {
          answers: {
            target: { type: "choice", choice: Object.keys(choiceQuestion(input).criteria)[0]! },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      const result = await resolvePrompt(choose, { prefix: css("#a") });
      expect(selected(result)).toEqual(original);
      expect(
        await callTarget(selected(result), "function() { return [this.id, this.isConnected]; }"),
      ).toEqual(["renamed", true]);
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
    });

    it("does not replace a detached target with an identical new element", async () => {
      const original = await target("#first");
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const choose = vi.fn<PromptDecision>(async (input) => {
        await page.evaluate(() => {
          const element = document.getElementById("first")!;
          Reflect.set(window, "detachedPromptTarget", element);
          element.replaceWith(element.cloneNode(true));
        });
        return {
          answers: {
            target: { type: "choice", choice: Object.keys(choiceQuestion(input).criteria)[0]! },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      const result = await resolvePrompt(choose, { prefix: css("#a") });
      expect(selected(result)).toEqual(original);
      expect(await callTarget(selected(result), "function() { return this.isConnected; }")).toBe(
        false,
      );
      const replacement = await target("#first");
      expect(replacement.backendNodeId).not.toBe(original.backendNodeId);
      expect(await callTarget(replacement, "function() { return this.isConnected; }")).toBe(true);
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
    });

    it("rejects navigation during the decision without recapturing", async () => {
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const choose = vi.fn<PromptDecision>(async (input) => {
        await page.goto(new URL("/controls", fixture.url).href);
        return {
          answers: {
            target: { type: "choice", choice: Object.keys(choiceQuestion(input).criteria)[0]! },
            match: { type: "boolean", probability: 1 },
          },
        };
      });
      await expect(resolvePrompt(choose)).rejects.toThrow(
        "Selected prompt target's frame changed during the decision",
      );
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
    });

    it("cancels a pending decision & ignores its late answer", async () => {
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<Awaited<ReturnType<PromptDecision>>>();
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const provider = vi.fn<ClientDecisionRequest>(async () => {
        started.resolve();
        return answer.promise;
      });
      const choose = vi.fn<PromptDecision>((input, progress) =>
        decideWithClientDecision(provider, input, progress, controller.signal),
      );
      const pending = resolvePrompt(choose);
      const error = new Error("cancelled prompt decision");
      const stopped = expect(pending).rejects.toBe(error);
      try {
        await Promise.race([started.promise, pending]);
        controller.abort(error);
        await stopped;
        expect(provider.mock.calls[0]![1].aborted).toBe(true);
      } finally {
        controller.abort(error);
        const request = choose.mock.calls[0]?.[0];
        answer.resolve({
          answers: {
            target: {
              type: "choice",
              choice: request ? Object.keys(choiceQuestion(request).criteria)[0]! : "late",
            },
            match: { type: "boolean", probability: 1 },
          },
        });
        await stopped;
      }
      expect(capture).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
    });

    it("expires the original operation budget while waiting for the decision", async () => {
      const answer = Promise.withResolvers<Awaited<ReturnType<PromptDecision>>>();
      const capture = vi.spyOn(page, "captureAnnotatedPageContent");
      const choose = vi.fn<PromptDecision>(() => answer.promise);
      try {
        await expect(resolvePrompt(choose, {}, 5_000)).rejects.toThrow("timed out");
        expect(choose).toHaveBeenCalledOnce();
        expect(choose.mock.calls[0]![1].signal.aborted).toBe(true);
      } finally {
        const request = choose.mock.calls[0]?.[0];
        answer.resolve({
          answers: {
            target: {
              type: "choice",
              choice: request ? Object.keys(choiceQuestion(request).criteria)[0]! : "late",
            },
            match: { type: "boolean", probability: 1 },
          },
        });
      }
      expect(capture).toHaveBeenCalledOnce();
    });
  });
});
