import python from "@ast-grep/lang-python";
import { parse, registerDynamicLanguage } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { locatorActionDelegates } from "./locator-action-delegates.js";

registerDynamicLanguage({ python });

describe("locator action delegation audit", () => {
  it.each(["typescript", "python"] as const)(
    "follows %s action wrappers to their RPC calls",
    async (language) => {
      const source =
        language === "typescript"
          ? "class PromptLocator { async click(options) { return await this.#actions.click(options); } }"
          : "class PromptLocator:\n    async def click(self, **options):\n        return await self._actions.click(**options)";
      const root = parse(language, source).root();
      const method = root.find({
        rule: { kind: language === "typescript" ? "method_definition" : "function_definition" },
      })!;
      const delegates = await locatorActionDelegates(method, language);
      expect(delegates).toHaveLength(1);
      expect(delegates[0]!.text()).toContain(
        language === "typescript" ? "StagehandMethods.locatorClick" : '"locator.click"',
      );
    },
  );

  it("fails when an action wrapper points to an unknown implementation", async () => {
    const method = parse(
      "typescript",
      "class PromptLocator { broken() { this.#actions.missing(); } }",
    )
      .root()
      .find({ rule: { kind: "method_definition" } })!;
    await expect(locatorActionDelegates(method, "typescript")).rejects.toThrow(
      "Missing typescript locator action implementation: missing",
    );
  });
});
