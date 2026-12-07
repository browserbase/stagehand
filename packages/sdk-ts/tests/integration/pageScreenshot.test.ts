import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenshotOptions, Stagehand } from "../../src/index.js";
import { closeStagehand, createStagehand, firstPage } from "./_support.js";

type Point = { x: number; y: number };

async function inspectScreenshotPixels(
  page: Awaited<ReturnType<typeof firstPage>>,
  bytes: Uint8Array,
  points: Point[],
  expected: [number, number, number],
  tolerance = 0,
) {
  return page.evaluate(
    async ({ dataUrl, points, expected, tolerance }) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      const matchesAt = (index: number) =>
        Math.abs(pixels[index]! - expected[0]) <= tolerance &&
        Math.abs(pixels[index + 1]! - expected[1]) <= tolerance &&
        Math.abs(pixels[index + 2]! - expected[2]) <= tolerance;
      let matchingPixels = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        if (matchesAt(index)) matchingPixels += 1;
      }
      return {
        matchingPixels,
        pointMatches: points.map(({ x, y }) => matchesAt((y * image.width + x) * 4)),
      };
    },
    {
      dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
      points,
      expected,
      tolerance,
    },
  );
}

describe("Page.screenshot options", () => {
  let stagehand: Stagehand;

  beforeEach(async () => {
    stagehand = await createStagehand();
  });

  afterEach(async () => {
    await closeStagehand(stagehand);
  });

  it("uses CSS-pixel dimensions for un-clipped high-DPI screenshots", async () => {
    const page = await firstPage(stagehand);
    await page.setViewportSize(400, 300, { deviceScaleFactor: 2 });
    await page.goto(
      `data:text/html,${encodeURIComponent(`
        <style>body{margin:0}div{height:500px}</style>
        <div style="background:red"></div>
        <div style="background:lime"></div>
        <div style="background:blue"></div>
      `)}`,
    );
    await page.evaluate(() => window.scrollTo(0, 600));

    const dimensions = (bytes: Uint8Array): [number, number] => {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return [view.getUint32(16), view.getUint32(20)];
    };
    const viewport = await page.screenshot({ type: "png", scale: "css" });
    const fullPage = await page.screenshot({ type: "png", scale: "css", fullPage: true });

    expect(dimensions(viewport)).toEqual([400, 300]);
    expect(dimensions(fullPage)).toEqual([400, 1500]);
    await expect(
      inspectScreenshotPixels(page, viewport, [{ x: 200, y: 150 }], [0, 255, 0]),
    ).resolves.toMatchObject({ pointMatches: [true] });

    const deviceScale = await page.screenshot({ type: "png", scale: "device" });
    expect(dimensions(deviceScale)).toEqual([800, 600]);
  });

  it("rejects clip combined with fullPage", async () => {
    const page = await firstPage(stagehand);
    await page.goto("data:text/html,<body>test</body>");

    await expect(
      page.screenshot({ fullPage: true, clip: { x: 0, y: 0, width: 100, height: 100 } }),
    ).rejects.toThrow(/fullPage and clip/i);
  });

  it("rejects unsupported image types", async () => {
    const page = await firstPage(stagehand);
    await page.goto("data:text/html,<body>test</body>");

    await expect(page.screenshot({ type: "webp" } as unknown as ScreenshotOptions)).rejects.toThrow(
      /expected one of.*png.*jpeg/i,
    );
  });

  it("rejects jpeg quality for png screenshots", async () => {
    const page = await firstPage(stagehand);
    await page.goto("data:text/html,<body>test</body>");

    await expect(page.screenshot({ type: "png", quality: 50 })).rejects.toThrow(/quality/i);
  });

  it("writes advanced screenshots and removes temporary overlays", async () => {
    const page = await firstPage(stagehand);
    const outputPath = path.join(os.tmpdir(), `stagehand-screenshot-${Date.now()}.jpeg`);
    await page.goto(
      `data:text/html,${encodeURIComponent(`<style>.mask { width:80px;height:80px;background:green }</style><div class="mask"></div><input autofocus>`)}`,
    );
    const stylesBefore = await page.evaluate(() => ({
      bodyBorder: getComputedStyle(document.body).border,
      maskBackground: getComputedStyle(document.querySelector(".mask")!).backgroundColor,
    }));

    try {
      const bytes = await page.screenshot({
        animations: "disabled",
        caret: "hide",
        clip: { x: 0, y: 0, width: 200, height: 200 },
        mask: [page.locator(".mask")],
        maskColor: "rgba(255, 0, 0, 0.4)",
        omitBackground: true,
        path: outputPath,
        quality: 80,
        scale: "css",
        style: "body { border: 3px solid black; }",
        type: "jpeg",
      });

      expect(bytes.length).toBeGreaterThan(0);
      expect((await fs.stat(outputPath)).size).toBe(bytes.length);
      await expect(
        page.evaluate(() => ({
          bodyBorder: getComputedStyle(document.body).border,
          maskBackground: getComputedStyle(document.querySelector(".mask")!).backgroundColor,
        })),
      ).resolves.toEqual(stylesBefore);
    } finally {
      await fs.rm(outputPath, { force: true });
    }
  });

  it("masks elements inside the dialog top layer", async () => {
    const page = await firstPage(stagehand);
    await page.goto(
      `data:text/html,${encodeURIComponent(`<style>
        #dialog { width: 240px; height: 150px; transform: translate(35px, 25px) perspective(450px) rotateY(24deg) rotateX(8deg) rotate(4deg); transform-origin: top left; scale: 1.15; }
        #secret { position: relative; width: 160px; height: 70px; background: green; }
        .probe { position: absolute; width: 1px; height: 1px; }
        .tl { left: 8px; top: 8px; } .tr { right: 8px; top: 8px; }
        .br { right: 8px; bottom: 8px; } .bl { left: 8px; bottom: 8px; }
      </style><dialog id="dialog"><div id="secret">top-layer<span class="probe tl"></span><span class="probe tr"></span><span class="probe br"></span><span class="probe bl"></span></div></dialog><script>dialog.showModal(); dialog.getBoundingClientRect(); dialog.style.transition = "transform 30s linear"</script>`)}`,
    );

    const secret = page.locator("#secret");
    const probeCenters = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".probe")).map((probe) => {
        const rect = probe.getBoundingClientRect();
        return {
          x: Math.floor(rect.left + rect.width / 2),
          y: Math.floor(rect.top + rect.height / 2),
        };
      }),
    );
    const bytes = await page.screenshot({
      mask: [secret],
      maskColor: "#ff00ff",
      scale: "css",
    });
    expect(bytes.length).toBeGreaterThan(0);
    const maskPixels = await inspectScreenshotPixels(page, bytes, probeCenters, [255, 0, 255], 15);
    expect(maskPixels.matchingPixels).toBeGreaterThan(100);
    expect(maskPixels.pointMatches).toEqual([true, true, true, true]);
    await expect(
      page.evaluate(() => {
        const dialog = document.querySelector<HTMLDialogElement>("#dialog")!;
        const secret = document.querySelector<HTMLElement>("#secret")!;
        return {
          dialogOpen: dialog.open,
          text: secret.textContent,
          visibility: getComputedStyle(secret).visibility,
        };
      }),
    ).resolves.toEqual({ dialogOpen: true, text: "top-layer", visibility: "visible" });
  });

  it("masks fixed descendants of transformed top-layer roots", async () => {
    const page = await firstPage(stagehand);
    await page.goto(
      `data:text/html,${encodeURIComponent(`<style>
        #dialog { width: 240px; height: 150px; transform: translate(60px, 40px) scale(1.1); transform-origin: top left; }
        #secret { position: fixed; left: 30px; top: 35px; width: 100px; height: 60px; background: green; }
      </style><dialog id="dialog"><div id="secret"></div></dialog><script>dialog.showModal()</script>`)}`,
    );

    const center = await page.evaluate(() => {
      const rect = document.querySelector<HTMLElement>("#secret")!.getBoundingClientRect();
      return [
        { x: Math.floor(rect.left + rect.width / 2), y: Math.floor(rect.top + rect.height / 2) },
      ];
    });
    const bytes = await page.screenshot({
      mask: [page.locator("#secret")],
      maskColor: "#ff00ff",
      scale: "css",
    });
    await expect(
      inspectScreenshotPixels(page, bytes, center, [255, 0, 255], 15),
    ).resolves.toMatchObject({
      pointMatches: [true],
    });
  });

  it.each(["legacy", "chain"])(
    "masks every match & respects nth() across an iframe hop (%s)",
    async (syntax) => {
      const page = await firstPage(stagehand);
      const child = `<style>body{margin:0}.secret{position:absolute;width:40px;height:40px;background:#00aa00}.first{left:10px;top:10px}.second{left:70px;top:10px}</style><div class="secret first"></div><div class="secret second"></div>`;
      await page.goto(
        `data:text/html,${encodeURIComponent(`<iframe id="child" style="position:absolute;left:20px;top:20px;width:180px;height:80px;border:0" srcdoc="${child.replaceAll('"', "&quot;")}"></iframe>`)}`,
      );

      const secrets =
        syntax === "chain"
          ? page.locator("iframe#child").locator(".secret")
          : page.locator("iframe#child >> .secret");
      await expect.poll(() => secrets.count()).toBe(2);
      const centers = await page.evaluate(() => {
        const iframe = document.querySelector<HTMLIFrameElement>("#child")!;
        const frameRect = iframe.getBoundingClientRect();
        return Array.from(iframe.contentDocument!.querySelectorAll<HTMLElement>(".secret")).map(
          (element) => {
            const rect = element.getBoundingClientRect();
            return {
              x: Math.floor(frameRect.left + rect.left + rect.width / 2),
              y: Math.floor(frameRect.top + rect.top + rect.height / 2),
            };
          },
        );
      });

      const sampleMask = async (mask: [typeof secrets], color: string) => {
        const bytes = await page.screenshot({ mask, maskColor: color, scale: "css" });
        return inspectScreenshotPixels(
          page,
          bytes,
          centers,
          color === "#ff00ff" ? [255, 0, 255] : [0, 255, 255],
        );
      };

      await expect(sampleMask([secrets], "#ff00ff")).resolves.toMatchObject({
        pointMatches: [true, true],
      });
      await expect(sampleMask([secrets.nth(1)], "#00ffff")).resolves.toMatchObject({
        pointMatches: [false, true],
      });
    },
  );
});
