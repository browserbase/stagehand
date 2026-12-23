import { describe, expect, it, vi } from "vitest";
import type { StagehandCommandClient } from "../src/commandClient.js";
import { serializeClientLocatorOptions } from "../src/clientLocatorOptions.js";
import { Page } from "../src/page.js";
import type { PromptLocator } from "../src/promptLocator.js";

function fixture() {
  const send = vi.fn().mockResolvedValue(["pro"]);
  const page = new Page({ send } as unknown as StagehandCommandClient, { pageId: "p" });
  return { page, send };
}

describe("public prompt locators", () => {
  it("constructs lazily & snapshots the ordered deterministic prefix", async () => {
    const { page, send } = fixture();
    const scope = page
      .locator("iframe >> .card")
      .nth(1)
      .filter({ hasText: "Billing" })
      .getByRole("group", { name: "Settings" })
      .getByText("Save", { exact: true });
    if (!("chain" in scope.descriptor)) throw new Error("Expected chain");
    const expectedPrefix = structuredClone(scope.descriptor.chain);
    const prompt = scope.getByPrompt("save changes");
    const other = scope.getByPrompt("discard changes");
    if (!("chain" in scope.descriptor)) throw new Error("Expected chain");
    scope.descriptor.chain.steps.push({ type: "nth", index: 3 });
    expect(send).not.toHaveBeenCalled();
    await prompt.click({ timeout: 0 });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ name: "locator.click" }), {
      pageId: "p",
      prompt: { value: "save changes", prefix: expectedPrefix },
      options: { timeout: 0 },
    });
    await other.hover();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ name: "locator.hover" }), {
      pageId: "p",
      prompt: { value: "discard changes", prefix: expectedPrefix },
    });
    await page.getByPrompt("save anywhere").click();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ name: "locator.click" }), {
      pageId: "p",
      prompt: { value: "save anywhere" },
    });
  });

  it.each([
    [
      "click",
      (locator: PromptLocator) => locator.click({ button: "right", clickCount: 2, timeout: 50 }),
      { options: { button: "right", clickCount: 2, timeout: 50 } },
    ],
    [
      "hover",
      (locator: PromptLocator) => locator.hover({ timeout: 0 }),
      { options: { timeout: 0 } },
    ],
    [
      "fill",
      (locator: PromptLocator) => locator.fill("hello", { timeout: 50 }),
      { value: "hello", options: { timeout: 50 } },
    ],
    [
      "type",
      (locator: PromptLocator) => locator.type("hello", { delay: 0, timeout: 50 }),
      { text: "hello", options: { delay: 0, timeout: 50 } },
    ],
    [
      "scroll_to",
      (locator: PromptLocator) => locator.scrollTo("bottom", { timeout: 50 }),
      { percent: "bottom", options: { timeout: 50 } },
    ],
    [
      "send_click_event",
      (locator: PromptLocator) =>
        locator.sendClickEvent({
          bubbles: false,
          cancelable: false,
          composed: false,
          detail: 0,
          timeout: 50,
        }),
      { options: { bubbles: false, cancelable: false, composed: false, detail: 0, timeout: 50 } },
    ],
    [
      "select_option",
      (locator: PromptLocator) => locator.selectOption(["pro"], { timeout: 50 }),
      { values: ["pro"], options: { timeout: 50 } },
    ],
    [
      "set_input_files",
      (locator: PromptLocator) =>
        locator.setInputFiles(
          { name: "secret.txt", buffer: "secret", mimeType: "text/plain", lastModified: 123 },
          { timeout: 50 },
        ),
      {
        files: [
          { name: "secret.txt", data: "c2VjcmV0", mimeType: "text/plain", lastModified: 123 },
        ],
        options: { timeout: 50 },
      },
    ],
  ] as const)("preserves %s arguments & return values", async (operation, act, fields) => {
    const { page, send } = fixture();
    const result = await act(page.getByPrompt("choose a control"));
    expect(result).toEqual(operation === "select_option" ? ["pro"] : undefined);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: `locator.${operation}` }),
      {
        pageId: "p",
        prompt: { value: "choose a control" },
        ...fields,
      },
    );
  });

  it("rejects non-string & blank prompts before sending requests", () => {
    const { page, send } = fixture();
    for (const value of ["", " \n\t", null, undefined, 42, /Save/, { value: "Save" }]) {
      expect(() => page.getByPrompt(value as never)).toThrow();
      expect(() => page.locator("main").getByPrompt(value as never)).toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("excludes reads, composition, masks & AI scopes even from untyped callers", async () => {
    const { page, send } = fixture();
    const prompt = page.getByPrompt("save");
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(prompt)).sort()).toEqual(
      [
        "constructor",
        "click",
        "hover",
        "fill",
        "type",
        "scrollTo",
        "sendClickEvent",
        "selectOption",
        "setInputFiles",
      ].sort(),
    );
    for (const key of [
      "descriptor",
      "locator",
      "getByPrompt",
      "count",
      "nth",
      "first",
      "filter",
      "textContent",
      "highlight",
    ]) {
      expect(prompt).not.toHaveProperty(key);
    }
    await expect(page.screenshot({ mask: [prompt as never] })).rejects.toThrow();
    expect(() => serializeClientLocatorOptions("act", "p", { locator: prompt as never })).toThrow();
    expect(() =>
      serializeClientLocatorOptions("act", "p", { ignoreLocators: [prompt as never] }),
    ).toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("propagates failures without retrying an action", async () => {
    const { page, send } = fixture();
    const error = new Error("provider failed");
    send.mockRejectedValue(error);
    await expect(page.getByPrompt("save").click()).rejects.toBe(error);
    expect(send).toHaveBeenCalledOnce();
  });
});
