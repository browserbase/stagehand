import type { Protocol } from "devtools-protocol";
import { describe, expect, it } from "vitest";
import { FrameRegistry } from "./frameRegistry.js";

function makeFrame(id: string, url: string, parentId?: string): Protocol.Page.Frame {
  return {
    id,
    ...(parentId ? { parentId } : {}),
    loaderId: `loader-${id}`,
    url,
    domainAndRegistry: "",
    securityOrigin: "",
    mimeType: "text/html",
    secureContextType: "Secure",
    crossOriginIsolatedContextType: "NotIsolated",
    gatedAPIFeatures: [],
  } as Protocol.Page.Frame;
}

describe("FrameRegistry", () => {
  it("unlinks a reparented frame from its previous parent's children set", () => {
    const registry = new FrameRegistry("target-1", "root");
    registry.onFrameAttached("parent-a", "root", "s1");
    registry.onFrameAttached("parent-b", "root", "s1");
    registry.onFrameAttached("child", "parent-a", "s1");

    registry.onFrameAttached("child", "parent-b", "s1");

    expect(registry.getParent("child")).toBe("parent-b");
    expect(registry.frames.get("parent-a")?.children.has("child")).toBe(false);
    expect(registry.frames.get("parent-b")?.children.has("child")).toBe(true);
    expect(registry.listAllFrames()).toEqual(["root", "parent-a", "parent-b", "child"]);
  });

  it("ignores cycle-creating reparenting in onFrameAttached", () => {
    const registry = new FrameRegistry("target-1", "root");
    registry.onFrameAttached("parent", "root", "s1");
    registry.onFrameAttached("child", "parent", "s1");

    registry.onFrameAttached("parent", "child", "s1");
    registry.onFrameAttached("child", "child", "s1");
    registry.onFrameAttached("root", "child", "s1");

    expect(registry.getParent("root")).toBeNull();
    expect(registry.getParent("parent")).toBe("root");
    expect(registry.getParent("child")).toBe("parent");
    expect(registry.listAllFrames()).toEqual(["root", "parent", "child"]);
  });

  it("preserves lastSeen and keeps session ownership bijective across root swaps", () => {
    const registry = new FrameRegistry("target-1", "old-root");
    registry.onFrameNavigated(makeFrame("old-root", "https://before.example/"), "session-1");
    registry.onFrameAttached("child", "old-root", "session-1");

    const nextRoot = makeFrame("new-root", "https://after.example/");
    registry.onFrameNavigated(nextRoot, "session-2");

    expect(registry.mainFrameId()).toBe("new-root");
    expect(registry.frames.get("new-root")?.lastSeen).toEqual(nextRoot);
    expect(registry.getOwnerSessionId("new-root")).toBe("session-2");
    expect(registry.framesForSession("session-1")).toEqual(["child"]);
    expect(registry.framesForSession("session-2")).toEqual(["new-root"]);
    expect(registry.getParent("child")).toBe("new-root");
  });

  it("does not create a self-loop when swapping root onto an existing child frame ID", () => {
    const registry = new FrameRegistry("target-1", "old-root");
    registry.onFrameAttached("child", "old-root", "session-1");
    registry.onFrameAttached("grandchild", "child", "session-2");

    registry.onFrameAttached("child", null, "session-2");

    expect(registry.mainFrameId()).toBe("child");
    expect(registry.getParent("child")).toBeNull();
    expect(registry.frames.get("child")?.children.has("child")).toBe(false);
    expect(registry.frames.get("child")?.children.has("grandchild")).toBe(true);
    expect(registry.getParent("grandchild")).toBe("child");
    expect(registry.framesForSession("session-1")).toEqual([]);
    expect(registry.framesForSession("session-2")).toEqual(["grandchild", "child"]);
    expect(registry.listAllFrames()).toEqual(["child", "grandchild"]);
  });
});
