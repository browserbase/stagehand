import { readFile } from "node:fs/promises";
import { parse, type SgNode } from "@ast-grep/napi";

type Language = "typescript" | "python";
const implementations = new Map<Language, Promise<SgNode>>();

export async function locatorActionDelegates(
  method: SgNode,
  language: Language,
): Promise<SgNode[]> {
  const calls = method.findAll({
    rule: { kind: language === "python" ? "call" : "call_expression" },
  });
  const names = calls.flatMap((call) => {
    const callee = call
      .children()
      .find((child) => child.isNamed())
      ?.text();
    const match = callee?.match(
      language === "python" ? /^self\._actions\.(\w+)$/ : /^this\.#actions\.(\w+)$/,
    );
    return match ? [match[1]!] : [];
  });
  if (!names.length) return [];
  let implementation = implementations.get(language);
  if (!implementation) {
    const file =
      language === "python"
        ? "../../packages/sdk-python/src/stagehand/_locator_actions.py"
        : "../../packages/shared/browser-api/src/locatorActions.ts";
    implementation = readFile(new URL(file, import.meta.url), "utf8").then((source) =>
      parse(language, source).root(),
    );
    implementations.set(language, implementation);
  }
  const root = await implementation;
  return names.map((name) => {
    const method = root
      .findAll({
        rule: { kind: language === "python" ? "function_definition" : "method_definition" },
      })
      .find((node) =>
        node
          .children()
          .some(
            (child) =>
              (child.kind() === "identifier" || child.kind() === "property_identifier") &&
              child.text() === name,
          ),
      );
    if (!method) throw new Error(`Missing ${language} locator action implementation: ${name}`);
    return method;
  });
}
