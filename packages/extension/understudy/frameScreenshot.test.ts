import { trace } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";
import { Frame } from "./frame.js";
import { StagehandLogger } from "../logger.js";
import { Progress } from "./progress.js";

type CaptureParams = {
  format: string;
  fromSurface: boolean;
  captureBeyondViewport?: boolean;
  clip?: { x: number; y: number; width: number; height: number; scale: number };
  scale?: number;
  quality?: number;
};

function makeFrame(scrollY = 600, metricsFail = false) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const session = {
    id: null,
    on: vi.fn(),
    off: vi.fn(),
    close: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    send: vi.fn(async (method: string, params?: unknown): Promise<any> => {
      calls.push({ method, params });
      if (method === "Page.getLayoutMetrics") {
        if (metricsFail) throw new Error("metrics unavailable");
        return {
          cssLayoutViewport: { pageX: 0, pageY: scrollY, clientWidth: 400, clientHeight: 300 },
          cssContentSize: { x: 0, y: 0, width: 400, height: 1500 },
        };
      }
      if (method === "Page.captureScreenshot") return { data: "AQ==" };
      return {};
    }),
  };
  const frame = new Frame(
    session,
    "frame",
    "page",
    false,
    new StagehandLogger({ tracer: trace.getTracer("screenshot-scale-test") }, () => {}),
  );
  const captureParams = (): CaptureParams => {
    const call = calls.find((entry) => entry.method === "Page.captureScreenshot");
    if (!call) throw new Error("Page.captureScreenshot was not called");
    return call.params as CaptureParams;
  };
  const methods = () => calls.map((entry) => entry.method);
  return { frame, captureParams, methods };
}

describe("frame screenshot scale", () => {
  it("puts scale inside a viewport clip at the scroll position when no clip is given", async () => {
    const { frame, captureParams } = makeFrame(600);
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot({ scale: 0.5 }, progress);
      const params = captureParams();
      expect(params.clip).toEqual({ x: 0, y: 600, width: 400, height: 300, scale: 0.5 });
      expect(params.scale).toBeUndefined();
      expect(params.captureBeyondViewport).toBeFalsy();
    } finally {
      progress.dispose();
    }
  });

  it("puts scale inside a full page clip when fullPage is set", async () => {
    const { frame, captureParams } = makeFrame(600);
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot({ scale: 0.5, fullPage: true }, progress);
      const params = captureParams();
      expect(params.clip).toEqual({ x: 0, y: 0, width: 400, height: 1500, scale: 0.5 });
      expect(params.scale).toBeUndefined();
      expect(params.captureBeyondViewport).toBe(true);
    } finally {
      progress.dispose();
    }
  });

  it("clips to the unscrolled viewport when the page is at the top", async () => {
    const { frame, captureParams } = makeFrame(0);
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot({ scale: 0.5 }, progress);
      expect(captureParams().clip).toEqual({ x: 0, y: 0, width: 400, height: 300, scale: 0.5 });
    } finally {
      progress.dispose();
    }
  });

  it("leaves an explicit clip unchanged and does not ask for layout metrics", async () => {
    const { frame, captureParams, methods } = makeFrame();
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot(
        { scale: 0.5, clip: { x: 10, y: 20, width: 100, height: 50 } },
        progress,
      );
      const params = captureParams();
      expect(params.clip).toEqual({ x: 10, y: 20, width: 100, height: 50, scale: 0.5 });
      expect(params.scale).toBeUndefined();
      expect(methods()).not.toContain("Page.getLayoutMetrics");
    } finally {
      progress.dispose();
    }
  });

  it("sends no clip and no scale for device scale", async () => {
    const { frame, captureParams, methods } = makeFrame();
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot({}, progress);
      const params = captureParams();
      expect(params.clip).toBeUndefined();
      expect(params.scale).toBeUndefined();
      expect(methods()).not.toContain("Page.getLayoutMetrics");
    } finally {
      progress.dispose();
    }
  });

  it("falls back to the previous params when layout metrics are unavailable", async () => {
    const { frame, captureParams } = makeFrame(600, true);
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot({ scale: 0.5 }, progress);
      const params = captureParams();
      expect(params.clip).toBeUndefined();
      expect(params.scale).toBe(0.5);
    } finally {
      progress.dispose();
    }
  });

  it("sends no clip when the scale is 1", async () => {
    const { frame, captureParams, methods } = makeFrame();
    const progress = new Progress("screenshot", 0);
    try {
      await frame.screenshot({ scale: 1 }, progress);
      const params = captureParams();
      expect(params.clip).toBeUndefined();
      expect(params.scale).toBeUndefined();
      expect(methods()).not.toContain("Page.getLayoutMetrics");
    } finally {
      progress.dispose();
    }
  });
});
