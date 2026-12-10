import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ClickablePointResult,
  findClickablePoint,
} from "../../../extension/dom/locatorScripts/scripts.js";
import type { Stagehand } from "../../src/index.js";
import {
  closeStagehand,
  createStagehand,
  firstPage,
  type FixtureServer,
  startFixtureServer,
} from "./_support.js";

const doc = (body: string, head = "") => `<!doctype html>
<html>
  <head><meta charset="utf-8" />${head}</head>
  <body style="margin: 0">
    <script>window.clicked = []; window.hovered = [];</script>
    ${body}
  </body>
</html>`;

const html = (body: string, head = "") => `data:text/html,${encodeURIComponent(doc(body, head))}`;

const record = (ids: string[], event = "click", list = "clicked") =>
  `for (const id of ${JSON.stringify(ids)}) {
    document.getElementById(id).addEventListener("${event}", (e) => {
      if (e.target.id === id) window.${list}.push(id);
    });
  }`;

// The button's bottom edge sits just below the fold, so scrollIntoViewIfNeeded
// stops as soon as that edge is visible, leaving its center under the footer.
const fixedFooterBody = `
  <button id="confirm" style="display: block; margin: calc(100vh - 50px) 0 0 40px; width: 320px; height: 60px">Confirm</button>
  <div id="footer" style="position: fixed; left: 0; right: 0; bottom: 0; height: 36px; background: rgba(20,20,20,.55)"></div>
  <div style="height: 400px"></div>
  <script>
    ${record(["confirm", "footer"])}
    ${record(["confirm", "footer"], "mouseover", "hovered")}
  </script>
`;

// The button is partly visible under the header, so scrollIntoViewIfNeeded
// does not move it. (A button fully out of view would be centered instead.)
const stickyHeaderFixture = html(`
  <div id="header" style="position: sticky; top: 0; height: 60px; background: #333; z-index: 1"></div>
  <div style="height: 300px"></div>
  <button id="save" style="display: block; margin-left: 40px; width: 200px; height: 40px">Save</button>
  <div style="height: 3000px"></div>
  <script>
    ${record(["save", "header"])}
    window.scrollTo(0, 370);
  </script>
`);

// https://github.com/browserbase/stagehand/issues/3611
const fixedHeaderFixture = html(
  `
    <header id="header"><a id="home" href="#home">Home</a></header>
    <main><button id="save">Save</button></main>
    <script>
      ${record(["save", "home"])}
      scrollBy(0, document.getElementById("save").getBoundingClientRect().top - 14);
    </script>
  `,
  `<style>
    body { font: 14px sans-serif; }
    header { position: fixed; inset: 0 0 auto 0; height: 54px; background: #1f3a5f; z-index: 1; }
    header a { display: block; width: 320px; height: 54px; color: #fff; }
    main { padding: 400px 0 2000px 86px; }
    button { width: 83px; height: 42px; }
  </style>`,
);

const modalBody = `
  <button id="behind" style="margin: 100px">Behind the modal</button>
  <div id="modal" style="position: fixed; inset: 0; background: rgba(0,0,0,.5)"></div>
  <script>${record(["behind", "modal"])}</script>
`;

// https://github.com/browserbase/stagehand/issues/3394
const wrappedLinkBody = `
  <p id="text" style="width: 180px">Intro <a id="link" href="#">a link whose text wraps</a> end.</p>
  <script>${record(["link", "text"])}</script>
`;

// The first fragment is at the right end of line one and the last at the left
// end of line two, so no point at 25/50/75% of the bounding rect is on the link.
const shortLinkBody = `
  <p id="text" style="width: 300px; font: 16px monospace; margin: 0">aaaaaaaaaa aaaaaaaaaa aaaaa <a id="link" href="#">xx yy</a> bbbbbbbbbb bbbbbbbbbb bbbbbbbbbb</p>
  <script>${record(["link", "text"])}</script>
`;

const shadowBody = (mode: "open" | "closed") => `
  <div style="height: 120px"></div>
  <shadow-host id="host"></shadow-host>
  <script>
    const root = document.getElementById("host").attachShadow({ mode: "${mode}" });
    root.innerHTML =
      '<div style="padding: 8px"><button id="shadow-btn" style="width: 200px; height: 48px">' +
      '<span>Shadow button</span></button></div>';
    root.getElementById("shadow-btn").addEventListener("click", () => window.clicked.push("shadow-btn"));
  </script>
`;

// Bootstrap 4 "custom-control": the native checkbox sits behind (z-index: -1)
// a pseudo-element drawn by its label.
const bootstrapCheckboxFixture = html(
  `
    <div style="height: 120px"></div>
    <div class="custom-control">
      <input type="checkbox" class="custom-control-input" id="agree" />
      <label class="custom-control-label" for="agree">I agree</label>
    </div>
  `,
  `<style>
    .custom-control { position: relative; z-index: 1; display: block; min-height: 24px; padding-left: 32px; margin-left: 40px; }
    .custom-control-input { position: absolute; left: 0; z-index: -1; width: 20px; height: 24px; opacity: 0; margin: 0; }
    .custom-control-label { position: relative; display: inline-block; line-height: 24px; }
    .custom-control-label::before {
      content: ""; position: absolute; top: 2px; left: -32px; width: 20px; height: 20px;
      border: 1px solid #555; border-radius: 4px; background: white;
    }
  </style>`,
);

const wrappedCheckboxBody = `
  <div style="height: 120px"></div>
  <label class="toggle">
    <input type="checkbox" id="notify" />
    <span class="box"></span>
    Email me
  </label>
`;
const wrappedCheckboxHead = `<style>
  .toggle { position: relative; display: inline-flex; align-items: center; gap: 8px; margin-left: 40px; padding-left: 28px; }
  .toggle input { position: absolute; left: 0; top: 0; width: 20px; height: 20px; margin: 0; opacity: 0; }
  .toggle .box { position: absolute; left: 0; top: 0; width: 20px; height: 20px; border: 1px solid #555; background: white; }
</style>`;

const smoothScroll = `<style>html { scroll-behavior: smooth; }</style>`;

const farButtonFixture = html(
  `
    <div style="height: 2500px"></div>
    <button id="far-btn" style="width: 200px; height: 48px; margin-left: 40px">Far button</button>
    <div style="height: 2500px"></div>
    <script>${record(["far-btn"])}</script>
  `,
  smoothScroll,
);

const iframeContent = `<!doctype html>
<html>
  <body style="margin: 0">
    <div style="height: 900px"></div>
    <button id="frame-btn" style="width: 200px; height: 48px; margin-left: 24px">Frame button</button>
    <div style="height: 300px"></div>
    <script>
      document.getElementById("frame-btn").addEventListener("click", () =>
        window.top.postMessage("frame-btn", "*"),
      );
    </script>
  </body>
</html>`;

const iframeHost = (iframeAttrs: string) =>
  doc(`
    <div style="height: 200px"></div>
    <iframe id="frame" ${iframeAttrs}
      style="width: 600px; height: 300px; margin-left: 30px; border: 6px solid #333"></iframe>
    <div style="height: 1200px"></div>
    <script>
      window.addEventListener("message", (e) => window.clicked.push(e.data));
    </script>
  `);

describe("pointer actions hit-test their target", () => {
  let stagehand: Stagehand;
  let server: FixtureServer;

  beforeAll(async () => {
    server = await startFixtureServer({
      "/": () => {
        // A different hostname is a different site, so Chrome puts the frame
        // in its own process.
        const frameUrl = new URL("frame", server.url);
        frameUrl.hostname = "localhost";
        return iframeHost(`src="${frameUrl.href}"`);
      },
      "/frame": iframeContent,
      "/shadow/open": doc(shadowBody("open")),
      "/shadow/closed": doc(shadowBody("closed")),
    });
    stagehand = await createStagehand();
  });

  afterAll(async () => {
    await closeStagehand(stagehand);
    await server?.close();
  });

  const open = async (url: string) => {
    const page = await firstPage(stagehand);
    await page.goto(url, { waitUntil: "load" });
    return page;
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const clicked = (page: Page) => page.evaluate<string[]>("window.clicked");
  const scrollY = (page: Page) => page.evaluate<number>("window.scrollY");

  // Guards the fixtures: proves the target's center really is covered or off
  // the element, so the tests keep exercising that case if the CSS drifts.
  const topAtCenterOf = (page: Page, id: string) =>
    page.evaluate((targetId) => {
      const r = document.getElementById(targetId)!.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit?.id || hit?.className || hit?.tagName;
    }, id);

  describe("click() & hover()", () => {
    it("clicks a button partly under a fixed footer", async () => {
      const page = await open(html(fixedFooterBody));
      await page.locator("#confirm").click();
      expect(await clicked(page)).toEqual(["confirm"]);
    });

    it("hovers a button partly under a fixed footer", async () => {
      const page = await open(html(fixedFooterBody));
      await page.locator("#confirm").hover();
      expect(await page.evaluate<string[]>("window.hovered")).toEqual(["confirm"]);
    });

    it("clicks a button partly under a sticky header", async () => {
      const page = await open(stickyHeaderFixture);
      await page.locator("#save").click();
      expect(await clicked(page)).toEqual(["save"]);
    });

    it("clicks a button under a fixed header instead of the header's link", async () => {
      const page = await open(fixedHeaderFixture);
      expect(await topAtCenterOf(page, "save")).toBe("home");
      await page.locator("#save").click();
      expect(await clicked(page)).toEqual(["save"]);
    });

    it("still clicks the center of a fully covered element", async () => {
      const page = await open(html(modalBody));
      await page.locator("#behind").click();
      expect(await clicked(page)).toEqual(["modal"]);
    });

    it.each(["rotate(30deg)", "scale(1.5)"])(
      "clicks off-center on a button transformed with %s",
      async (transform) => {
        const page = await open(
          html(`
            <button id="target" style="margin: 150px; width: 200px; height: 60px; transform: ${transform}">Target</button>
            <div id="badge" style="position: absolute; width: 16px; height: 16px; background: red"></div>
            <script>
              const r = document.getElementById("target").getBoundingClientRect();
              const badge = document.getElementById("badge");
              badge.style.left = r.left + r.width / 2 - 8 + "px";
              badge.style.top = r.top + r.height / 2 - 8 + "px";
              ${record(["target", "badge"])}
            </script>
          `),
        );
        expect(await topAtCenterOf(page, "target")).toBe("badge");
        await page.locator("#target").click();
        expect(await clicked(page)).toEqual(["target"]);
      },
    );

    it("does not scroll when nothing covers the target", async () => {
      const page = await open(
        html(`
          <button id="plain" style="margin: 100px">Plain</button>
          <div style="height: 3000px"></div>
          <script>${record(["plain"])}</script>
        `),
      );
      await page.locator("#plain").click();
      expect(await clicked(page)).toEqual(["plain"]);
      expect(await scrollY(page)).toBe(0);
    });

    it.each([
      ["a link that wraps onto two lines", wrappedLinkBody],
      ["a short link that breaks at the end of a line", shortLinkBody],
    ])("clicks %s", async (_, body) => {
      const page = await open(html(body));
      expect(await topAtCenterOf(page, "link")).toBe("text");
      await page.locator("#link").click();
      expect(await clicked(page)).toEqual(["link"]);
    });

    // Served over http: locators can't enter closed shadow roots on data: URLs.
    it.each(["open", "closed"])("clicks a button inside a %s shadow root", async (mode) => {
      const page = await open(new URL(`shadow/${mode}`, server.url).href);
      await page.locator("#shadow-btn").click();
      expect(await clicked(page)).toEqual(["shadow-btn"]);
    });

    it("checks a checkbox hidden behind its label's pseudo-element", async () => {
      const page = await open(bootstrapCheckboxFixture);
      expect(await topAtCenterOf(page, "agree")).toBe("custom-control-label");
      await page.locator("#agree").click();
      expect(await page.locator("#agree").isChecked()).toBe(true);
    });

    it("checks a checkbox covered by a sibling inside its label", async () => {
      const page = await open(html(wrappedCheckboxBody, wrappedCheckboxHead));
      expect(await topAtCenterOf(page, "notify")).toBe("box");
      await page.locator("#notify").click();
      expect(await page.locator("#notify").isChecked()).toBe(true);
    });

    it("clicks a button far below the fold on a smooth-scrolling page", async () => {
      const page = await open(farButtonFixture);
      await page.locator("#far-btn").click();
      expect(await clicked(page)).toEqual(["far-btn"]);
    });

    it("clicks a button inside a same-origin iframe", async () => {
      const page = await open(
        `data:text/html,${encodeURIComponent(
          iframeHost(`srcdoc="${iframeContent.replace(/"/g, "&quot;")}"`),
        )}`,
      );
      await page.locator("#frame").locator("#frame-btn").click();
      await expect.poll(() => clicked(page)).toEqual(["frame-btn"]);
    });

    it("clicks a button inside a cross-origin iframe", async () => {
      const page = await open(server.url);
      expect(
        await page.evaluate(
          () => (document.getElementById("frame") as HTMLIFrameElement).contentDocument === null,
        ),
      ).toBe(true);
      await page.locator("#frame").locator("#frame-btn").click();
      await expect.poll(() => clicked(page)).toEqual(["frame-btn"]);
    });
  });

  describe("centroid()", () => {
    it("stays at the box center even when it is covered", async () => {
      const page = await open(html(fixedFooterBody));
      const point = await page.locator("#confirm").centroid();

      const expected = await page.evaluate(() => {
        const el = document.getElementById("confirm")!;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        const px = (v: string) => parseFloat(v) || 0;
        const left = r.left + px(s.borderLeftWidth) + px(s.paddingLeft);
        const right = r.right - px(s.borderRightWidth) - px(s.paddingRight);
        const top = r.top + px(s.borderTopWidth) + px(s.paddingTop);
        const bottom = r.bottom - px(s.borderBottomWidth) - px(s.paddingBottom);
        const cx = (left + right) / 2;
        const cy = (top + bottom) / 2;
        return {
          x: Math.round(cx),
          y: Math.round(cy),
          top: document.elementFromPoint(cx, cy)?.id,
        };
      });
      expect(point).toEqual({ x: expected.x, y: expected.y });
      expect(expected.top).toBe("footer");
    });
  });

  describe("findClickablePoint", () => {
    // Mirrors Locator: the DOM-level scroll happens before the script runs.
    const run = (page: Page, id: string) =>
      page.evaluate<ClickablePointResult | null>(`(() => {
        const el = document.getElementById(${JSON.stringify(id)});
        el.scrollIntoViewIfNeeded();
        return (${findClickablePoint.toString()}).call(el);
      })()`);

    it("returns the center without scrolling when nothing covers it", async () => {
      const page = await open(
        html(
          `<button id="target" style="margin: 100px">Plain</button><div style="height: 3000px"></div>`,
        ),
      );
      expect(await run(page, "target")).toEqual({ status: "ok", fx: 0.5, fy: 0.5 });
      expect(await scrollY(page)).toBe(0);
    });

    it.each([
      ["", ""],
      [" on a smooth-scrolling page", smoothScroll],
    ])("scrolls a button out from under a fixed footer%s", async (_, head) => {
      const page = await open(html(fixedFooterBody, head));
      expect(await run(page, "confirm")).toEqual({ status: "ok", fx: 0.5, fy: 0.5 });
      expect(await topAtCenterOf(page, "confirm")).toBe("confirm");
    });

    it("falls back to an off-center point when scrolling can't help", async () => {
      // Both are fixed, and the badge covers the button's whole middle column,
      // so the first clear point is the one left of center.
      const page = await open(
        html(`
          <button id="target" style="position: fixed; top: 100px; left: 100px; width: 200px; height: 100px">Fixed</button>
          <div id="badge" style="position: fixed; top: 105px; left: 175px; width: 50px; height: 90px; background: red"></div>
        `),
      );
      expect(await run(page, "target")).toEqual({ status: "ok", fx: 0.25, fy: 0.5 });
    });

    it("reports what covers an element with no reachable point", async () => {
      const page = await open(html(modalBody));
      expect(await run(page, "behind")).toEqual({ status: "covered", coveredBy: "div#modal" });
    });

    it("counts a hit on the input's label as reaching the input", async () => {
      const page = await open(html(wrappedCheckboxBody, wrappedCheckboxHead));
      expect(await run(page, "notify")).toEqual({ status: "ok", fx: 0.5, fy: 0.5 });
    });

    it("falls back to an off-center point on a later line", async () => {
      // Covers scroll with the page: all of line one, and the middle of line two.
      const page = await open(
        html(`
          ${wrappedLinkBody}
          <script>
            const [first, second] = document.getElementById("link").getClientRects();
            const cover = (left, top, width, height) => {
              const div = document.createElement("div");
              div.style.cssText = "position: absolute; background: red; left: " + left + "px; top: " +
                top + "px; width: " + width + "px; height: " + height + "px";
              document.body.append(div);
            };
            cover(first.left, first.top, first.width, first.height);
            cover(second.left + second.width * 0.4, second.top, second.width * 0.2, second.height);
          </script>
        `),
      );
      const result = await run(page, "link");
      const expected = await page.evaluate(() => {
        const link = document.getElementById("link")!;
        const bounds = link.getBoundingClientRect();
        const second = link.getClientRects()[1]!;
        return {
          fx: (second.left + second.width * 0.25 - bounds.left) / bounds.width,
          fy: (second.top + second.height * 0.5 - bounds.top) / bounds.height,
        };
      });
      expect(result).toMatchObject({ status: "ok" });
      const { fx, fy } = result as { fx: number; fy: number };
      expect(fx).toBeCloseTo(expected.fx);
      expect(fy).toBeCloseTo(expected.fy);
    });

    it.each([
      ["a link that wraps onto two lines", wrappedLinkBody],
      ["a short link that breaks at the end of a line", shortLinkBody],
    ])("targets the first line of %s", async (_, body) => {
      const page = await open(html(body));
      const result = await run(page, "link");
      const firstLine = await page.evaluate(() => {
        const link = document.getElementById("link")!;
        const bounds = link.getBoundingClientRect();
        const [first] = Array.from(link.getClientRects());
        return {
          fragments: link.getClientRects().length,
          fx: (first!.left + first!.width / 2 - bounds.left) / bounds.width,
          fy: (first!.top + first!.height / 2 - bounds.top) / bounds.height,
        };
      });
      expect(firstLine.fragments).toBe(2);
      expect(result).toMatchObject({ status: "ok" });
      const { fx, fy } = result as { fx: number; fy: number };
      expect(fx).toBeCloseTo(firstLine.fx);
      expect(fy).toBeCloseTo(firstLine.fy);
    });
  });
});
