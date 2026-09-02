import { describe, expect, it } from "vitest";
import {
  CodeModeRunInputSchema,
  FACADE_TOOLS,
  MIN_SCREENSHOT_BASE64_BUDGET,
  NAVIGATED_SNAPSHOT_ERROR,
  NO_HYDRATED_SNAPSHOT_ERROR,
  STALE_SNAPSHOT_ID_ERROR,
  ScreenshotInputSchema,
} from "../src/facade/contract.js";
import { STAGEHAND_MCP_TOOLS, STAGEHAND_MCP_TOOL_NAMES } from "../src/tools.js";

describe("Stagehand MCP tool contract", () => {
  it("advertises exactly run, snapshot, and screenshot", () => {
    expect(STAGEHAND_MCP_TOOL_NAMES).toStrictEqual(["run", "snapshot", "screenshot"]);
    expect(STAGEHAND_MCP_TOOLS.map((tool) => tool.name)).toStrictEqual([
      "run",
      "snapshot",
      "screenshot",
    ]);
  });

  it("pins the run tool description models are prompted against", () => {
    const description = FACADE_TOOLS[0].description;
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
    const runSchema = FACADE_TOOLS[0].inputSchema;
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
    expect(Object.keys(FACADE_TOOLS[1].inputSchema.properties)).toStrictEqual(["includeIframes"]);
    expect(Object.keys(FACADE_TOOLS[2].inputSchema.properties)).toStrictEqual([
      "fullPage",
      "type",
      "quality",
      "maxBytes",
    ]);
    expect(FACADE_TOOLS[1].inputSchema.additionalProperties).toBe(false);
    expect(FACADE_TOOLS[2].inputSchema.additionalProperties).toBe(false);
    expect(FACADE_TOOLS[2].description).toContain('{"type":"jpeg","quality":40,"fullPage":false}');
    expect(FACADE_TOOLS[2].description).toContain("maxBytes");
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
});
