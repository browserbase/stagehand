import { describe, expect, it } from "vitest";
import { FrameRegistry } from "../understudy/frameRegistry.js";

describe("frame loading state", () => {
  it("follows a frame's load across sessions & counts frames inside it", () => {
    const registry = new FrameRegistry("target", "main");
    registry.onFrameAttached("child", "main", "root");
    registry.onFrameAttached("grandchild", "child", "root");
    expect(registry.isLoading("child")).toBe(false);

    registry.onFrameLoading("child", true);
    registry.adoptChildSession("oopif", "child");
    expect(registry.isLoading("child")).toBe(true);
    expect(registry.isLoading("main")).toBe(true);
    expect(registry.isLoading("grandchild")).toBe(false);

    registry.onFrameLoading("child", false);
    expect(registry.isLoading("main")).toBe(false);

    registry.onFrameLoading("grandchild", true);
    expect(registry.isLoading("child")).toBe(true);
    registry.onFrameDetached("grandchild");
    expect(registry.isLoading("child")).toBe(false);
  });

  it("ignores a frame it has not seen", () => {
    const registry = new FrameRegistry("target", "main");
    registry.onFrameLoading("unknown", true);
    expect(registry.frames.has("unknown")).toBe(false);
    expect(registry.isLoading("unknown")).toBe(false);
  });
});
