import { describe, expect, it, vi } from "vitest";
import type { Stagehand } from "@browserbasehq/stagehand";
import { transportSafeText } from "../src/facade/output.js";
import { focusedTree } from "../src/facade/post-run.js";
import { StagehandFacadeTools } from "../src/facade/tools.js";

function setup() {
  const makePage = (pageId: string) => ({
    pageId,
    url: vi.fn(async () => "https://example.com/" + pageId),
    snapshot: vi.fn(async () => ({
      formattedTree: "[1-4] button: Go",
      xpathMap: { "1-4": "/button" },
    })),
    evaluate: vi.fn(async () => ({ x: 0, y: 1600, width: 1280, height: 720 })),
    screenshot: vi.fn(async () => new Uint8Array([1, 2, 3])),
  });
  const a = makePage("a"),
    b = makePage("b");
  const activePage = vi.fn(async (): Promise<typeof a | undefined> => a);
  const envelope = {
    __stagehandPlaywrightCompat: true,
    closeRequested: false,
    artifacts: [],
    value: { ok: true },
    telemetry: {},
    batchRuntimeMs: 4,
  };
  const experimentalBatch = vi.fn(async (): Promise<unknown> => envelope);
  const pages = vi.fn(async () => [a]);
  const stagehand = {
    browser: { context: { activePage, pages }, close: vi.fn() },
    close: vi.fn(),
    experimentalBatch,
  } as unknown as Stagehand;
  const tools = new StagehandFacadeTools(stagehand, { keeperPage: false });
  return { a, b, tools, activePage, pages, experimentalBatch, envelope };
}
const input = { code: "return 1", observe: "snapshot" } as const;
describe("post-run capture", () => {
  it("keeps small trees exact and fits complete prioritized lines in a JSON byte budget", () => {
    expect(focusedTree("full\n")).toBe("full\n");
    const text = focusedTree(
      "[1-1] text: " +
        "⚽".repeat(6000) +
        "\n[2-3] button: Next\n" +
        "[2-4] link: hi\u2028\n".repeat(600),
    );
    expect(text).toContain("Partial snapshot");
    expect(text).toContain("[2-3] button: Next");
    expect(text).not.toContain("⚽");
    expect(Buffer.byteLength(JSON.stringify(transportSafeText(text)))).toBeLessThanOrEqual(6000);
  });
  it("retains form fields, live region content and trailing controls on busy pages", () => {
    const links = Array.from({ length: 300 }, (_, i) => `[0-${i}] link: Collection ${i}`);
    const tree = [
      ...links,
      "[0-402] select: Size",
      "[0-403] status",
      "  [0-404] StaticText: Saved",
      "[0-405] button: More",
    ].join("\n");
    const result = focusedTree(tree, 1500);
    expect(result).toContain("[0-0] link: Collection 0");
    expect(result).toContain("[0-402] select: Size");
    expect(result).toContain("StaticText: Saved");
    expect(result).toContain("button: More");
    expect(result).toContain("Partial snapshot");
    expect(result.match(/link: Collection/g)!.length).toBeLessThan(links.length);
  });
  it("keeps complete rows with their scoped header band, ancestors and heading", () => {
    const sections = Array.from({ length: 80 }, (_, i) => [
      `    [0-${100 + i}] row`,
      `      [0-${200 + i}] columnheader: Section ${i}`,
      `    [0-${300 + i}] row`,
      `      [0-${400 + i}] columnheader: Order`,
      `    [0-${500 + i}] row`,
      `      [0-${600 + i}] cell: Order ${i} ⚽`,
      `      [0-${700 + i}] button: Edit`,
    ]);
    const tree = [
      "[0-1] main",
      "  [0-2] heading: Orders",
      "  [0-3] scrollable, table",
      ...sections.flat(),
    ].join("\n");
    for (const budget of [1024, 3000, 6000]) {
      const result = focusedTree(tree, budget);
      expect(Buffer.byteLength(JSON.stringify(transportSafeText(result)))).toBeLessThanOrEqual(
        budget,
      );
      expect(result).toContain("[0-1] main\n  [0-2] heading: Orders\n  [0-3] scrollable, table");
      expect(result).toContain(sections[0]!.join("\n"));
      expect(result).toContain(sections.at(-1)!.join("\n"));
      for (const section of sections) {
        if (result.includes(section.at(-1)!)) expect(result).toContain(section.join("\n"));
      }
    }
  });
  it("keeps each repeated action with the nearest heading at both levels", () => {
    const groups = Array.from({ length: 90 }, (_, i) => [
      `[0-${100 + i}] heading: Office ${i}`,
      `[0-${200 + i}] region`,
      `  [0-${300 + i}] heading: Address ${i}`,
      `  [0-${400 + i}] button: Change`,
    ]);
    const text = focusedTree(groups.flat().join("\n"), 1024);
    expect(text).toContain("button: Change");
    for (const lines of groups) {
      if (text.includes(lines[3]!)) expect(text).toContain(lines.join("\n"));
    }
  });
  it("keeps distinguishing labels without duplicating every named input", () => {
    const fields = Array.from({ length: 48 }, (_, i) => [
      `[0-${100 + i}] LabelText`,
      `  [0-${200 + i}] StaticText: Code ${i}`,
      `[0-${300 + i}] textbox: Code ${i}`,
    ]).flat();
    const tree = [
      "[0-1] LabelText",
      "  [0-2] StaticText: Billing",
      "[0-3] textbox: Name",
      ...fields,
    ].join("\n");
    const text = focusedTree(tree, 1600);
    expect(text).toContain("StaticText: Billing\n[0-3] textbox: Name");
    expect(text.match(/textbox: Code/g)).toHaveLength(48);
  });
  it("keeps actions in an oversized dialog but never returns a detached row button", () => {
    const large = "文".repeat(3000);
    const tree = [
      "[0-1] heading: " + large,
      "[0-2] dialog",
      ...Array.from({ length: 300 }, (_, i) => `  [0-${i + 100}] StaticText: Terms ${i}`),
      "  [0-4] button: Cancel",
      "  [0-5] button: Approve",
      "[0-6] table",
      "  [0-7] row",
      "    [0-8] cell: " + large,
      "    [0-9] button: Edit",
    ].join("\n");
    const text = focusedTree(tree);
    expect(text).toContain("[0-2] dialog");
    expect(text).toContain("[0-4] button: Cancel\n  [0-5] button: Approve");
    expect(text).not.toContain("button: Edit");
  });
  it("re-acquires the active page and hydrates before a queued action", async () => {
    const { a, b, tools, activePage, experimentalBatch } = setup();
    activePage.mockResolvedValueOnce(a).mockResolvedValue(b);
    const first = tools.runAndObserve(input);
    const second = tools.runAndObserve({
      actions: [{ op: "click", id: "1-4" }],
      observe: "screenshot",
    });
    await expect(first).resolves.toEqual({
      value: { ok: true },
      observation: { kind: "snapshot", text: "[1-4] button: Go" },
    });
    await expect(second).resolves.toMatchObject({
      value: { completed: 1 },
      observation: { kind: "screenshot" },
    });
    expect(experimentalBatch).toHaveBeenLastCalledWith(
      expect.any(Function),
      expect.objectContaining({ xpathById: { "1-4": "/button" } }),
      expect.objectContaining({ page: b }),
    );
    expect(a.snapshot).not.toHaveBeenCalled();
    expect(b.snapshot).toHaveBeenCalledTimes(1);
    expect(b.screenshot).toHaveBeenCalledWith({
      type: "jpeg",
      quality: 40,
      fullPage: false,
      scale: "css",
      timeout: 10_000,
      clip: { x: 0, y: 1600, width: 1280, height: 720 },
    });
    activePage.mockResolvedValue(a);
    await expect(tools.runActions([{ op: "click", id: "1-4" }])).rejects.toThrow("No hydrated");
  });
  it.each(["reject", "stall"])(
    "keeps the action count when the final URL lookup can %s",
    async (mode) => {
      vi.useFakeTimers();
      try {
        const { a, tools, experimentalBatch } = setup();
        await tools.snapshot();
        experimentalBatch.mockImplementationOnce(async () => {
          if (mode === "reject") a.url.mockRejectedValueOnce(new Error("tab closed"));
          else a.url.mockImplementationOnce(() => new Promise(() => {}));
          return { completed: 1 };
        });
        const result = tools.runAndObserve(
          { actions: [{ op: "click", id: "1-4" }], observe: "snapshot" },
          undefined,
          undefined,
          Date.now() + 55_000,
        );
        await vi.advanceTimersByTimeAsync(55_000);
        await expect(result).resolves.toEqual({
          value: { completed: 1 },
          observation: { kind: "unavailable", reason: mode === "reject" ? "failed" : "budget" },
        });
        expect(experimentalBatch).toHaveBeenCalledTimes(1);
        expect(a.snapshot).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("discards observed IDs if a redirect crosses the snapshot", async () => {
    const { tools, a } = setup();
    await tools.snapshot();
    a.snapshot.mockImplementationOnce(async () => {
      a.url.mockResolvedValue("https://example.com/redirect");
      return { formattedTree: "[1-4] button: Go", xpathMap: { "1-4": "/button" } };
    });
    await expect(tools.runAndObserve(input)).resolves.toMatchObject({
      observation: { kind: "unavailable" },
    });
    await expect(tools.runActions([{ op: "click", id: "1-4" }])).rejects.toThrow("No hydrated");
  });
  it("executes a queued mutation even if its observation budget expires", async () => {
    vi.useFakeTimers();
    try {
      const { tools, a, experimentalBatch, envelope } = setup();
      experimentalBatch.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(envelope), 56_000)),
      );
      const first = tools.run("return 1");
      const queued = tools.runAndObserve(input, undefined, undefined, Date.now() + 55_000);
      await vi.advanceTimersByTimeAsync(56_000);
      await first;
      await expect(queued).resolves.toEqual({
        value: { ok: true },
        observation: { kind: "unavailable", reason: "budget" },
      });
      expect(experimentalBatch).toHaveBeenCalledTimes(2);
      expect(a.snapshot).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not recover a closed tab just to observe it", async () => {
    const { a, tools, activePage, pages } = setup();
    activePage.mockResolvedValueOnce(a).mockResolvedValueOnce(undefined);
    await expect(tools.runAndObserve(input)).resolves.toMatchObject({
      value: { ok: true },
      observation: { kind: "unavailable" },
    });
    expect(pages).not.toHaveBeenCalled();
  });
  it("rejects omitted and shortened IDs before running any partial-tree action", async () => {
    const { a, tools, experimentalBatch } = setup();
    a.snapshot.mockResolvedValue({
      formattedTree:
        "[0-4] StaticText: " + "x".repeat(6500) + "\n[1-4] button: Go\u2028[0-4] button: hidden",
      xpathMap: { "0-4": "/hidden", "1-4": "/button" },
    } as Awaited<ReturnType<typeof a.snapshot>>);
    await tools.runAndObserve(input);
    for (const id of ["0-4", "4"]) {
      await expect(
        tools.runActions([
          { op: "click", id: "1-4" },
          { op: "click", id },
        ]),
      ).rejects.toThrow("stale");
    }
    expect(experimentalBatch).toHaveBeenCalledTimes(1);
    await tools.runActions([{ op: "click", id: "1-4" }]);
    expect(experimentalBatch).toHaveBeenLastCalledWith(
      expect.any(Function),
      expect.objectContaining({ xpathById: { "1-4": "/button" } }),
      expect.anything(),
    );
    await tools.snapshot();
    await tools.runActions([{ op: "click", id: "0-4" }]);
    expect(experimentalBatch).toHaveBeenCalledTimes(3);
  });
  it("returns a completed batch on cancellation and skips abandoned queued mutations", async () => {
    const { a, tools, experimentalBatch } = setup();
    const controller = new AbortController();
    a.snapshot.mockImplementationOnce(() => {
      controller.abort();
      return new Promise(() => {});
    });
    const first = tools.runAndObserve(input, undefined, controller.signal);
    const queued = tools.runAndObserve(input, undefined, controller.signal);
    await expect(first).resolves.toMatchObject({
      value: { ok: true },
      observation: { kind: "unavailable" },
    });
    await expect(queued).rejects.toThrow();
    expect(experimentalBatch).toHaveBeenCalledTimes(1);
    expect(tools.sessionLoss).toBeUndefined();
  });
  it("keeps the session usable when healthy snapshots exceed short observation budgets", async () => {
    vi.useFakeTimers();
    try {
      const { a, tools } = setup();
      const snapshot = a.snapshot.getMockImplementation()!;
      a.snapshot.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return snapshot();
      });
      for (let i = 0; i < 3; i++) {
        const pending = tools.runAndObserve(input, undefined, undefined, Date.now() + 30);
        await vi.advanceTimersByTimeAsync(30);
        await expect(pending).resolves.toMatchObject({
          value: { ok: true },
          observation: { reason: "budget" },
        });
        await vi.advanceTimersByTimeAsync(70);
      }
      expect(a.snapshot).toHaveBeenLastCalledWith({ includeIframes: true, timeout: 120_000 });
      expect(tools.sessionLoss).toBeUndefined();
      await expect(tools.run("return 2")).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });
  it("reports completed mutations even when the capture deadline marks the session lost", async () => {
    vi.useFakeTimers();
    try {
      const { a, tools, experimentalBatch } = setup();
      a.snapshot.mockImplementation(() => new Promise(() => {}));
      for (const reason of ["failed", "failed", "lost"]) {
        const pending = tools.runAndObserve(input);
        await vi.advanceTimersByTimeAsync(120_000);
        await expect(pending).resolves.toMatchObject({
          value: { ok: true },
          observation: { reason },
        });
      }
      expect(experimentalBatch).toHaveBeenCalledTimes(3);
      expect(tools.sessionLoss?.cause).toContain("consecutive capture timeouts");
      await expect(tools.snapshot()).rejects.toThrow(/session lost/i);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not capture on execution failure or when closed", async () => {
    const { a, tools, envelope, experimentalBatch } = setup();
    experimentalBatch.mockResolvedValueOnce({
      ...envelope,
      executionError: { name: "Error", message: "bad code" },
    });
    await expect(tools.runAndObserve(input)).rejects.toThrow("bad code");
    experimentalBatch.mockResolvedValueOnce({ ...envelope, closeRequested: true });
    await expect(tools.runAndObserve(input)).resolves.toMatchObject({
      observation: { reason: "closed" },
    });
    expect(a.snapshot).not.toHaveBeenCalled();
  });
  it("never retries the batch or leaks capture errors and preserves session loss", async () => {
    const { a, tools, experimentalBatch } = setup();
    a.snapshot.mockRejectedValueOnce(new Error("sensitive details"));
    await expect(tools.runAndObserve(input)).resolves.toEqual({
      value: { ok: true },
      observation: { kind: "unavailable", reason: "failed" },
    });
    expect(experimentalBatch).toHaveBeenCalledTimes(1);
    a.snapshot.mockRejectedValueOnce(new Error("CDP connection closed"));
    await expect(tools.runAndObserve(input)).resolves.toMatchObject({
      observation: { reason: "lost" },
    });
    await expect(tools.run("return 2")).rejects.toThrow(/session lost/i);
    expect(experimentalBatch).toHaveBeenCalledTimes(2);
  });
  it("rejects malformed direct calls before running code", async () => {
    const { tools, experimentalBatch } = setup();
    await expect(
      tools.runAndObserve({ ...input, actions: [{ op: "click", id: "1-4" }] }),
    ).rejects.toThrow("exactly one");
    expect(experimentalBatch).not.toHaveBeenCalled();
  });
  it("lets cancelled runs exit while live runs wait for a late screenshot", async () => {
    vi.useFakeTimers();
    try {
      const { tools, a, experimentalBatch } = setup();
      let finish!: (bytes: Uint8Array<ArrayBuffer>) => void;
      a.screenshot.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = tools.runAndObserve({ ...input, observe: "screenshot" }, 1024);
      await vi.advanceTimersByTimeAsync(120000);
      await expect(pending).resolves.toMatchObject({ observation: { reason: "failed" } });
      for (const run of [
        (signal: AbortSignal) => tools.runAndObserve(input, undefined, signal),
        (signal: AbortSignal) => tools.run("return 2", signal),
        (signal: AbortSignal) => tools.runActions([{ op: "click", id: "1-4" }], signal),
      ]) {
        const controller = new AbortController();
        const cancelled = run(controller.signal);
        await vi.advanceTimersByTimeAsync(1);
        controller.abort();
        await expect(cancelled).rejects.toThrow("cancelled");
      }
      const next = tools.run("return 2");
      await vi.advanceTimersByTimeAsync(1);
      expect(experimentalBatch).toHaveBeenCalledTimes(1);
      finish(new Uint8Array(4096));
      await next;
      expect(experimentalBatch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(a.screenshot).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("shares one wait deadline across tools blocked by the same screenshot", async () => {
    vi.useFakeTimers();
    try {
      const { tools, a, experimentalBatch } = setup();
      a.screenshot.mockImplementationOnce(() => new Promise(() => {}));
      const pending = tools.runAndObserve({ ...input, observe: "screenshot" });
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(pending).resolves.toMatchObject({ observation: { reason: "failed" } });
      const blocked = expect(tools.run("return 2")).rejects.toThrow("pending screenshot");
      await vi.advanceTimersByTimeAsync(120_000);
      await blocked;
      await expect(tools.run("return 3")).rejects.toThrow("pending screenshot");
      expect(tools.sessionLoss).toBeUndefined();
      expect(experimentalBatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("preserves a large value without adding a capture", async () => {
    const { a, tools, envelope, experimentalBatch } = setup();
    const value = "⚽".repeat(21000);
    experimentalBatch.mockResolvedValueOnce({ ...envelope, value });
    await expect(tools.runAndObserve(input)).resolves.toEqual({
      value,
      observation: { kind: "unavailable", reason: "budget" },
    });
    expect(a.snapshot).not.toHaveBeenCalled();
  });
});
