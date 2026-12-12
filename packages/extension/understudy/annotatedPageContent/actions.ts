import type { ApcAttributes } from "./types.js";

export type ApcAction = "click" | "fill" | "type" | "select" | "upload" | "hover" | "scroll";

type ControlType = NonNullable<NonNullable<ApcAttributes["formControlData"]>["formControlType"]>;
type ClickReason = NonNullable<
  NonNullable<ApcAttributes["interactionInfo"]>["clickabilityReasons"]
>[number];

const textControls = new Set<ControlType>([
  "FORM_CONTROL_TYPE_INPUT_EMAIL",
  "FORM_CONTROL_TYPE_INPUT_NUMBER",
  "FORM_CONTROL_TYPE_INPUT_PASSWORD",
  "FORM_CONTROL_TYPE_INPUT_SEARCH",
  "FORM_CONTROL_TYPE_INPUT_TELEPHONE",
  "FORM_CONTROL_TYPE_INPUT_TEXT",
  "FORM_CONTROL_TYPE_INPUT_URL",
  "FORM_CONTROL_TYPE_TEXT_AREA",
  "FORM_CONTROL_TYPE_CONTENT_EDITABLE",
]);
const valueControls = new Set<ControlType>([
  "FORM_CONTROL_TYPE_INPUT_COLOR",
  "FORM_CONTROL_TYPE_INPUT_DATE",
  "FORM_CONTROL_TYPE_INPUT_DATETIME_LOCAL",
  "FORM_CONTROL_TYPE_INPUT_MONTH",
  "FORM_CONTROL_TYPE_INPUT_RANGE",
  "FORM_CONTROL_TYPE_INPUT_TIME",
  "FORM_CONTROL_TYPE_INPUT_WEEK",
]);
const nativeClickControls = new Set<ControlType>([
  ...textControls,
  ...valueControls,
  "FORM_CONTROL_TYPE_INPUT_CHECKBOX",
  "FORM_CONTROL_TYPE_INPUT_RADIO",
  "FORM_CONTROL_TYPE_SELECT_ONE",
  "FORM_CONTROL_TYPE_SELECT_MULTIPLE",
  "FORM_CONTROL_TYPE_BUTTON_BUTTON",
  "FORM_CONTROL_TYPE_BUTTON_SUBMIT",
  "FORM_CONTROL_TYPE_BUTTON_RESET",
  "FORM_CONTROL_TYPE_BUTTON_POPOVER",
  "FORM_CONTROL_TYPE_INPUT_BUTTON",
  "FORM_CONTROL_TYPE_INPUT_FILE",
  "FORM_CONTROL_TYPE_INPUT_IMAGE",
  "FORM_CONTROL_TYPE_INPUT_RESET",
  "FORM_CONTROL_TYPE_INPUT_SUBMIT",
]);
const clickReasons = new Set<ClickReason>([
  "CLICKABILITY_REASON_CLICKABLE_CONTROL",
  "CLICKABILITY_REASON_CLICK_HANDLER",
  "CLICKABILITY_REASON_MOUSE_CLICK",
  "CLICKABILITY_REASON_CURSOR_POINTER",
  "CLICKABILITY_REASON_ARIA_ROLE",
  "CLICKABILITY_REASON_ARIA_HAS_POPUP",
  "CLICKABILITY_REASON_ARIA_EXPANDED_TRUE",
  "CLICKABILITY_REASON_ARIA_EXPANDED_FALSE",
  "CLICKABILITY_REASON_ARIA_TOGGLE",
  "CLICKABILITY_REASON_ARIA_SELECTABLE",
]);

/** A control whose descendants are its own rendering, not separate page content. */
export function isLeafControl(attributes?: ApcAttributes): boolean {
  const type = attributes?.formControlData?.formControlType;
  return (
    type !== undefined &&
    type !== "FORM_CONTROL_TYPE_UNSPECIFIED" &&
    type !== "FORM_CONTROL_TYPE_CONTENT_EDITABLE" &&
    type !== "FORM_CONTROL_TYPE_FIELDSET"
  );
}

/**
 * Its text is its own label or what a user entered, not description of the page around it.
 * Chrome reports a contenteditable element as an editable container, not as a form control.
 */
export function ownsContent(attributes?: ApcAttributes): boolean {
  return (
    (!!attributes?.formControlData &&
      attributes.formControlData.formControlType !== "FORM_CONTROL_TYPE_FIELDSET") ||
    attributes?.attributeType === "CONTENT_ATTRIBUTE_ANCHOR" ||
    attributes?.interactionInfo?.clickabilityReasons?.includes("CLICKABILITY_REASON_EDITABLE") ===
      true
  );
}

export function isRedacted(attributes?: ApcAttributes): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Older captures store redaction on the form control.
  return [attributes?.redactionDecision, attributes?.formControlData?.redactionDecision].some(
    (decision) =>
      typeof decision === "number" || decision?.startsWith("REDACTION_DECISION_REDACTED_") === true,
  );
}

type DisabledReason = NonNullable<
  NonNullable<ApcAttributes["interactionInfo"]>["interactionDisabledReasons"]
>[number];

function hasDisabledReason(attributes: ApcAttributes, ...reasons: DisabledReason[]): boolean {
  return (attributes.interactionInfo?.interactionDisabledReasons ?? []).some((reason) =>
    reasons.includes(reason),
  );
}

export function isDisabled(attributes: ApcAttributes): boolean {
  if (
    hasDisabledReason(
      attributes,
      "INTERACTION_DISABLED_REASON_DISABLED",
      "INTERACTION_DISABLED_REASON_ARIA_DISABLED",
    )
  )
    return true;
  // Chrome reports a readonly control as disabled, with no reason.
  return (
    attributes.interactionInfo?.isDisabled === true &&
    attributes.formControlData?.isReadonly !== true
  );
}

/** Marked by the page or by Chrome as something a user does not see. */
export function isHiddenFromView(attributes?: ApcAttributes): boolean {
  return (
    !!attributes &&
    hasDisabledReason(
      attributes,
      "INTERACTION_DISABLED_REASON_ARIA_HIDDEN",
      "INTERACTION_DISABLED_REASON_VISUALLY_UNREACHABLE",
    )
  );
}

/** Present but out of a pointer's reach, such as a real input hidden behind a styled one. */
export function isPointerBlocked(attributes: ApcAttributes): boolean {
  return hasDisabledReason(
    attributes,
    "INTERACTION_DISABLED_REASON_POINTER_EVENTS_NONE",
    "INTERACTION_DISABLED_REASON_VISUALLY_UNREACHABLE",
  );
}

export function classifyActions(attributes?: ApcAttributes): ApcAction[] {
  if (
    !attributes ||
    isDisabled(attributes) ||
    // A redacted control is still a target; only its value is withheld.
    (isRedacted(attributes) && !isLeafControl(attributes)) ||
    attributes.annotatedRoles?.includes("ANNOTATED_ROLE_CONTENT_HIDDEN") ||
    attributes.iframeData?.redactedFrameMetadata
  )
    return [];
  const info = attributes.interactionInfo;
  const control = attributes.formControlData;
  // A file input or select hidden behind a styled control is still set through the DOM. Text
  // fields are not: the same signals mark one behind an open modal, where typing lands elsewhere.
  const pointer = !!info && !isPointerBlocked(attributes);
  if (!pointer && !control) return [];
  const type = control?.formControlType;
  const reasons = info?.clickabilityReasons ?? [];
  const editable = reasons.includes("CLICKABILITY_REASON_EDITABLE");
  const text =
    type !== undefined && type !== "FORM_CONTROL_TYPE_UNSPECIFIED"
      ? textControls.has(type)
      : editable;
  const actions: ApcAction[] = [];
  // Chrome gives every form control the clickable-control reason, including one such as
  // <output> that only displays a value. A control is judged by its type instead.
  const typedControl = type !== undefined && type !== "FORM_CONTROL_TYPE_UNSPECIFIED";
  if (
    pointer &&
    ((type !== undefined && nativeClickControls.has(type)) ||
      (attributes.attributeType === "CONTENT_ATTRIBUTE_ANCHOR" && !!attributes.anchorData?.url) ||
      editable ||
      reasons.some(
        (reason) =>
          clickReasons.has(reason) &&
          !(typedControl && reason === "CLICKABILITY_REASON_CLICKABLE_CONTROL"),
      ))
  )
    actions.push("click");
  if (pointer && control?.isReadonly !== true) {
    if (text || (type !== undefined && valueControls.has(type))) actions.push("fill");
    if (text) actions.push("type");
  }
  if (type === "FORM_CONTROL_TYPE_SELECT_ONE" || type === "FORM_CONTROL_TYPE_SELECT_MULTIPLE")
    actions.push("select");
  if (type === "FORM_CONTROL_TYPE_INPUT_FILE") actions.push("upload");
  if (!pointer) return actions;
  if (
    reasons.some(
      (reason) =>
        reason === "CLICKABILITY_REASON_MOUSE_ENTER" ||
        reason === "CLICKABILITY_REASON_MOUSE_OVER" ||
        reason === "CLICKABILITY_REASON_MOUSE_HOVER" ||
        reason === "CLICKABILITY_REASON_HOVER_PSEUDO_CLASS",
    )
  )
    actions.push("hover");
  if (info?.scrollerInfo?.userScrollableHorizontal || info?.scrollerInfo?.userScrollableVertical)
    actions.push("scroll");
  return actions;
}
