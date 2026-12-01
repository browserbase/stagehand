import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Stagehand } from "../../src/index.js";
import { closeStagehand, createStagehand, firstPage } from "./_support.js";

// The box scrolls 4800px (5000px of content in a 200px viewport) and the page scrolls by
// whatever the 8000px body exceeds the window height. Positions are read right after
// scrollTo() resolves, with no polling, because callers act on the page immediately.
const scrollFixtureUrl = `data:text/html,${encodeURIComponent(`<!doctype html>
<html>
  <body style="margin: 0">
    <div id="box" style="height: 200px; overflow: auto">
      <div style="height: 5000px">tall content</div>
    </div>
    <div style="height: 8000px">page content</div>
  </body>
</html>`)}`;

describe("Locator.scrollTo()", () => {
  let stagehand: Stagehand;

  beforeEach(async () => {
    stagehand = await createStagehand();
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
  });

  it("resolves after a scrollable element reaches the requested position", async () => {
    const page = await firstPage(stagehand);
    await page.goto(scrollFixtureUrl);
    const box = page.locator("#box");

    await box.scrollTo(100);
    expect(await page.evaluate(() => document.getElementById("box")!.scrollTop)).toBe(4800);

    await box.scrollTo("50%");
    expect(await page.evaluate(() => document.getElementById("box")!.scrollTop)).toBe(2400);

    await box.scrollTo(0);
    expect(await page.evaluate(() => document.getElementById("box")!.scrollTop)).toBe(0);
  });

  it("resolves after the window reaches the requested position when scrolling body", async () => {
    const page = await firstPage(stagehand);
    await page.goto(scrollFixtureUrl);

    const maxScrollY = await page.evaluate(
      () => document.documentElement.scrollHeight - window.innerHeight,
    );
    expect(maxScrollY).toBeGreaterThan(0);

    await page.locator("body").scrollTo(100);
    expect(await page.evaluate(() => window.scrollY)).toBe(maxScrollY);
  });

  it("resolves when the element is already at the requested position", async () => {
    const page = await firstPage(stagehand);
    await page.goto(scrollFixtureUrl);

    await page.locator("#box").scrollTo(0);
    expect(await page.evaluate(() => document.getElementById("box")!.scrollTop)).toBe(0);
  });

  it("scrolls a page in a background tab", async () => {
    const page = await firstPage(stagehand);
    await page.goto(scrollFixtureUrl);
    const front = await stagehand.browser.context.newPage();
    await front.goto("data:text/html,front");

    await page.locator("#box").scrollTo(100);
    expect(await page.evaluate(() => document.getElementById("box")!.scrollTop)).toBe(4800);
  });

  it("resolves when content grows while it scrolls", async () => {
    const page = await firstPage(stagehand);
    await page.goto(
      `data:text/html,${encodeURIComponent(`<!doctype html>
<html>
  <body style="margin: 0">
    <div id="feed" style="height: 200px; overflow: auto">
      <div id="items" style="height: 5000px">feed</div>
    </div>
    <script>
      const feed = document.getElementById("feed");
      const items = document.getElementById("items");
      feed.addEventListener("scroll", () => {
        if (feed.scrollTop + 400 > items.offsetHeight) {
          items.style.height = items.offsetHeight + 2000 + "px";
        }
      });
    </script>
  </body>
</html>`)}`,
    );

    await page.locator("#feed").scrollTo(100);
    expect(
      await page.evaluate(() => document.getElementById("feed")!.scrollTop),
    ).toBeGreaterThanOrEqual(4800);
  });
});
