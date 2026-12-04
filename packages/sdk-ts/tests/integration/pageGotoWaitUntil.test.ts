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
      "Navigation was interrupted by another navigation",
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
});
