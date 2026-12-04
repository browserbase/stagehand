import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localBrowser, Stagehand, type Page, type StagehandBrowser } from "../../src/index.js";

describe("native locator click hit testing", () => {
  let browser: StagehandBrowser;
  let stagehand: Stagehand;
  let page: Page;

  beforeAll(async () => {
    browser = await localBrowser.launch({ headless: true, viewport: { width: 1280, height: 720 } });
    stagehand = await Stagehand.create({ browser, logging: { level: "off" } });
    page = (await browser.context.pages())[0] ?? (await browser.context.newPage());
  }, 45_000);

  afterAll(async () => {
    try {
      await stagehand?.close();
    } finally {
      await browser?.close();
    }
  });

  async function loadPage(mode: "clear" | "fixed" | "blocked") {
    const cover =
      mode === "clear"
        ? "display:none"
        : mode === "blocked"
          ? "inset:0"
          : "inset:0 0 auto;height:54px";
    const html = `<!doctype html><title>ready</title>
      <style>
        body { margin:0 }
        header { position:fixed; z-index:1; ${cover} }
        main { padding:400px 0 1500px 86px }
        button { width:83px; height:42px; padding:0 }
        span { display:block; line-height:40px }
      </style>
      <header onmousedown="document.title='wrong press'" onclick="document.title='wrong click'"></header>
      <main><button onclick="document.title=event.isTrusted?'saved':'synthetic'"><span>Save</span></button></main>
      <script>scrollTo(0, document.querySelector("button").getBoundingClientRect().top - 14)</script>`;
    await page.goto("data:text/html," + encodeURIComponent(html));
    await expect(
      page.evaluate(() => document.querySelector("button")?.getBoundingClientRect().top),
    ).resolves.toBe(14);
  }

  it("allows the button's descendant to receive a trusted click", async () => {
    await loadPage("clear");
    await page.locator("button").click();
    await expect(page.title()).resolves.toBe("saved");
  });

  it("does not send the Save click to a fixed header", async () => {
    await loadPage("fixed");
    await page.locator("button").click();
    await expect(page.title()).resolves.toBe("saved");
  });

  it("rejects without pressing a permanent overlay", async () => {
    await loadPage("blocked");
    await expect(page.locator("button").click()).rejects.toThrow(/intercept/i);
    await expect(page.title()).resolves.toBe("ready");
  });
});
