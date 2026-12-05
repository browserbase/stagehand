import type { Progress } from "../progress.js";
import { isDisabled } from "./actions.js";
import type { ApcAttributes } from "./types.js";

export function describeApcNode(
  attributes: ApcAttributes,
  label: string | undefined,
  progress: Progress,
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
  const name = String(typeof type === "number" ? "unknown" : (type ?? "unknown"))
    .replace(/^(FORM_CONTROL_TYPE_|AX_ROLE_|CONTENT_ATTRIBUTE_)/u, "")
    .toLowerCase();
  const details: string[] = [];
  const add = (key: string, value: string | undefined) => {
    if (value !== undefined) details.push(`${key}=${JSON.stringify(value)}`);
  };
  add("name", control?.fieldName);
  add("value", control?.fieldValue);
  add("placeholder", control?.placeholder);
  add("url", attributes.anchorData?.url);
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
  const lines = [
    `${name}${label ? `: ${JSON.stringify(label)}` : ""}${details.length ? ` [${details.join("; ")}]` : ""}`,
  ];
  for (const option of control?.selectOptions ?? []) {
    progress.throwIfStopped();
    const states: string[] = [];
    if (option.value !== undefined) states.push(`value=${JSON.stringify(option.value)}`);
    if (option.isSelected !== undefined) states.push(option.isSelected ? "selected" : "unselected");
    if (option.isDisabled !== undefined) states.push(option.isDisabled ? "disabled" : "enabled");
    lines.push(
      `  option${option.text !== undefined ? `: ${JSON.stringify(option.text)}` : ""}${states.length ? ` [${states.join("; ")}]` : ""}`,
    );
  }
  return lines.join("\n");
}
