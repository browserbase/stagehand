import type { Progress } from "../progress.js";
import { isDisabled, isRedacted } from "./actions.js";
import type { ApcAttributes } from "./types.js";

/** `\s` does not cover U+0085, which some consumers still read as a line break. */
export function collapseWhitespace(value: string | undefined): string {
  return value?.replace(/[\s\u0085]+/gu, " ").trim() ?? "";
}

const MAX_TEXT_LENGTH = 500;

function shorten(value: string): string {
  if (value.length <= MAX_TEXT_LENGTH) return value;
  const cut = value.slice(0, MAX_TEXT_LENGTH - 1);
  // Not half of a surrogate pair.
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

// The model picks the dropdown, not the option, so a long list only needs enough to tell it apart.
const MAX_OPTIONS_IN_FULL = 8;
const FIRST_OPTIONS = 5;

/** JSON leaves these line separators raw; escape them so a value cannot start a new tree line. */
function quote(value: string): string {
  return JSON.stringify(shorten(value)).replace(
    /[\u0085\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function describeApcNode(
  attributes: ApcAttributes,
  label: string | undefined,
  progress: Progress,
  scrollingRoot = false,
): string {
  const control = attributes.formControlData;
  const controlType =
    control?.formControlType === "FORM_CONTROL_TYPE_UNSPECIFIED"
      ? undefined
      : control?.formControlType;
  const type =
    controlType ??
    attributes.ariaRole ??
    (attributes.labelForDomNodeId !== undefined ? "label" : attributes.attributeType);
  const scroller = attributes.interactionInfo?.scrollerInfo;
  const scrolls = !!(scroller?.userScrollableVertical || scroller?.userScrollableHorizontal);
  const isRoot = attributes.attributeType === "CONTENT_ATTRIBUTE_ROOT";
  const name =
    isRoot && scrolls && scrollingRoot
      ? "page"
      : String(typeof type === "number" ? "unknown" : (type ?? "unknown"))
          .replace(/^(FORM_CONTROL_TYPE_|AX_ROLE_|CONTENT_ATTRIBUTE_)/u, "")
          .toLowerCase();
  const details: string[] = [];
  const add = (key: string, value: string | undefined) => {
    if (value !== undefined) details.push(`${key}=${quote(value)}`);
  };
  add("name", control?.fieldName);
  if (!isRedacted(attributes)) add("value", control?.fieldValue);
  add("placeholder", control?.placeholder);
  if (
    control?.isChecked !== undefined &&
    (control.formControlType === "FORM_CONTROL_TYPE_INPUT_CHECKBOX" ||
      control.formControlType === "FORM_CONTROL_TYPE_INPUT_RADIO")
  )
    details.push(control.isChecked ? "checked" : "unchecked");
  if (control?.isReadonly) details.push("readonly");
  if (control?.isRequired) details.push("required");
  if (isDisabled(attributes)) details.push("disabled");
  const reasons = attributes.interactionInfo?.clickabilityReasons;
  if (reasons?.includes("CLICKABILITY_REASON_ARIA_EXPANDED_TRUE")) details.push("expanded");
  if (reasons?.includes("CLICKABILITY_REASON_ARIA_EXPANDED_FALSE")) details.push("collapsed");
  // The page's own scrolling is on the root, which every tree would otherwise carry a line for.
  if (scrolls && (scrollingRoot || !isRoot)) details.push("scrollable");
  const lines = [
    `${name}${label ? `: ${quote(label)}` : ""}${details.length ? ` [${details.join("; ")}]` : ""}`,
  ];
  const options = control?.selectOptions ?? [];
  const capped = options.length > MAX_OPTIONS_IN_FULL;
  let hidden = 0;
  for (const [index, option] of options.entries()) {
    progress.throwIfStopped();
    if (capped && index >= FIRST_OPTIONS && !option.isSelected) {
      hidden += 1;
      continue;
    }
    const states: string[] = [];
    if (option.value !== undefined) states.push(`value=${quote(option.value)}`);
    if (option.isSelected) states.push("selected");
    if (option.isDisabled) states.push("disabled");
    lines.push(
      `  option${option.text !== undefined ? `: ${quote(option.text)}` : ""}${states.length ? ` [${states.join("; ")}]` : ""}`,
    );
  }
  if (hidden > 0) lines.push(`  … ${hidden} more option${hidden === 1 ? "" : "s"}`);
  return lines.join("\n");
}
