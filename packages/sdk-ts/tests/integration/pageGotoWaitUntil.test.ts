import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Stagehand } from "../../src/index.js";
import {
  closeStagehand,
  createStagehand,
  firstPage,
  startFixtureServer,
  type FixtureServer,
} from "./_support.js";

describe("Page navigation waitUntil", () => {
  let fixtureServer: FixtureServer;
  let stagehand: Stagehand;
  let onPageNavigationReady: (() => void) | undefined;
  let releasePageNavigation: (() => void) | undefined;
  let onDelayedLinkRequested: (() => void) | undefined;
  let releaseDelayedLink: (() => void) | undefined;

  beforeAll(async () => {
    fixtureServer = await startFixtureServer({
      "/rewrites-history": `<!doctype html><script>
        addEventListener("beforeunload", () => history.replaceState(null, ""));
      </script>`,
      "/destination": '<!doctype html><title>loading</title><script src="/slow.js"></script>',
      "/delayed-document": async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return "<!doctype html><title>delayed</title>";
      },
      "/replacement": "<!doctype html><title>replacement</title>",
      "/link-source": `<!doctype html><title>source</title>
        <a href="/pending-link-document">Open the delayed page</a>`,
      "/pending-link-document": async () => {
        await new Promise<void>((resolve) => {
          releaseDelayedLink = resolve;
          onDelayedLinkRequested?.();
        });
        return "<!doctype html><title>delayed</title>";
      },
      "/page-navigation-source": `<!doctype html><title>source</title><button>Continue</button>
        <script>
          fetch("/navigation-trigger").then(() => location.href = "/replacement");
        </script>`,
      "/navigation-trigger": async () => {
        const released = new Promise<void>((resolve) => {
          releasePageNavigation = resolve;
        });
        onPageNavigationReady?.();
        await released;
        return "continue";
      },
      "/pending-document": async () => {
        releasePageNavigation?.();
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return "<!doctype html><title>pending</title>";
      },
      "/cached-first": `<!doctype html><title>first</title><script>
        addEventListener("pageshow", event => {
          document.documentElement.dataset.restored = String(event.persisted);
        });
      </script>`,
      "/cached-second": `<!doctype html><title>second</title><script>
        addEventListener("pageshow", event => {
          document.documentElement.dataset.restored = String(event.persisted);
        });
      </script>`,
      "/slow.js": async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return {
          headers: { "content-type": "text/javascript" },
          body: "document.title = 'loaded'",
        };
      },
    });
    stagehand = await createStagehand();
  });

  afterAll(async () => {
    await closeStagehand(stagehand);
    await fixtureServer.close();
  });

  it("waits for load when the outgoing page rewrites its history", async () => {
    const page = await firstPage(stagehand);
    await page.goto(`${fixtureServer.url}rewrites-history`);

    await page.goto(`${fixtureServer.url}destination`, {
      waitUntil: "load",
    });

    await expect(page.evaluate("document.readyState")).resolves.toBe("complete");
    await expect(page.title()).resolves.toBe("loaded");
  });

  it("rejects an active command when a new command replaces it", async () => {
    const page = await firstPage(stagehand);
    const firstNavigation = page.goto(`${fixtureServer.url}delayed-document`, {
      waitUntil: "load",
    });
    const firstRejected = expect(firstNavigation).rejects.toThrow(
      "Navigation was superseded by a new request",
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    const replacement = page.goto(`${fixtureServer.url}replacement`, {
      waitUntil: "load",
    });

    await Promise.all([firstRejected, replacement]);
    await expect(page.title()).resolves.toBe("replacement");
  });

  it.each(["domcontentloaded", "load", "networkidle"] as const)(
    "completes cached back and forward navigation with waitUntil %s",
    async (waitUntil) => {
      const page = await stagehand.browser.context.newPage();
      try {
        await page.goto(`${fixtureServer.url}cached-first`, { waitUntil: "load" });
        await page.goto(`${fixtureServer.url}cached-second`, { waitUntil: "load" });

        await expect(page.goBack({ waitUntil, timeout: 5_000 })).resolves.toBeNull();
        await expect(page.title()).resolves.toBe("first");
        await expect(page.evaluate("document.documentElement.dataset.restored")).resolves.toBe(
          "true",
        );

        await expect(page.goForward({ waitUntil, timeout: 5_000 })).resolves.toBeNull();
        await expect(page.title()).resolves.toBe("second");
        await expect(page.evaluate("document.documentElement.dataset.restored")).resolves.toBe(
          "true",
        );
      } finally {
        await page.close();
      }
    },
  );

  it.each(["goto", "reload"] as const)(
    "completes %s after clicking a delayed link",
    async (method) => {
      const page = await firstPage(stagehand);
      const requested = new Promise<void>((resolve) => {
        onDelayedLinkRequested = resolve;
      });
      try {
        await page.goto(`${fixtureServer.url}link-source`);
        await page.locator("a").click();
        await requested;

        // Keep the earlier navigation pending until the replacement command finishes.
        const response =
          method === "goto"
            ? await page.goto(`${fixtureServer.url}replacement`, { waitUntil: "load" })
            : await page.reload({ waitUntil: "load" });

        expect(response?.status()).toBe(200);
        await expect(page.url()).resolves.toBe(response?.url());
        await expect(page.evaluate("document.readyState")).resolves.toBe("complete");
        await expect(page.title()).resolves.toBe(method === "goto" ? "replacement" : "source");
      } finally {
        releaseDelayedLink?.();
        releaseDelayedLink = undefined;
        onDelayedLinkRequested = undefined;
      }
    },
  );

  it("rejects a pending command replaced by a page-started navigation", async () => {
    const page = await firstPage(stagehand);
    const requested = new Promise<void>((resolve) => {
      onPageNavigationReady = resolve;
    });
    try {
      await page.goto(`${fixtureServer.url}page-navigation-source`);
      await requested;
      await page.locator("button").click();
      // Chrome can cancel the command before the watcher can identify its loader.
      await expect(
        page.goto(`${fixtureServer.url}pending-document`, {
          waitUntil: "load",
          timeout: 5_000,
        }),
      ).rejects.toThrow(/Navigation was interrupted by another navigation|net::ERR_ABORTED/);
      await page.waitForFunction("document.title === 'replacement'");
      await expect(page.url()).resolves.toBe(`${fixtureServer.url}replacement`);
    } finally {
      releasePageNavigation?.();
      releasePageNavigation = undefined;
      onPageNavigationReady = undefined;
    }
  });
});

describe("Page navigation after the requested document appears", () => {
  let fixtureServer: FixtureServer;
  let stagehand: Stagehand;
  let downloadsPath: string;
  let downloadSequence = 0;
  let releaseImage: (() => void) | undefined;

  beforeAll(async () => {
    downloadsPath = await mkdtemp(path.join(tmpdir(), "stagehand-navigation-downloads-"));
    fixtureServer = await startFixtureServer({
      "/interactive": `<!doctype html><title>interactive</title>
        <a id="link" href="/replacement">Navigate</a>
        <form method="GET" action="/replacement"><button id="get">Submit GET</button></form>
        <form method="POST" action="/replacement"><button id="post">Submit POST</button></form>
        <a id="download" href="/attachment">Download</a>
        <a id="explicit-download" href="/attachment" download>Download with attribute</a>
        <img src="/pending-image">`,
      "/pending-image": async () => {
        await new Promise<void>((resolve) => {
          releaseImage = resolve;
        });
        return {
          headers: { "content-type": "image/svg+xml" },
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        };
      },
      "/replacement": "<!doctype html><title>replacement</title>",
      "/attachment": () => ({
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="navigation-${++downloadSequence}.txt"`,
        },
        body: "Local navigation fixture",
      }),
      "/script": '<!doctype html><script>location.replace("/replacement")</script>',
      "/inline-form": `<!doctype html><form method="POST" action="/replacement"></form>
        <script>document.forms[0].submit()</script>`,
      "/onload-form": `<!doctype html><form method="POST" action="/replacement"></form>
        <script>window.onload = () => document.forms[0].submit()</script>`,
      "/onload-link": `<!doctype html><a href="/replacement">Continue</a>
        <script>window.onload = () => document.links[0].click()</script>`,
      "/onload-location": `<!doctype html><script>
        window.onload = () => location.href = "/replacement"
      </script>`,
      "/meta": '<!doctype html><meta http-equiv="refresh" content="0;url=/replacement">',
      "/header": {
        headers: { refresh: "0;url=/replacement" },
        body: "<!doctype html><title>redirect</title>",
      },
    });
    stagehand = await createStagehand({ browser: { acceptDownloads: true, downloadsPath } });
  });

  afterAll(async () => {
    releaseImage?.();
    await closeStagehand(stagehand);
    await fixtureServer?.close();
    if (downloadsPath) await rm(downloadsPath, { recursive: true, force: true });
  });

  async function startPendingNavigation(waitUntil: "load" | "networkidle") {
    const page = await stagehand.browser.context.newPage();
    let settled = false;
    const completion = page
      .goto(`${fixtureServer.url}interactive`, { waitUntil, timeout: 10_000 })
      .then(
        (response) => ({ response, error: undefined }),
        (error: unknown) => ({
          response: null,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .finally(() => {
        settled = true;
      });
    try {
      await page.waitForFunction(
        'document.title === "interactive" && document.readyState === "interactive"',
      );
      await expect.poll(() => releaseImage !== undefined).toBe(true);
      expect(settled).toBe(false);
      return { page, completion };
    } catch (error) {
      releaseImage?.();
      releaseImage = undefined;
      await page.close();
      throw error;
    }
  }

  async function waitForDownload(existingFiles: Set<string>) {
    await expect
      .poll(
        async () =>
          (await readdir(downloadsPath)).some(
            (file) => !existingFiles.has(file) && file.endsWith(".txt"),
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
  }

  it("reports a download when goto targets an attachment directly", async () => {
    const existingFiles = new Set(await readdir(downloadsPath));
    const page = await stagehand.browser.context.newPage();
    try {
      const originalUrl = await page.url();
      await expect(page.goto(`${fixtureServer.url}attachment`)).rejects.toThrow(
        "Download is starting",
      );
      await waitForDownload(existingFiles);
      await expect(page.url()).resolves.toBe(originalUrl);
    } finally {
      await page.close();
    }
  });

  it("waits for a form redirect when a download marks the outgoing page complete", async () => {
    const existingFiles = new Set(await readdir(downloadsPath));
    const { page, completion } = await startPendingNavigation("load");
    try {
      // A normal download link reproduces the same gap as a redirect. Chrome
      // marks the page complete without firing load while the image is pending.
      await page.locator("#download").click();
      await waitForDownload(existingFiles);
      await page.evaluate('setTimeout(() => document.getElementById("post").form.submit(), 350)');
      expect((await completion).error).toBeUndefined();
      await expect(page.title()).resolves.toBe("replacement");
    } finally {
      releaseImage?.();
      releaseImage = undefined;
      await page.close();
    }
  });

  it("still rejects a committed navigation superseded by a second goto", async () => {
    const { page, completion } = await startPendingNavigation("load");
    try {
      await page.goto(`${fixtureServer.url}replacement`);
      expect((await completion).error).toBe("Navigation was superseded by a new request");
      await expect(page.title()).resolves.toBe("replacement");
    } finally {
      releaseImage?.();
      releaseImage = undefined;
      await page.close();
    }
  });

  describe.each(["load", "networkidle"] as const)("while waiting for %s", (waitUntil) => {
    it.each(["link", "get", "post"])("follows a later %s replacement", async (selector) => {
      const { page, completion } = await startPendingNavigation(waitUntil);
      try {
        await page.locator(`#${selector}`).click();

        const result = await completion;
        expect(result.error).toBeUndefined();
        expect(result.response?.url()).toBe(`${fixtureServer.url}interactive`);
        expect(new URL(await page.url()).pathname).toBe("/replacement");
        await expect(page.evaluate("document.readyState")).resolves.toBe("complete");
      } finally {
        releaseImage?.();
        releaseImage = undefined;
        await page.close();
      }
    });

    it.each(["download", "explicit-download"])(
      "keeps waiting when a %s leaves the document in place",
      async (selector) => {
        const existingFiles = new Set(await readdir(downloadsPath));
        const { page, completion } = await startPendingNavigation(waitUntil);
        try {
          await page.locator(`#${selector}`).click();
          await waitForDownload(existingFiles);
          await expect(page.title()).resolves.toBe("interactive");
          releaseImage?.();

          const result = await completion;
          expect(result.error).toBeUndefined();
          expect(result.response?.url()).toBe(`${fixtureServer.url}interactive`);
          await expect(page.evaluate("document.readyState")).resolves.toBe("complete");
        } finally {
          releaseImage?.();
          releaseImage = undefined;
          await page.close();
        }
      },
    );
  });

  describe.each(["domcontentloaded", "load", "networkidle"] as const)(
    "automatic follow-ups with waitUntil %s",
    (waitUntil) => {
      it.each(["inline-form", "onload-form", "onload-link", "onload-location"])(
        "allows %s",
        async (kind) => {
          const page = await stagehand.browser.context.newPage();
          try {
            await page.goto(`${fixtureServer.url}${kind}`, { waitUntil });
            // An earlier milestone can finish before the page triggers the follow-up.
            if (waitUntil !== "networkidle") {
              await page.waitForFunction('document.title === "replacement"');
            }
            await expect(page.url()).resolves.toBe(`${fixtureServer.url}replacement`);
          } finally {
            await page.close();
          }
        },
      );
    },
  );

  it.each(["script", "meta", "header"])("allows an automatic %s redirect", async (kind) => {
    const page = await stagehand.browser.context.newPage();
    try {
      await page.goto(`${fixtureServer.url}${kind}`, { waitUntil: "networkidle" });
      await expect(page.url()).resolves.toBe(`${fixtureServer.url}replacement`);
      await expect(page.title()).resolves.toBe("replacement");
    } finally {
      await page.close();
    }
  });
});
