import { expectTypeOf } from "vitest";
import type { Locator, Page, PromptLocator } from "../src/index.js";

type Actions =
  | "click"
  | "hover"
  | "fill"
  | "type"
  | "scrollTo"
  | "sendClickEvent"
  | "selectOption"
  | "setInputFiles";
expectTypeOf<keyof PromptLocator>().toEqualTypeOf<Actions>();
expectTypeOf<Pick<PromptLocator, Actions>>().toEqualTypeOf<Pick<Locator, Actions>>();
expectTypeOf<PromptLocator>().not.toExtend<Locator>();
expectTypeOf<ReturnType<Page["getByPrompt"]>>().toEqualTypeOf<PromptLocator>();
expectTypeOf<ReturnType<Locator["getByPrompt"]>>().toEqualTypeOf<PromptLocator>();
expectTypeOf<Parameters<Page["getByPrompt"]>>().toEqualTypeOf<[prompt: string]>();
expectTypeOf<Parameters<Locator["getByPrompt"]>>().toEqualTypeOf<[prompt: string]>();
