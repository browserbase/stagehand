import { JSDOM } from "jsdom";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  countXPathMatches,
  resolveXPathAtIndex,
  toNamespaceAgnosticXPath,
} from "../../lib/v3/dom/locatorScripts/xpathResolver.js";

type DomGlobals = {
  window: Window & typeof globalThis;
  document: Document;
  Node: typeof Node;
  NodeFilter: typeof NodeFilter;
  Element: typeof Element;
  HTMLElement: typeof HTMLElement;
  Document: typeof Document;
  DocumentFragment: typeof DocumentFragment;
  ShadowRoot: typeof ShadowRoot;
  XPathResult: typeof XPathResult;
};

const globalRef = globalThis as typeof globalThis & Partial<DomGlobals>;
const originalGlobals: Partial<DomGlobals> = {
  window: globalRef.window,
  document: globalRef.document,
  Node: globalRef.Node,
  NodeFilter: globalRef.NodeFilter,
  Element: globalRef.Element,
  HTMLElement: globalRef.HTMLElement,
  Document: globalRef.Document,
  DocumentFragment: globalRef.DocumentFragment,
  ShadowRoot: globalRef.ShadowRoot,
  XPathResult: globalRef.XPathResult,
};

let dom: JSDOM;

const installDomGlobals = () => {
  const win = dom.window;
  globalRef.window = win as unknown as Window & typeof globalThis;
  globalRef.document = win.document;
  globalRef.Node = win.Node as unknown as typeof Node;
  globalRef.NodeFilter = win.NodeFilter as unknown as typeof NodeFilter;
  globalRef.Element = win.Element as unknown as typeof Element;
  globalRef.HTMLElement = win.HTMLElement as unknown as typeof HTMLElement;
  globalRef.Document = win.Document as unknown as typeof Document;
  globalRef.DocumentFragment =
    win.DocumentFragment as unknown as typeof DocumentFragment;
  globalRef.ShadowRoot = win.ShadowRoot as unknown as typeof ShadowRoot;
  globalRef.XPathResult = win.XPathResult as unknown as typeof XPathResult;
};

const restoreDomGlobals = () => {
  for (const [key, value] of Object.entries(originalGlobals)) {
    if (value === undefined) {
      delete (globalRef as Record<string, unknown>)[key];
    } else {
      (globalRef as Record<string, unknown>)[key] = value;
    }
  }
};

describe("xpathResolver composed traversal", () => {
  beforeAll(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>");
    installDomGlobals();
  });

  afterAll(() => {
    dom.window.close();
    restoreDomGlobals();
  });

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("counts matches across regular and shadow DOM without double counting", () => {
    document.body.innerHTML =
      '<div id="regular-1"></div>' +
      '<shadow-host id="host"></shadow-host>' +
      '<div id="regular-2"></div>';

    const host = document.getElementById("host") as HTMLElement;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<div id="shadow-1"></div><div id="shadow-2"></div>';

    expect(countXPathMatches("//div")).toBe(4);
  });

  it("resolves nth over composed tree in document-order DFS", () => {
    document.body.innerHTML =
      '<div id="regular-1"></div>' +
      '<shadow-host id="host"></shadow-host>' +
      '<div id="regular-2"></div>';

    const host = document.getElementById("host") as HTMLElement;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<div id="shadow-1"></div><div id="shadow-2"></div>';

    expect(resolveXPathAtIndex("//div", 0)?.id).toBe("regular-1");
    expect(resolveXPathAtIndex("//div", 1)?.id).toBe("shadow-1");
    expect(resolveXPathAtIndex("//div", 2)?.id).toBe("shadow-2");
    expect(resolveXPathAtIndex("//div", 3)?.id).toBe("regular-2");
  });

  it("resolves Stagehand shadow-hop paths when the host has DOM children", () => {
    document.body.innerHTML =
      '<shadow-host id="host"><div id="regular-child"></div></shadow-host>';

    const host = document.getElementById("host") as HTMLElement;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<div id="shadow-wrapper"><div><select id="target"></select></div></div>';

    const selector = "/html[1]/body[1]/shadow-host[1]//div[1]/div[1]/select[1]";

    expect(countXPathMatches(selector)).toBe(1);
    expect(resolveXPathAtIndex(selector, 0)?.id).toBe("target");
  });

  it("keeps standard descendant-axis XPath behavior for non-shadow paths", () => {
    document.body.innerHTML =
      "<section><article><button id='target'>Go</button></article></section>";

    const selector = "/html[1]/body[1]/section[1]//button[1]";

    expect(countXPathMatches(selector)).toBe(1);
    expect(resolveXPathAtIndex(selector, 0)?.id).toBe("target");
  });

  it("preserves descendant-axis matches when both interpretations are possible", () => {
    document.body.innerHTML =
      "<section><article><button id='regular-target'>Go</button></article></section>";

    const section = document.querySelector("section") as HTMLElement;
    const shadow = section.attachShadow({ mode: "open" });
    shadow.innerHTML = "<button id='shadow-target'>Shadow</button>";

    const selector = "/html[1]/body[1]/section[1]//button[1]";

    expect(countXPathMatches(selector)).toBe(1);
    expect(resolveXPathAtIndex(selector, 0)?.id).toBe("regular-target");
  });

  it("returns null for indexes outside the composed match set", () => {
    document.body.innerHTML =
      '<shadow-host><div><span id="regular-target"></span></div></shadow-host>' +
      "<shadow-host><div></div></shadow-host>";

    const hosts = Array.from(document.querySelectorAll("shadow-host"));
    hosts.forEach((host, index) => {
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = `<div><span id="shadow-${index}"></span></div>`;
    });

    const selector = "/html[1]/body[1]/shadow-host//div[1]/span[1]";

    expect(countXPathMatches(selector)).toBe(1);
    expect(resolveXPathAtIndex(selector, 0)?.id).toBe("regular-target");
    expect(resolveXPathAtIndex(selector, 1)).toBeNull();
  });
});

describe("xpathResolver name predicates in composed traversal", () => {
  beforeAll(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>");
    installDomGlobals();
  });

  afterAll(() => {
    dom.window.close();
    restoreDomGlobals();
  });

  beforeEach(() => {
    document.body.innerHTML =
      '<div id="profile">' +
      '<span id="spacer"></span>' +
      '<svg id="icon"><foreignObject id="foreign"></foreignObject></svg>' +
      '<svg id="second"></svg>' +
      '<x:y id="colon"></x:y>' +
      "</div>" +
      '<div id="host"></div>';
    // Any shadow root routes every XPath through the composed traversal.
    (document.getElementById("host") as HTMLElement).attachShadow({
      mode: "open",
    }).innerHTML = '<svg id="shadow-icon"></svg>';
  });

  const div = "/html[1]/body[1]/div[1]";

  it("filters by local-name() before applying the index", () => {
    expect(resolveXPathAtIndex(`${div}/*[local-name()='svg'][1]`, 0)?.id).toBe(
      "icon",
    );
    expect(resolveXPathAtIndex(`${div}/*[local-name()='svg'][2]`, 0)?.id).toBe(
      "second",
    );
    expect(countXPathMatches(`${div}/*[local-name()='svg'][3]`)).toBe(0);
  });

  it("matches local-name() case-sensitively, like native XPath", () => {
    const svg = `${div}/*[local-name()='svg'][1]`;

    expect(
      resolveXPathAtIndex(`${svg}/*[local-name()='foreignObject']`, 0)?.id,
    ).toBe("foreign");
    expect(countXPathMatches(`${svg}/*[local-name()='foreignobject']`)).toBe(0);
  });

  it("resolves the name() form the snapshot emits for colon tags", () => {
    expect(resolveXPathAtIndex(`${div}/*[name()='x:y'][1]`, 0)?.id).toBe(
      "colon",
    );
  });

  it("finds name matches inside shadow roots", () => {
    expect(countXPathMatches("//*[local-name()='svg']")).toBe(3);
    expect(countXPathMatches("//*[name()='svg']")).toBe(3);
    expect(countXPathMatches("//*[not(local-name()='svg')]/svg")).toBe(3);
  });
});

// JSDOM's XPath matches SVG elements by bare tag name, unlike Chrome, so the
// retry itself is covered in tests/integration/locator-svg-xpath.spec.ts.
describe("toNamespaceAgnosticXPath", () => {
  const div = "/html[1]/body[1]/header[1]/div[1]";

  it("rewrites tag-and-index XPaths to match on lowercased local name", () => {
    const step = (tag: string, index: number) =>
      `/*[translate(local-name(),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')='${tag}'][${index}]`;

    expect(toNamespaceAgnosticXPath("/html[1]/body[1]/svg[2]")).toBe(
      step("html", 1) + step("body", 1) + step("svg", 2),
    );
    expect(toNamespaceAgnosticXPath("/html[1]/my-widget[3]")).toBe(
      step("html", 1) + step("my-widget", 3),
    );
  });

  it("leaves XPaths outside the snapshot shape alone", () => {
    expect(toNamespaceAgnosticXPath("//svg")).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}//svg[1]`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/svg`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/svg[@id='icon']`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/svg[position()=1]`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/svg[1][@id='icon']`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/*[name()='svg'][1]`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/text()[1]`)).toBeNull();
    expect(toNamespaceAgnosticXPath(`${div}/..`)).toBeNull();
  });
});
