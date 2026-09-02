import { describe, expect, it, vi } from "vitest";
import type { StagehandFacadeScreenshot, StagehandFacadeTools } from "../src/facade/tools.js";
import { createStagehandTools, type StagehandToolsOptions } from "../src/tools.js";

type ScreenshotRequest = NonNullable<Parameters<StagehandFacadeTools["screenshot"]>[0]>;

/**
 * Stands in for the facade so the tool layer can be exercised without Chrome.
 * `screenshotBytes` sizes the fake image so budget negotiation is observable.
 */
function fakeFacade(overrides: Partial<Record<string, unknown>> = {}) {
  const screenshotCalls: ScreenshotRequest[] = [];
  const facade = {
    run: vi.fn(async (code: string) => ({ echoed: code })),
    runActions: vi.fn(async (actions: unknown[]) => ({
      completed: actions.length,
      url: "https://example.com/",
    })),
    snapshot: vi.fn(async () => "[1-1] button 'Search'"),
    screenshot: vi.fn(
      async (options: ScreenshotRequest = {}): Promise<StagehandFacadeScreenshot> => {
        screenshotCalls.push(options);
        // Only the lowest-quality viewport JPEG is small enough to fit a tight
        // budget, so the compression ladder has to walk down to it.
        const length = options.quality !== undefined && options.quality <= 25 ? 8 : 4_000;
        return {
          data: "A".repeat(length),
          mimeType: options.type === "png" ? "image/png" : "image/jpeg",
        };
      },
    ),
    ...overrides,
  };
  return { facade: facade as unknown as StagehandFacadeTools, screenshotCalls, spies: facade };
}

function toolsFor(options: Partial<StagehandToolsOptions> = {}) {
  const { facade, screenshotCalls, spies } = fakeFacade();
  const tools = createStagehandTools({ provider: () => facade, ...options });
  return { tools, screenshotCalls, spies };
}

function firstText(result: Awaited<ReturnType<ReturnType<typeof toolsFor>["tools"]["callTool"]>>) {
  const block = result.content?.[0];
  return block && block.type === "text" ? block.text : "";
}

describe("createStagehandTools", () => {
  it("lists the three tools as independent copies", () => {
    const { tools } = toolsFor();
    const [first, second] = [tools.listTools(), tools.listTools()];
    expect(first.map((tool) => tool.name)).toStrictEqual(["run", "snapshot", "screenshot"]);
    expect(first[0]).not.toBe(second[0]);
  });

  it("routes run code to the facade and serializes the result", async () => {
    const { tools, spies } = toolsFor();
    const result = await tools.callTool("run", { code: "return 1;" });
    expect(spies.run).toHaveBeenCalledWith("return 1;");
    expect(JSON.parse(firstText(result))).toStrictEqual({ echoed: "return 1;" });
  });

  it("routes run actions to the snapshot-action path", async () => {
    const { tools, spies } = toolsFor();
    const result = await tools.callTool("run", { actions: [{ op: "click", id: "1-42" }] });
    expect(spies.runActions).toHaveBeenCalledWith([{ op: "click", id: "1-42" }]);
    expect(JSON.parse(firstText(result))).toMatchObject({ completed: 1 });
  });

  it("reports invalid run input as a tool error without touching the browser", async () => {
    const { tools, spies } = toolsFor();
    const result = await tools.callTool("run", {});
    expect(result.isError).toBe(true);
    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.runActions).not.toHaveBeenCalled();
  });

  it("states validation failures in prose rather than a zod issue dump", async () => {
    const { tools } = toolsFor();
    expect(firstText(await tools.callTool("run", {}))).toBe(
      "run requires exactly one of code or actions",
    );
    expect(firstText(await tools.callTool("screenshot", { quality: true }))).toBe(
      "quality: Invalid input: expected number, received boolean",
    );
    expect(firstText(await tools.callTool("run", { code: "" }))).toContain("code:");
  });

  it("passes the iframe filter through to snapshot", async () => {
    const { tools, spies } = toolsFor();
    const result = await tools.callTool("snapshot", { includeIframes: false });
    expect(spies.snapshot).toHaveBeenCalledWith({ includeIframes: false });
    expect(firstText(result)).toBe("[1-1] button 'Search'");
  });

  it("returns an image block for screenshot", async () => {
    const { tools } = toolsFor();
    const result = await tools.callTool("screenshot", { type: "png" });
    expect(result.content?.[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(firstText(result)).toBe("Screenshot captured.");
  });

  it("compresses until the caller's maxBytes is satisfied", async () => {
    const { tools, screenshotCalls } = toolsFor();
    const result = await tools.callTool("screenshot", { maxBytes: 1_024 });
    expect(result.isError).toBeUndefined();
    expect(firstText(result)).toBe("Screenshot captured with transport-safe compression.");
    expect(screenshotCalls.at(-1)).toMatchObject({ fullPage: false, type: "jpeg" });
    expect(screenshotCalls.at(-1)?.quality).toBeLessThanOrEqual(25);
    // maxBytes is never forwarded to the browser; it only drives the ladder.
    expect(screenshotCalls.every((options) => !("maxBytes" in options))).toBe(true);
  });

  it("lets a caller tighten the server budget but never raise it", async () => {
    const tight = toolsFor({ maxScreenshotBase64Bytes: 1_024 });
    expect(
      (await tight.tools.callTool("screenshot", { maxBytes: 10_000_000 })).isError,
    ).toBeFalsy();
    expect(tight.screenshotCalls.at(-1)?.quality).toBeLessThanOrEqual(25);

    const loose = toolsFor({ maxScreenshotBase64Bytes: 10_000_000 });
    await loose.tools.callTool("screenshot", {});
    expect(loose.screenshotCalls).toHaveLength(1);
  });

  it("errors when even the smallest viewport JPEG exceeds the budget", async () => {
    const { facade } = fakeFacade({
      screenshot: async () => ({ data: "A".repeat(50_000), mimeType: "image/jpeg" as const }),
    });
    const tools = createStagehandTools({ provider: () => facade });
    const result = await tools.callTool("screenshot", { maxBytes: 2_048 });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("2048-byte MCP transport budget");
  });

  it("redacts credentials leaked through facade errors", async () => {
    const { facade } = fakeFacade({
      run: async () => {
        throw new Error("connect failed: https://api.example.com/?apiKey=bb_live_abcdef123456");
      },
    });
    const tools = createStagehandTools({ provider: () => facade });
    const result = await tools.callTool("run", { code: "return 1;" });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("apiKey=[redacted]");
    expect(firstText(result)).not.toContain("abcdef123456");
  });

  it("reports unknown tools as errors rather than throwing", async () => {
    const { tools } = toolsFor();
    const result = await tools.callTool("navigate", {});
    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe("Unknown tool: navigate");
  });

  it("surfaces provider failures without caching them", async () => {
    let attempts = 0;
    const { facade } = fakeFacade();
    const tools = createStagehandTools({
      provider: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Chrome installation not found; set CHROME_PATH");
        return facade;
      },
    });
    const failed = await tools.callTool("snapshot", {});
    expect(failed.isError).toBe(true);
    expect(firstText(failed)).toContain("CHROME_PATH");
    expect((await tools.callTool("snapshot", {})).isError).toBeFalsy();
  });
});
