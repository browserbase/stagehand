import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Page, Stagehand } from "../../src/index.js";
import {
  closeStagehand,
  createStagehand,
  firstPage,
  startFixtureServer,
  type FixtureServer,
} from "./_support.js";

describe("context.setExtraHTTPHeaders", () => {
  let fixture: FixtureServer;
  let stagehand: Stagehand;

  beforeEach(async () => {
    fixture = await startFixtureServer((request) => ({
      body: String(request.headers["x-stagehand-test"] ?? "missing"),
    }));
    stagehand = await createStagehand();
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
    await fixture.close();
  });

  it("applies headers to navigation requests", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-stagehand-test": "yes" });
    const page = await firstPage(stagehand);
    await page.goto(fixture.url);

    await expect(page.locator("body").innerText()).resolves.toBe("yes");
  });
});

describe("context.setExtraHTTPHeaders in cross-site iframes", () => {
  let fixture: FixtureServer;
  let stagehand: Stagehand;
  let childFetchHeaders: Record<string, string | string[] | undefined> | undefined;

  beforeEach(async () => {
    childFetchHeaders = undefined;
    fixture = await startFixtureServer({
      "/": () => {
        const childUrl = new URL("/child", fixture.url);
        childUrl.hostname = "child.test";
        return `<!doctype html><iframe src="${childUrl.href}"></iframe>`;
      },
      "/child":
        '<!doctype html><button id="child" onclick="fetch(\'/child-fetch\')">Child action</button>',
      "/child-fetch": (request) => {
        childFetchHeaders = request.headers;
        return "ok";
      },
    });
    stagehand = await createStagehand({
      browser: {
        args: ["--host-resolver-rules=MAP child.test 127.0.0.1", "--site-per-process"],
      },
    });
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
    await fixture.close();
  });

  // The click runs after Stagehand adopts the iframe's own CDP session, so the fetch
  // reflects the headers that session ends up with rather than the pre-adoption ones.
  it("applies headers to requests the iframe sends after it loads", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-stagehand-test": "yes" });
    const page = await firstPage(stagehand);
    await page.goto(fixture.url);
    await page.locator("iframe >> #child").click();

    await expect.poll(() => childFetchHeaders).toBeDefined();
    expect(childFetchHeaders?.["x-stagehand-test"]).toBe("yes");
  });

  it("layers page headers on top of context headers in the iframe", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-stagehand-test": "yes" });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.goto(fixture.url);
    await page.locator("iframe >> #child").click();

    await expect.poll(() => childFetchHeaders).toBeDefined();
    expect(childFetchHeaders?.["x-stagehand-test"]).toBe("yes");
    expect(childFetchHeaders?.["x-page-header"]).toBe("from-page");
  });
});

describe("extra HTTP headers on cross-site iframe startup requests", () => {
  let fixture: FixtureServer;
  let stagehand: Stagehand;
  let requests: Array<{ host: string; phase: string; headers: IncomingHttpHeaders }>;

  const childDocument = `<!doctype html>
<script>fetch("/api?phase=immediate")</script>
<button id="later">Fetch later</button>
<script>
  document.querySelector("#later").onclick = () => fetch("/api?phase=later");
</script>`;

  const siteUrl = (hostname: string, pathname: string) => {
    const url = new URL(pathname, fixture.url);
    url.hostname = hostname;
    return url.href;
  };

  const insertIframe = (page: Page, src: string) =>
    page.evaluate((url: string) => {
      const iframe = document.createElement("iframe");
      iframe.src = url;
      document.body.append(iframe);
    }, src);

  const apiRequest = async (host: string, phase: string, index = 0) => {
    await expect
      .poll(() => requests.filter((r) => r.host === host && r.phase === phase).length)
      .toBeGreaterThan(index);
    const headers = requests.filter((r) => r.host === host && r.phase === phase)[index]!.headers;
    return {
      "x-context": headers["x-context"],
      "x-page": headers["x-page"],
      "x-shared": headers["x-shared"],
    };
  };

  const record = (request: IncomingMessage, phase: string) => {
    requests.push({
      host: new URL(`http://${request.headers.host}`).hostname,
      phase,
      headers: request.headers,
    });
  };

  const bothLayers = { "x-context": "context-v1", "x-page": "page-v1", "x-shared": "page-v1" };

  beforeEach(async () => {
    requests = [];
    fixture = await startFixtureServer({
      "/": "<!doctype html><title>parent</title>",
      "/child": (request) => {
        record(request, "document");
        return childDocument;
      },
      "/nested": () =>
        `<!doctype html><iframe src="${siteUrl("grandchild.test", "/child")}"></iframe>`,
      "/api": (request) => {
        const url = new URL(request.url ?? "/", "http://fixture.invalid");
        record(request, url.searchParams.get("phase") ?? "");
        return "ok";
      },
    });
    stagehand = await createStagehand({
      browser: {
        args: [
          "--host-resolver-rules=MAP child.test 127.0.0.1,MAP grandchild.test 127.0.0.1",
          "--site-per-process",
          "--no-proxy-server",
        ],
      },
    });
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
    await fixture.close();
  });

  async function pageWithBothLayers() {
    const context = stagehand.browser.context;
    const page = await firstPage(stagehand);
    await context.setExtraHTTPHeaders({ "x-context": "context-v1", "X-Shared": "context-v1" });
    await page.setExtraHTTPHeaders({ "x-page": "page-v1", "x-shared": "page-v1" });
    await page.goto(fixture.url);
    return page;
  }

  it("sends both layers on the first fetch of a cross-site iframe", async () => {
    const page = await pageWithBothLayers();
    await insertIframe(page, siteUrl("child.test", "/child"));

    await expect(apiRequest("child.test", "immediate")).resolves.toEqual(bothLayers);
    await page.locator("iframe >> #later").click();
    await expect(apiRequest("child.test", "later")).resolves.toEqual(bothLayers);
  });

  it("sends both layers on the first fetch of a nested cross-site iframe", async () => {
    const page = await pageWithBothLayers();
    await insertIframe(page, siteUrl("child.test", "/nested"));

    await expect(apiRequest("grandchild.test", "document")).resolves.toEqual(bothLayers);
    await expect(apiRequest("grandchild.test", "immediate")).resolves.toEqual(bothLayers);
  });

  it("keeps page-only and context-only headers apart, and two pages' overrides isolated", async () => {
    const context = stagehand.browser.context;
    const pageOnly = await firstPage(stagehand);
    await pageOnly.setExtraHTTPHeaders({ "x-page": "page-only" });
    await pageOnly.goto(fixture.url);
    await insertIframe(pageOnly, siteUrl("child.test", "/child"));
    await expect(apiRequest("child.test", "immediate")).resolves.toEqual({
      "x-context": undefined,
      "x-page": "page-only",
      "x-shared": undefined,
    });
    await pageOnly.setExtraHTTPHeaders({});

    await context.setExtraHTTPHeaders({ "x-context": "context-only" });
    const contextOnly = await context.newPage();
    await contextOnly.goto(fixture.url);
    await insertIframe(contextOnly, siteUrl("grandchild.test", "/child"));
    await expect(apiRequest("grandchild.test", "immediate")).resolves.toEqual({
      "x-context": "context-only",
      "x-page": undefined,
      "x-shared": undefined,
    });

    await context.setExtraHTTPHeaders({ "x-context": "context-v1", "x-shared": "context-v1" });
    await pageOnly.setExtraHTTPHeaders({ "x-page": "page-a", "x-shared": "page-a" });
    await contextOnly.setExtraHTTPHeaders({ "x-page": "page-b", "x-shared": "page-b" });
    await insertIframe(pageOnly, siteUrl("child.test", "/child"));
    await insertIframe(contextOnly, siteUrl("grandchild.test", "/child"));
    await expect(apiRequest("child.test", "immediate", 1)).resolves.toEqual({
      "x-context": "context-v1",
      "x-page": "page-a",
      "x-shared": "page-a",
    });
    await expect(apiRequest("grandchild.test", "immediate", 1)).resolves.toEqual({
      "x-context": "context-v1",
      "x-page": "page-b",
      "x-shared": "page-b",
    });
  });

  it("sends current headers after iframe removal, recreation and a process swap", async () => {
    const page = await pageWithBothLayers();
    await insertIframe(page, siteUrl("child.test", "/child"));
    await expect(apiRequest("child.test", "immediate")).resolves.toEqual(bothLayers);

    await page.evaluate(() => document.querySelector("iframe")?.remove());
    await page.setExtraHTTPHeaders({ "x-page": "page-v2", "X-SHARED": "page-v2" });
    await insertIframe(page, siteUrl("child.test", "/child"));
    const current = { "x-context": "context-v1", "x-page": "page-v2", "x-shared": "page-v2" };
    await expect(apiRequest("child.test", "immediate", 1)).resolves.toEqual(current);

    // Navigating the iframe to another site moves it into a new renderer process.
    await page.evaluate(
      (src: string) => {
        document.querySelector("iframe")!.src = src;
      },
      siteUrl("grandchild.test", "/child"),
    );
    await expect(apiRequest("grandchild.test", "immediate")).resolves.toEqual(current);
  });
});
