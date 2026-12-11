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

type WorkerWindow = {
  workerHeaders: Record<string, string>[];
  fetchFromWorker: () => void;
};

describe("extra HTTP headers in dedicated workers", () => {
  let fixture: FixtureServer;
  let stagehand: Stagehand;

  beforeEach(async () => {
    fixture = await startFixtureServer({
      "/": `<!doctype html><title>worker</title><script>
        const worker = new Worker("/worker.js");
        window.workerHeaders = [];
        worker.onmessage = (event) => window.workerHeaders.push(event.data);
        window.fetchFromWorker = () => worker.postMessage("fetch");
      </script>`,
      "/worker.js": {
        headers: { "content-type": "text/javascript" },
        body: `const report = async () => postMessage(await (await fetch("/api/data")).json());
onmessage = report;
report();`,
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

  /** Resolves with the headers of the worker's n-th request, counted from zero. */
  async function workerRequestHeaders(
    page: Awaited<ReturnType<typeof firstPage>>,
    index: number,
  ): Promise<Record<string, string>> {
    await expect
      .poll(
        () =>
          page.evaluate<boolean, number>(
            (i) => (window as unknown as WorkerWindow).workerHeaders.length > i,
            index,
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
    return page.evaluate<Record<string, string>, number>(
      (i) => (window as unknown as WorkerWindow).workerHeaders[i]!,
      index,
    );
  }

  it("applies headers to the first request a worker makes", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    // The page starts the worker while it loads, and the worker fetches as soon as it runs.
    await page.goto(fixture.url);

    const headers = await workerRequestHeaders(page, 0);
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBe("from-page");
  });

  it("applies headers set after the worker started", async () => {
    const page = await firstPage(stagehand);
    await page.goto(fixture.url);
    expect((await workerRequestHeaders(page, 0))["x-context-header"]).toBeUndefined();

    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.evaluate(() => (window as unknown as WorkerWindow).fetchFromWorker());

    const headers = await workerRequestHeaders(page, 1);
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBe("from-page");
  });

  it("applies a context header changed after the worker started", async () => {
    const page = await firstPage(stagehand);
    await page.goto(fixture.url);
    await workerRequestHeaders(page, 0);

    // Only the context changes here; the page never gets headers of its own.
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    await page.evaluate(() => (window as unknown as WorkerWindow).fetchFromWorker());

    const headers = await workerRequestHeaders(page, 1);
    expect(headers["x-context-header"]).toBe("from-context");
  });

  it("keeps context headers on a worker when page headers are cleared", async () => {
    await stagehand.browser.context.setExtraHTTPHeaders({ "x-context-header": "from-context" });
    const page = await firstPage(stagehand);
    await page.setExtraHTTPHeaders({ "x-page-header": "from-page" });
    await page.goto(fixture.url);
    await workerRequestHeaders(page, 0);

    await page.setExtraHTTPHeaders({});
    await page.evaluate(() => (window as unknown as WorkerWindow).fetchFromWorker());

    const headers = await workerRequestHeaders(page, 1);
    expect(headers["x-context-header"]).toBe("from-context");
    expect(headers["x-page-header"]).toBeUndefined();
  });
});
