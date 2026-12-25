import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectXPathMatches,
  countXPathMatches,
  toNamespaceAgnosticXPath,
} from "../dom/locatorScripts/xpathResolver.js";

const step = (tag: string, index: number) =>
  `/*[translate(local-name(),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')='${tag}'][${index}]`;

describe("toNamespaceAgnosticXPath", () => {
  const div = "/html[1]/body[1]/header[1]/div[1]";

  it("rewrites tag-and-index XPaths to match on lowercased local name", () => {
    expect(toNamespaceAgnosticXPath("/html[1]/body[1]/svg[2]")).toBe(
      step("html", 1) + step("body", 1) + step("svg", 2),
    );
    expect(toNamespaceAgnosticXPath("/html[1]/my-widget[3]")).toBe(
      step("html", 1) + step("my-widget", 3),
    );
  });

  it("leaves XPaths outside the snapshot form alone", () => {
    for (const xp of [
      "//svg",
      `${div}//svg[1]`,
      `${div}/svg`,
      `${div}/svg[@id='icon']`,
      `${div}/svg[1][@id='icon']`,
      `${div}/*[name()='svg'][1]`,
      `${div}/text()[1]`,
    ]) {
      expect(toNamespaceAgnosticXPath(xp)).toBeNull();
    }
  });
});

// Chrome's native XPath does not match `svg[1]` against an SVG element; that
// part is stubbed here, so these tests cover the retry, not the browser.
describe("native XPath retry for snapshot paths", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubDocument(svg: object) {
    class TestDocument {
      documentElement = null;
      evaluate = vi.fn((expression: string) =>
        expression.includes("local-name()")
          ? { snapshotLength: 1, snapshotItem: () => svg }
          : { snapshotLength: 0, snapshotItem: () => null },
      );
    }
    const doc = new TestDocument();
    vi.stubGlobal("Document", TestDocument);
    vi.stubGlobal("Element", class {});
    vi.stubGlobal("document", doc);
    vi.stubGlobal("XPathResult", { ORDERED_NODE_SNAPSHOT_TYPE: 7 });
    return doc;
  }

  it("finds an SVG element by its snapshot XPath", () => {
    const svg = { localName: "svg" };
    const doc = stubDocument(svg);
    const xp = "/html[1]/body[1]/svg[1]";

    expect(collectXPathMatches(xp, { pierceShadow: false })).toEqual([svg]);
    expect(countXPathMatches(xp, { pierceShadow: false })).toBe(1);
    expect(doc.evaluate).toHaveBeenLastCalledWith(
      step("html", 1) + step("body", 1) + step("svg", 1),
      doc,
      null,
      7,
      null,
    );
  });

  it("does not retry an XPath outside the snapshot form", () => {
    const doc = stubDocument({});

    expect(collectXPathMatches("//svg", { pierceShadow: false })).toEqual([]);
    expect(doc.evaluate).toHaveBeenCalledTimes(1);
  });
});
