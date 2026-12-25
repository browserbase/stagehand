import { createServer } from "node:http";
import { describe, it } from "vitest";
import { chromium, type Page } from "playwright";
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import { createPlaywrightCompatRuntime } from "../src/facade/runtime.js";

// Times facade getByRole on a page with about 10,000 elements, with the
// in-page step (as servers without native role matching run it) and with
// native role matching, next to the SDK's own getByRole. Skipped by default:
//   FACADE_ROLE_BENCH=1 pnpm --dir packages/integrations/core test:browser facade-role-cost
// Build the workspace first (pnpm build) so the Stagehand session is current.

const { evaluateWithRoleMatches } = await import(
  new URL("../../../extension/understudy/roleMatchEvaluation.ts", import.meta.url).href
);
const { evaluateWithShadowRoots } = await import(
  new URL("../../../extension/understudy/shadowRootEvaluation.ts", import.meta.url).href
);
const { Progress } = await import(
  new URL("../../../extension/understudy/progress.ts", import.meta.url).href
);

const rows = Array.from(
  { length: 2000 },
  (_, i) =>
    `<div id="row-${i}" class="row item item-${i % 7}" data-index="${i}" data-kind="product listing" style="padding:1px">` +
    `<span class="label">Item ${i}</span><a href="#i${i}" class="link" title="Open item ${i}">Open</a>` +
    `<button class="btn" data-id="${i}" aria-label="Add item ${i}">+</button>` +
    `<input class="qty" name="qty-${i}" value="1"></div>`,
);
const html = `<main>${rows.join("")}</main><div id="late-slot"></div>`;

const median = async (runs: number, work: () => Promise<unknown>): Promise<number> => {
  const times: number[] = [];
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    await work();
    times.push(performance.now() - start);
  }
  return Math.round(times.sort((a, b) => a - b)[Math.floor(runs / 2)]!);
};

type Mode = "in-page, bare page" | "in-page, server path" | "native role matching";

const facadeFor = async (page: Page, mode: Mode) => {
  const cdp = await page.context().newCDPSession(page);
  const contexts = new Map<number, string>();
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.auxData?.isDefault) contexts.set(context.id, String(context.auxData.frameId));
  });
  await cdp.send("Runtime.enable");
  const mainFrameId = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
  const rawPage =
    mode === "in-page, bare page"
      ? page
      : new Proxy(page, {
          get: (target, property) =>
            property === "pageId" ? "bench" : Reflect.get(target, property, target),
        });
  const hooks =
    mode === "native role matching"
      ? {
          evaluateWithRoleMatches: async (_id: string, queries: unknown[], source: string) => {
            const contextId = [...contexts].filter(([, frame]) => frame === mainFrameId).pop()?.[0];
            const progress = new Progress("bench", 0);
            try {
              return await evaluateWithRoleMatches(cdp, contextId, source, queries, progress);
            } finally {
              progress.dispose();
            }
          },
        }
      : mode === "in-page, server path"
        ? {
            evaluateWithShadowRoots: (_id: string, source: string) =>
              evaluateWithShadowRoots(
                cdp,
                (expression: string) => page.evaluate(expression),
                source,
              ),
          }
        : {};
  const runtime = await createPlaywrightCompatRuntime({
    page: rawPage,
    context: { pages: async () => [rawPage] },
    ...hooks,
  } as unknown as Parameters<typeof createPlaywrightCompatRuntime>[0]);
  return runtime.page as Pick<Page, "getByRole">;
};

describe.skipIf(!process.env.FACADE_ROLE_BENCH)("facade getByRole cost", () => {
  it("times named, broad and waiting queries", async () => {
    const browser = await chromium.launch({
      ...(process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL ?? "chrome" }),
      headless: true,
    });
    const results: Record<string, unknown>[] = [];
    try {
      for (const mode of [
        "in-page, bare page",
        "in-page, server path",
        "native role matching",
      ] as const) {
        const page = await browser.newPage();
        await page.setContent(html);
        const facade = await facadeFor(page, mode);
        results.push({
          mode,
          elements: await page.evaluate(() => document.querySelectorAll("*").length),
          namedMs: await median(7, () =>
            facade.getByRole("button", { name: "Add item 1999", exact: true }).count(),
          ),
          allButtonsMs: await median(5, () => facade.getByRole("button").count()),
          waitFor300msMs: await median(3, async () => {
            await page.evaluate(() => {
              const slot = document.getElementById("late-slot")!;
              slot.innerHTML = "";
              setTimeout(() => (slot.innerHTML = "<button>Late</button>"), 300);
            });
            await facade.getByRole("button", { name: "Late", exact: true }).textContent();
          }),
        });
        await page.close();
      }
    } finally {
      await browser.close();
    }

    const server = createServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const stagehandBrowser = await localBrowser.launch({ headless: true });
    const stagehand = await Stagehand.create({
      browser: stagehandBrowser,
      model: { generate: async () => Promise.reject(new Error("no model")) },
      logging: { level: "off" },
    } as never);
    try {
      const page = (await stagehand.browser.context.activePage())!;
      await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
      results.push({
        mode: "SDK page.getByRole()",
        namedMs: await median(5, () =>
          page.getByRole("button", { name: "Add item 1999", exact: true }).count(),
        ),
      });
    } finally {
      await stagehand.close();
      await stagehandBrowser.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    process.stdout.write(`${results.map((row) => JSON.stringify(row)).join("\n")}\n`);
  }, 180_000);
});
