import { trace } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StagehandLogger } from "../../../extension/logger.js";
import type { AnnotatedPageContent } from "../../../extension/understudy/annotatedPageContent/index.js";
import { browserWebSocketFactory } from "../../../extension/understudy/browserWebSocketTransport.js";
import type { CDPSessionLike } from "../../../extension/understudy/cdp.js";
import { BrowserContext } from "../../../extension/understudy/context.js";
import type { Page } from "../../../extension/understudy/page.js";
import { runWithProgress } from "../../../extension/understudy/progress.js";
import { launchLocalBrowser } from "../../src/browser/localBrowser.js";
import { startFixtureServer, type FixtureServer } from "../integration/_support.js";

type ContentNode = NonNullable<AnnotatedPageContent["rootNode"]>;

function nodes(root: ContentNode | undefined): ContentNode[] {
  return root ? [root, ...(root.childrenNodes ?? []).flatMap(nodes)] : [];
}

function field(root: ContentNode | undefined, name: string) {
  const attributes = nodes(root).find(
    (node) => node.contentAttributes?.formControlData?.fieldName === name,
  )?.contentAttributes;
  expect(attributes, `captured field ${name}`).toBeDefined();
  return attributes!;
}

describe("internal annotated page content in Chrome", () => {
  let chrome: Awaited<ReturnType<typeof launchLocalBrowser>> | undefined;
  let context: BrowserContext | undefined;
  let fixture: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    fixture = await startFixtureServer({
      "/": `<!doctype html><title>Checkout fixture</title><h1>Checkout</h1>
        <form><label>Email <input id="email" name="email" type="email" value="hello@example.test"></label>
        <button name="pay" type="button">Pay</button><button name="disabled" disabled>Disabled</button></form>`,
      "/child": `<!doctype html><title>Child fixture</title>
        <label>Child field<input id="child-field" name="child-field" value="Child value"></label>
        <button>Child button</button>`,
      "/frames": () => {
        const crossOrigin = new URL("/child", fixture.url);
        crossOrigin.hostname = "child.test";
        return `<!doctype html><title>Frame fixture</title><h1>Main document</h1>
          <iframe id="same" src="/child"></iframe><iframe id="cross" src="${crossOrigin.href}"></iframe>`;
      },
      "/passwords": `<!doctype html><title>Redaction fixture</title>
        <label>Plain<input name="plain" value="ordinary value"></label>
        <label>Password<input name="password" type="password" value="secret-current-7391"></label>
        <label>Revealed<input id="revealed" name="revealed" type="password" value="secret-revealed-8264"></label>
        <script>document.getElementById('revealed').type = 'text';</script>`,
    });
    chrome = await launchLocalBrowser(
      {
        headless: true,
        args: [
          "--host-resolver-rules=MAP child.test 127.0.0.1",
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
      fallbackLocatorScriptSource: "",
      chromeTabs: {
        activeTargetId: async () => undefined,
        targetIdForTabId: async () => undefined,
        tabIdForTargetId: async () => undefined,
        activateTarget: async () => {},
      },
      logger: new StagehandLogger(
        { tracer: trace.getTracer("apc-capture-test") },
        () => {},
        undefined,
        "off",
      ),
    });
    for (const { pageId } of context.pendingPages()) {
      await context.waitForPage(pageId);
    }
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

  const capture = () =>
    runWithProgress({ name: "capture fixture", timeout: 10_000 }, (progress) =>
      page.captureAnnotatedPageContent(progress),
    );

  async function expectInput(
    session: CDPSessionLike,
    backendNodeId: number | undefined,
    id: string,
  ) {
    expect(backendNodeId).toBeGreaterThan(0);
    const { node } = await session.send<{ node: { localName: string; attributes?: string[] } }>(
      "DOM.describeNode",
      { backendNodeId },
    );
    expect(node.localName).toBe("input");
    const attributes = node.attributes ?? [];
    expect(attributes[attributes.indexOf("id") + 1]).toBe(id);
  }

  it("preserves hierarchy, text, actionable metadata & live source node IDs", async () => {
    await page.goto(fixture.url);
    const content = await capture();
    expect(content.mode).toBe("ANNOTATED_PAGE_CONTENT_MODE_ACTIONABLE_ELEMENTS");
    expect(content.mainFrameData).toMatchObject({ url: fixture.url, title: "Checkout fixture" });
    expect(content.mainFrameData?.documentIdentifier?.serializedToken).toEqual(expect.any(String));
    expect(content.rootNode?.contentAttributes?.attributeType).toBe("CONTENT_ATTRIBUTE_ROOT");
    const form = nodes(content.rootNode).find(
      (node) => node.contentAttributes?.attributeType === "CONTENT_ATTRIBUTE_FORM",
    );
    expect(form).toBeDefined();
    const email = field(form, "email");
    expect(email.formControlData).toMatchObject({
      formControlType: "FORM_CONTROL_TYPE_INPUT_EMAIL",
      fieldValue: "hello@example.test",
    });
    expect(email.interactionInfo?.clickabilityReasons?.length).toBeGreaterThan(0);
    expect(field(form, "disabled").interactionInfo?.isDisabled).toBe(true);
    expect(
      nodes(content.rootNode).some(
        (node) => node.contentAttributes?.textData?.textContent === "Checkout",
      ),
    ).toBe(true);
    await expectInput(page.mainSession, email.commonAncestorDomNodeId, "email");
  });

  it("keeps same-origin & OOPIF content under distinct frame metadata", async () => {
    await page.goto(new URL("/frames", fixture.url).href, { waitUntil: "load" });
    const frameTree = page.getFullFrameTree();
    const frames = frameTree.childFrames!;
    expect(frames).toHaveLength(2);
    await expect
      .poll(
        () =>
          frames.filter(({ frame }) => page.getSessionForFrame(frame.id) !== page.mainSession)
            .length,
        { timeout: 5000 },
      )
      .toBe(1);

    const content = await capture();
    const iframes = nodes(content.rootNode).filter(
      (node) => node.contentAttributes?.attributeType === "CONTENT_ATTRIBUTE_IFRAME",
    );
    expect(iframes).toHaveLength(2);
    const documents = [content.mainFrameData?.documentIdentifier?.serializedToken];
    for (const { frame } of frames) {
      const session = page.getSessionForFrame(frame.id);
      const url = await page.frameForId(frame.id).evaluate(() => location.href);
      expect(new URL(url).hostname).toBe(session === page.mainSession ? "127.0.0.1" : "child.test");
      const iframe = iframes.find(
        (node) => node.contentAttributes?.iframeData?.frameData?.url === url,
      );
      expect(iframe, url).toBeDefined();
      const data = iframe!.contentAttributes!.iframeData!.frameData!;
      expect(data.title).toBe("Child fixture");
      expect(data.documentIdentifier?.serializedToken).toEqual(expect.any(String));
      documents.push(data.documentIdentifier?.serializedToken);
      const input = field(iframe, "child-field");
      expect(input.formControlData?.fieldValue).toBe("Child value");
      await expectInput(session, input.commonAncestorDomNodeId, "child-field");
    }
    expect(new Set(documents).size).toBe(3);
  });

  it.each(["open", "closed"] as const)(
    "captures %s shadow roots, nested roots & slotted text",
    async (mode) => {
      await page.goto(fixture.url);
      await page.evaluate((mode) => {
        document.body.innerHTML = '<div id="host"><span>Slotted content</span></div>';
        const root = document.getElementById("host")!.attachShadow({ mode });
        root.innerHTML =
          '<p>Shadow content</p><slot></slot><input id="shadow-field" name="shadow-field" value="Shadow value"><div id="nested"></div>';
        root
          .getElementById("nested")!
          .attachShadow({ mode: mode === "open" ? "closed" : "open" }).innerHTML =
          '<input id="nested-field" name="nested-field" value="Nested value">';
      }, mode);
      const content = await capture();
      const text = nodes(content.rootNode)
        .map((node) => node.contentAttributes?.textData?.textContent ?? "")
        .join(" ");
      expect(text).toContain("Shadow content");
      expect(text).toContain("Slotted content");
      for (const id of ["shadow-field", "nested-field"]) {
        const input = field(content.rootNode, id);
        expect(input.formControlData?.fieldValue).toBe(
          id === "shadow-field" ? "Shadow value" : "Nested value",
        );
        await expectInput(page.mainSession, input.commonAncestorDomNodeId, id);
      }
    },
  );

  it("preserves password redaction without exposing current or revealed values", async () => {
    await page.goto(new URL("/passwords", fixture.url).href);
    const content = await capture();
    expect(field(content.rootNode, "plain").formControlData?.fieldValue).toBe("ordinary value");
    for (const name of ["password", "revealed"]) {
      const input = field(content.rootNode, name);
      expect(input.redactionDecision).toBe("REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD");
      expect(input.formControlData?.fieldValue ?? "").toBe("");
    }
    expect(JSON.stringify(content)).not.toContain("secret-current-7391");
    expect(JSON.stringify(content)).not.toContain("secret-revealed-8264");
  });

  it("refreshes content after edits & document identity after navigation", async () => {
    await page.goto(fixture.url);
    const before = await capture();
    await page.evaluate(() => {
      (document.getElementById("email") as HTMLInputElement).value = "changed@example.test";
    });
    const edited = await capture();
    expect(field(edited.rootNode, "email").formControlData?.fieldValue).toBe(
      "changed@example.test",
    );
    expect(edited.mainFrameData?.documentIdentifier).toEqual(
      before.mainFrameData?.documentIdentifier,
    );
    await page.goto(new URL("/child", fixture.url).href);
    const navigated = await capture();
    expect(navigated.mainFrameData?.url).toBe(new URL("/child", fixture.url).href);
    expect(navigated.mainFrameData?.documentIdentifier?.serializedToken).toEqual(
      expect.any(String),
    );
    expect(navigated.mainFrameData?.documentIdentifier).not.toEqual(
      before.mainFrameData?.documentIdentifier,
    );
    expect(
      nodes(navigated.rootNode).some(
        (node) => node.contentAttributes?.formControlData?.fieldName === "email",
      ),
    ).toBe(false);
  });
});
