import { describe, expect, it } from "vitest";
import { StagehandMethods } from "../../schema-registry.js";
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import {
  ActOptionsSchema,
  ExtractOptionsSchema,
  ObserveOptionsSchema,
  LocatorChainSchema,
  LocatorRequestDescriptorSchema,
  PageScreenshotOptionsSchema,
} from "../../schemas.js";
import fixtures from "../fixtures/prompt-locators.json" with { type: "json" };
import protocol from "../../stagehand.v4.json" with { type: "json" };

const actions = [
  StagehandMethods.locatorClick,
  StagehandMethods.locatorHover,
  StagehandMethods.locatorFill,
  StagehandMethods.locatorType,
  StagehandMethods.locatorScrollTo,
  StagehandMethods.locatorSendClickEvent,
  StagehandMethods.locatorSelectOption,
  StagehandMethods.locatorSetInputFiles,
];
const fields: Record<string, Record<string, unknown>> = {
  "locator.fill": { value: "hello" },
  "locator.type": { text: "hello" },
  "locator.scroll_to": { percent: "bottom" },
  "locator.select_option": { values: ["pro"] },
  "locator.set_input_files": { files: [{ name: "test.txt", data: "aGk=" }] },
};

describe("terminal prompt requests", () => {
  describe.each(actions)("$name", (method) => {
    const schema = wireSchema(method.params);
    const required = { page_id: "page-1", ...fields[method.name] };

    it.each(fixtures.valid)("round-trips $name", ({ prompt }) => {
      const input = { ...required, prompt, options: { timeout: 123 } };
      expect(encodeWireValue(schema.parse(input))).toEqual(input);
    });

    it.each(fixtures.invalid)("rejects $name", ({ prompt }) => {
      expect(schema.safeParse({ ...required, prompt }).success).toBe(false);
    });

    it.each([
      { nth: 0 },
      { selector: "button" },
      { chain: { steps: [{ type: "query", selector: { kind: "css", value: "button" } }] } },
    ])("rejects mixed descriptor %j", (extra) => {
      expect(
        schema.safeParse({ ...required, prompt: fixtures.valid[0]!.prompt, ...extra }).success,
      ).toBe(false);
    });
  });

  it("rejects prompt reads, highlights, & geometry requests", () => {
    for (const method of Object.values(StagehandMethods)) {
      if (!method.name.startsWith("locator.") || actions.some(({ name }) => name === method.name))
        continue;
      expect(
        wireSchema(method.params).safeParse({ page_id: "p", prompt: { value: "save" } }).success,
        method.name,
      ).toBe(false);
    }
  });

  it("rejects prompt masks, scopes, exclusions, & intermediate chain steps", () => {
    const prompt = { prompt: { value: "save" } };
    expect(LocatorRequestDescriptorSchema.safeParse({ pageId: "p", ...prompt }).success).toBe(
      false,
    );
    expect(
      PageScreenshotOptionsSchema.safeParse({ mask: [{ pageId: "p", ...prompt }] }).success,
    ).toBe(false);
    for (const schema of [ActOptionsSchema, ObserveOptionsSchema, ExtractOptionsSchema]) {
      expect(schema.safeParse({ locator: prompt }).success).toBe(false);
      expect(schema.safeParse({ ignoreLocators: [prompt] }).success).toBe(false);
    }
    expect(
      LocatorChainSchema.safeParse({
        steps: [
          { type: "query", selector: { kind: "prompt", value: "save" } },
          { type: "nth", index: 0 },
        ],
      }).success,
    ).toBe(false);
  });
});

describe("prompt locator descriptor", () => {
  it("is published as its own definition for SDKs to build", () => {
    expect(protocol.$defs.PromptLocatorDescriptor).toMatchObject({
      required: ["page_id", "prompt"],
      properties: { prompt: { $ref: "#/$defs/PromptLocatorQuery" } },
      additionalProperties: false,
    });
  });
});
