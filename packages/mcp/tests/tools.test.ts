import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_TOOLS,
  CodeModeRunInputSchema,
  createStagehandTools,
  FetchInputSchema,
  MIN_SCREENSHOT_BASE64_BUDGET,
  NAVIGATED_SNAPSHOT_ERROR,
  NO_HYDRATED_SNAPSHOT_ERROR,
  ScreenshotInputSchema,
  SearchInputSchema,
  SERVICE_TOOLS,
  stagehandAgentInstructions,
  stagehandMcpTools,
  STAGEHAND_MCP_TOOL_NAMES,
  STAGEHAND_MCP_TOOLS,
  STALE_SNAPSHOT_ID_ERROR,
  type ScreenshotOptions,
  type StagehandBrowserTools,
  type StagehandScreenshot,
  type StagehandToolsOptions,
} from "../src/tools.js";

/* -------------------------------------------------------------------------- */
/* Contract                                                                   */
/* -------------------------------------------------------------------------- */

describe("Stagehand MCP tool contract", () => {
  it("advertises the browser tools always and the service tools only when wired", () => {
    expect(STAGEHAND_MCP_TOOL_NAMES).toStrictEqual([
      "run",
      "snapshot",
      "screenshot",
      "search",
      "fetch",
    ]);
    expect(STAGEHAND_MCP_TOOLS.map((tool) => tool.name)).toStrictEqual([
      ...STAGEHAND_MCP_TOOL_NAMES,
    ]);
    expect(stagehandMcpTools().map((tool) => tool.name)).toStrictEqual([
      "run",
      "snapshot",
      "screenshot",
    ]);
    expect(stagehandMcpTools({ services: true }).map((tool) => tool.name)).toStrictEqual([
      ...STAGEHAND_MCP_TOOL_NAMES,
    ]);
  });

  it("pins the run tool description models are prompted against", () => {
    const description = BROWSER_TOOLS[0].description;
    expect(description).toContain("Browse and automate websites");
    expect(description).toContain('await page.goto("https://example.com")');
    expect(description).toContain("no separate navigate or start tool");
    expect(description).toContain('"op" (never "kind")');
    expect(description).toContain('"id" (never "ref")');
    expect(description).toContain('{"actions":[{"op":"click","id":"1-42"}]}');
    expect(description).toContain('{"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}');
    expect(description).toContain(
      '{"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}',
    );
  });

  it("steers the model away from the browser when search or fetch will do", () => {
    expect(SERVICE_TOOLS[0].description).toContain("does not open a page");
    expect(SERVICE_TOOLS[1].description).toContain("without opening it in the browser");
    expect(SERVICE_TOOLS[1].description).toContain("logged-in session");
  });

  it("describes the browser tools alone unless services are enabled", () => {
    expect(stagehandAgentInstructions()).not.toContain("search");
    const withServices = stagehandAgentInstructions({ services: true });
    expect(withServices).toContain("search: find candidate URLs");
    expect(withServices).toContain("fetch: read one URL's contents");
  });

  it("pins snapshot error punctuation", () => {
    expect(NO_HYDRATED_SNAPSHOT_ERROR).toBe(
      "No hydrated snapshot exists for the active page; call snapshot first.",
    );
    expect(NAVIGATED_SNAPSHOT_ERROR).toBe(
      "The active page navigated after its snapshot; call snapshot again.",
    );
    expect(STALE_SNAPSHOT_ID_ERROR).toBe(
      'Snapshot ID "${id}" is stale or not actionable; call snapshot again.',
    );
  });

  it("keeps run free of a top-level oneOf that AI-SDK clients reject", () => {
    const runSchema = BROWSER_TOOLS[0].inputSchema;
    expect(Object.keys(runSchema.properties)).toStrictEqual(["code", "actions"]);
    expect("oneOf" in runSchema).toBe(false);
    expect(runSchema.additionalProperties).toBe(false);
  });

  it("enforces code/actions exclusivity at runtime instead", () => {
    expect(CodeModeRunInputSchema.safeParse({ code: "return 1;" }).success).toBe(true);
    expect(
      CodeModeRunInputSchema.safeParse({ actions: [{ op: "click", id: "1-42" }] }).success,
    ).toBe(true);
    expect(CodeModeRunInputSchema.safeParse({}).success).toBe(false);
    expect(
      CodeModeRunInputSchema.safeParse({
        code: "return 1;",
        actions: [{ op: "click", id: "1-42" }],
      }).success,
    ).toBe(false);
  });

  it("keeps snapshot filterable by iframe and screenshot bounded by size", () => {
    expect(Object.keys(BROWSER_TOOLS[1].inputSchema.properties)).toStrictEqual(["includeIframes"]);
    expect(Object.keys(BROWSER_TOOLS[2].inputSchema.properties)).toStrictEqual([
      "fullPage",
      "type",
      "quality",
      "maxBytes",
    ]);
    expect(BROWSER_TOOLS[1].inputSchema.additionalProperties).toBe(false);
    expect(BROWSER_TOOLS[2].inputSchema.additionalProperties).toBe(false);
    expect(BROWSER_TOOLS[2].description).toContain('{"type":"jpeg","quality":40,"fullPage":false}');
    expect(BROWSER_TOOLS[2].description).toContain("maxBytes");
  });

  it("rejects a screenshot budget too small for any viewport JPEG", () => {
    expect(
      ScreenshotInputSchema.safeParse({ maxBytes: MIN_SCREENSHOT_BASE64_BUDGET }).success,
    ).toBe(true);
    expect(
      ScreenshotInputSchema.safeParse({ maxBytes: MIN_SCREENSHOT_BASE64_BUDGET - 1 }).success,
    ).toBe(false);
    expect(ScreenshotInputSchema.safeParse({ maxBytes: 4096.5 }).success).toBe(false);
  });

  it("accepts numeric screenshot quality and rejects booleans", () => {
    expect(ScreenshotInputSchema.safeParse({ quality: 80 }).success).toBe(true);
    expect(ScreenshotInputSchema.safeParse({ quality: true }).success).toBe(false);
  });

  it("mirrors the SDK's search and fetch bounds without accepting credentials", () => {
    expect(SearchInputSchema.safeParse({ query: "flights to miami" }).success).toBe(true);
    expect(SearchInputSchema.safeParse({ query: "" }).success).toBe(false);
    expect(SearchInputSchema.safeParse({ query: "a", numResults: 26 }).success).toBe(false);
    expect(SearchInputSchema.safeParse({ query: "a", apiKey: "bb_live_key" }).success).toBe(false);

    expect(FetchInputSchema.safeParse({ url: "https://example.com" }).success).toBe(true);
    expect(FetchInputSchema.safeParse({ url: "not-a-url" }).success).toBe(false);
    expect(FetchInputSchema.safeParse({ url: "https://example.com", format: "pdf" }).success).toBe(
      false,
    );
    expect(
      FetchInputSchema.safeParse({ url: "https://example.com", apiKey: "bb_live_key" }).success,
    ).toBe(false);
  });

  it("allows a fetch extraction schema only in json format", () => {
    const schema = { type: "object", properties: { title: { type: "string" } } };
    expect(
      FetchInputSchema.safeParse({ url: "https://example.com", format: "json", schema }).success,
    ).toBe(true);
    expect(
      FetchInputSchema.safeParse({ url: "https://example.com", format: "markdown", schema })
        .success,
    ).toBe(false);
    expect(FetchInputSchema.safeParse({ url: "https://example.com", schema }).success).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Handlers                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Stands in for the browser so the tool layer can be exercised without Chrome.
 * The fake image is sized so budget negotiation is observable: only the
 * lowest-quality viewport JPEG fits a tight budget.
 */
function fakeBrowser(overrides: Partial<Record<string, unknown>> = {}) {
  const screenshotCalls: ScreenshotOptions[] = [];
  const browser = {
    run: vi.fn(async (code: string) => ({ echoed: code })),
    runActions: vi.fn(async (actions: unknown[]) => ({
      completed: actions.length,
      url: "https://example.com/",
    })),
    snapshot: vi.fn(async () => "[1-1] button 'Search'"),
    screenshot: vi.fn(async (options: ScreenshotOptions = {}): Promise<StagehandScreenshot> => {
      screenshotCalls.push(options);
      const length = options.quality !== undefined && options.quality <= 25 ? 8 : 4_000;
      return {
        data: "A".repeat(length),
        mimeType: options.type === "png" ? "image/png" : "image/jpeg",
      };
    }),
    ...overrides,
  };
  return { browser: browser as unknown as StagehandBrowserTools, screenshotCalls, spies: browser };
}

function fakeServices() {
  const operations = {
    search: vi.fn(async ({ query }: { query: string }) => ({
      query,
      requestId: "req-1",
      results: [{ id: "r1", title: "Example", url: "https://example.com/" }],
    })),
    fetch: vi.fn(async ({ url }: { url: string }) => ({
      id: "f1",
      content: `# ${url}`,
      contentType: "text/markdown",
      encoding: "utf-8",
      headers: {},
      statusCode: 200,
    })),
  };
  return operations;
}

function toolsFor(options: Partial<StagehandToolsOptions> = {}) {
  const { browser, screenshotCalls, spies } = fakeBrowser();
  const tools = createStagehandTools({ provider: () => browser, ...options });
  return { tools, screenshotCalls, spies };
}

function firstText(result: Awaited<ReturnType<ReturnType<typeof toolsFor>["tools"]["callTool"]>>) {
  const block = result.content?.[0];
  return block && block.type === "text" ? block.text : "";
}

describe("createStagehandTools", () => {
  it("lists the browser tools as independent copies", () => {
    const { tools } = toolsFor();
    const [first, second] = [tools.listTools(), tools.listTools()];
    expect(first.map((tool) => tool.name)).toStrictEqual(["run", "snapshot", "screenshot"]);
    expect(first[0]).not.toBe(second[0]);
  });

  it("routes run code to the browser and serializes the result", async () => {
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
    expect(result.isError).toBeFalsy();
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
    const { browser } = fakeBrowser({
      screenshot: async () => ({ data: "A".repeat(50_000), mimeType: "image/jpeg" as const }),
    });
    const tools = createStagehandTools({ provider: () => browser });
    const result = await tools.callTool("screenshot", { maxBytes: 2_048 });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("2048-byte MCP transport budget");
  });

  it("redacts credentials leaked through browser errors", async () => {
    const { browser } = fakeBrowser({
      run: async () => {
        throw new Error("connect failed: https://api.example.com/?apiKey=bb_live_abcdef123456");
      },
    });
    const tools = createStagehandTools({ provider: () => browser });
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
    const { browser } = fakeBrowser();
    const tools = createStagehandTools({
      provider: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Chrome installation not found; set CHROME_PATH");
        return browser;
      },
    });
    const failed = await tools.callTool("snapshot", {});
    expect(failed.isError).toBe(true);
    expect(firstText(failed)).toContain("CHROME_PATH");
    expect((await tools.callTool("snapshot", {})).isError).toBeFalsy();
  });

  describe("search and fetch", () => {
    it("lists and serves both once services are provided", async () => {
      const services = fakeServices();
      const { tools } = toolsFor({ services: () => services });
      expect(tools.listTools().map((tool) => tool.name)).toStrictEqual([
        "run",
        "snapshot",
        "screenshot",
        "search",
        "fetch",
      ]);

      const searched = await tools.callTool("search", { query: "miami flights", numResults: 3 });
      expect(services.search).toHaveBeenCalledWith({ query: "miami flights", numResults: 3 });
      expect(JSON.parse(firstText(searched))).toMatchObject({ query: "miami flights" });

      const fetched = await tools.callTool("fetch", {
        url: "https://example.com",
        format: "markdown",
      });
      expect(services.fetch).toHaveBeenCalledWith({
        url: "https://example.com",
        format: "markdown",
      });
      expect(JSON.parse(firstText(fetched))).toMatchObject({ statusCode: 200 });
    });

    it("neither advertises nor serves them without credentials", async () => {
      const { tools } = toolsFor();
      expect(tools.listTools().map((tool) => tool.name)).not.toContain("search");
      const result = await tools.callTool("search", { query: "miami flights" });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain("no Browserbase credentials");
    });

    it("never launches a browser to answer them", async () => {
      const services = fakeServices();
      const { browser, spies } = fakeBrowser();
      const tools = createStagehandTools({
        provider: () => {
          throw new Error("the browser must not be launched for search or fetch");
        },
        services: () => services,
      });
      await expect(
        tools.callTool("search", { query: "miami flights" }).then((r) => r.isError),
      ).resolves.toBeFalsy();
      await expect(
        tools.callTool("fetch", { url: "https://example.com" }).then((r) => r.isError),
      ).resolves.toBeFalsy();
      expect(spies.run).not.toHaveBeenCalled();
      expect(browser).toBeDefined();
    });

    it("rejects a bad call before spending a Browserbase request", async () => {
      const services = fakeServices();
      const { tools } = toolsFor({ services: () => services });
      expect((await tools.callTool("fetch", { url: "not-a-url" })).isError).toBe(true);
      expect((await tools.callTool("search", { numResults: 3 })).isError).toBe(true);
      expect(services.fetch).not.toHaveBeenCalled();
      expect(services.search).not.toHaveBeenCalled();
    });

    it("redacts credentials leaked through service errors", async () => {
      const services = fakeServices();
      services.search.mockRejectedValueOnce(
        new Error("401 from https://api.browserbase.com/v1/search?apiKey=bb_live_abcdef123456"),
      );
      const { tools } = toolsFor({ services: () => services });
      const result = await tools.callTool("search", { query: "miami flights" });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain("apiKey=[redacted]");
      expect(firstText(result)).not.toContain("abcdef123456");
    });
  });
});
