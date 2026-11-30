import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Stagehand } from "../../src/index.js";
import {
  closeStagehand,
  createStagehand,
  firstPage,
  startFixtureServer,
  type FixtureServer,
} from "./_support.js";

describe("page.setExtraHTTPHeaders", () => {
  let fixture: FixtureServer;
  let stagehand: Stagehand;

  beforeEach(async () => {
    fixture = await startFixtureServer((request) => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.headers),
    }));
    stagehand = await createStagehand();
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
    await fixture.close();
  });

  it("applies headers to navigation requests", async () => {
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.goto(fixture.url);

    const headers = await page.evaluate<Record<string, string>>(() =>
      JSON.parse(document.body.innerText),
    );
    expect(headers["x-page-header"]).toBe("from-page");
  });

  it("updated headers replace previous ones", async () => {
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-first": "yes" });
    await page.goto(fixture.url);
    await page.setExtraHTTPHeaders({ "x-second": "yes" });
    await page.goto(fixture.url);

    const headers = await page.evaluate<Record<string, string>>(() =>
      JSON.parse(document.body.innerText),
    );
    expect(headers["x-second"]).toBe("yes");
    expect(headers["x-first"]).toBeUndefined();
  });

  it("keeps context headers when page headers are set", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.goto(fixture.url);

    const headers = await page.evaluate<Record<string, string>>(() =>
      JSON.parse(document.body.innerText),
    );
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBe("from-page");
  });

  it("keeps page headers when context headers are set later", async () => {
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    await page.goto(fixture.url);

    const headers = await page.evaluate<Record<string, string>>(() =>
      JSON.parse(document.body.innerText),
    );
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBe("from-page");
  });

  it("page headers override context headers with the same name", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({
      "X-Shared-Header": "from-context",
      "x-context-header": "from-context",
    });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-shared-header": "from-page" });
    await page.goto(fixture.url);

    const headers = await page.evaluate<Record<string, string>>(() =>
      JSON.parse(document.body.innerText),
    );
    expect(headers["x-shared-header"]).toBe("from-page");
    expect(headers["x-context-header"]).toBe("from-context");
  });

  it("clearing page headers keeps context headers", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.setExtraHTTPHeaders({});
    await page.goto(fixture.url);

    const headers = await page.evaluate<Record<string, string>>(() =>
      JSON.parse(document.body.innerText),
    );
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBeUndefined();
  });
});

describe("extra HTTP headers in dedicated workers", () => {
  let fixture: FixtureServer;
  let stagehand: Stagehand;

  beforeEach(async () => {
    fixture = await startFixtureServer({
      "/": "<!doctype html><title>worker</title>",
      "/worker.js": {
        headers: { "content-type": "text/javascript" },
        body: 'onmessage = async () => postMessage(await (await fetch("/api/data")).json());',
      },
      "/api/data": (request) => ({
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request.headers),
      }),
    });
    stagehand = await createStagehand();
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
    await fixture.close();
  });

  async function startWorker(page: Awaited<ReturnType<typeof firstPage>>): Promise<void> {
    await page.evaluate(() => {
      (window as unknown as { worker: Worker }).worker = new Worker("/worker.js");
    });
  }

  async function workerFetchHeaders(
    page: Awaited<ReturnType<typeof firstPage>>,
  ): Promise<Record<string, string>> {
    return await page.evaluate(() => {
      const { worker } = window as unknown as { worker: Worker };
      return new Promise<Record<string, string>>((resolve) => {
        worker.onmessage = (event) => resolve(event.data as Record<string, string>);
        worker.postMessage("fetch");
      });
    });
  }

  it("applies context and page headers to requests a worker makes", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.goto(fixture.url);
    await startWorker(page);

    const headers = await workerFetchHeaders(page);
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBe("from-page");
  });

  it("applies headers set after the worker started", async () => {
    const page = await firstPage(stagehand);
    await page.goto(fixture.url);
    await startWorker(page);
    expect((await workerFetchHeaders(page))["x-context-header"]).toBeUndefined();
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });

    const headers = await workerFetchHeaders(page);
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBe("from-page");
  });
});
