import { describe, expect, it } from "vitest";
import { classifyActions, isRedacted } from "./actions.js";
import type { ApcAttributes } from "./types.js";

function control(
  formControlType: NonNullable<ApcAttributes["formControlData"]>["formControlType"],
): ApcAttributes {
  return { formControlData: { formControlType }, interactionInfo: {} };
}

describe("APC action facts", () => {
  it.each([
    ["FORM_CONTROL_TYPE_INPUT_EMAIL", ["click", "fill", "type"]],
    ["FORM_CONTROL_TYPE_CONTENT_EDITABLE", ["click", "fill", "type"]],
    ["FORM_CONTROL_TYPE_INPUT_DATE", ["click", "fill"]],
    ["FORM_CONTROL_TYPE_INPUT_CHECKBOX", ["click"]],
    ["FORM_CONTROL_TYPE_SELECT_ONE", ["click", "select"]],
    ["FORM_CONTROL_TYPE_SELECT_MULTIPLE", ["click", "select"]],
    ["FORM_CONTROL_TYPE_INPUT_FILE", ["click", "upload"]],
    ["FORM_CONTROL_TYPE_INPUT_HIDDEN", []],
    [99, []],
  ] as const)("classifies %s without guessing from unknown enums", (type, actions) => {
    expect(classifyActions(control(type))).toEqual(actions);
  });

  it("does not offer a control that only displays a value, such as <output>, for a click", () => {
    const readout = (...clickabilityReasons: string[]): ApcAttributes => ({
      ...control("FORM_CONTROL_TYPE_OUTPUT"),
      interactionInfo: { clickabilityReasons } as ApcAttributes["interactionInfo"],
    });
    expect(classifyActions(readout("CLICKABILITY_REASON_CLICKABLE_CONTROL"))).toEqual([]);
    expect(
      classifyActions(
        readout("CLICKABILITY_REASON_CLICKABLE_CONTROL", "CLICKABILITY_REASON_CLICK_HANDLER"),
      ),
    ).toEqual(["click"]);
    expect(classifyActions(readout("CLICKABILITY_REASON_CURSOR_POINTER"))).toEqual(["click"]);
  });

  it("still trusts the clickable-control reason on an element with no control type", () => {
    const interactionInfo: ApcAttributes["interactionInfo"] = {
      clickabilityReasons: ["CLICKABILITY_REASON_CLICKABLE_CONTROL"],
    };
    expect(classifyActions({ interactionInfo })).toEqual(["click"]);
    expect(
      classifyActions({ ...control("FORM_CONTROL_TYPE_UNSPECIFIED"), interactionInfo }),
    ).toEqual(["click"]);
    expect(classifyActions({ ...control(99), interactionInfo })).toEqual(["click"]);
  });

  it("does not turn specialized native controls into text fields", () => {
    expect(
      classifyActions({
        ...control("FORM_CONTROL_TYPE_INPUT_DATE"),
        interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_EDITABLE"] },
      }),
    ).toEqual(["click", "fill"]);
    expect(
      classifyActions({
        interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_EDITABLE"] },
      }),
    ).toEqual(["click", "fill", "type"]);
  });

  it("keeps readonly controls clickable & excludes disabled controls", () => {
    const attributes = control("FORM_CONTROL_TYPE_INPUT_TEXT");
    attributes.formControlData!.isReadonly = true;
    expect(classifyActions(attributes)).toEqual(["click"]);
    // Chrome reports a readonly control as disabled, with no reason.
    attributes.interactionInfo = { isDisabled: true };
    expect(classifyActions(attributes)).toEqual(["click"]);
    for (const reason of [
      "INTERACTION_DISABLED_REASON_DISABLED",
      "INTERACTION_DISABLED_REASON_ARIA_DISABLED",
    ] as const) {
      attributes.interactionInfo = { isDisabled: true, interactionDisabledReasons: [reason] };
      expect(classifyActions(attributes)).toEqual([]);
    }
    const editable = control("FORM_CONTROL_TYPE_INPUT_TEXT");
    editable.interactionInfo = { isDisabled: true };
    expect(classifyActions(editable)).toEqual([]);
  });

  it.each([
    ["FORM_CONTROL_TYPE_INPUT_TEXT", []],
    ["FORM_CONTROL_TYPE_INPUT_DATE", []],
    ["FORM_CONTROL_TYPE_SELECT_ONE", ["select"]],
    ["FORM_CONTROL_TYPE_INPUT_FILE", ["upload"]],
    ["FORM_CONTROL_TYPE_INPUT_CHECKBOX", []],
    ["FORM_CONTROL_TYPE_BUTTON_BUTTON", []],
  ] as const)("keeps only selecting & uploading for an unreachable %s", (type, actions) => {
    const unreachable: ApcAttributes["interactionInfo"][] = [
      undefined,
      { interactionDisabledReasons: ["INTERACTION_DISABLED_REASON_VISUALLY_UNREACHABLE"] },
      {
        interactionDisabledReasons: ["INTERACTION_DISABLED_REASON_POINTER_EVENTS_NONE"],
        clickabilityReasons: ["CLICKABILITY_REASON_MOUSE_HOVER"],
        scrollerInfo: { userScrollableVertical: true },
      },
    ];
    for (const interactionInfo of unreachable)
      expect(
        classifyActions({ formControlData: { formControlType: type }, interactionInfo }),
      ).toEqual(actions);
    expect(
      classifyActions({
        interactionInfo: {
          clickabilityReasons: ["CLICKABILITY_REASON_CLICK_HANDLER"],
          interactionDisabledReasons: ["INTERACTION_DISABLED_REASON_VISUALLY_UNREACHABLE"],
        },
      }),
    ).toEqual([]);
  });

  it("uses current click, hover & scroll signals, not focusability or legacy flags", () => {
    expect(
      classifyActions({
        interactionInfo: { isFocusable: true, isClickable: true, isEditable: true },
      }),
    ).toEqual([]);
    expect(classifyActions({ interactionInfo: { clickabilityReasons: [99] } })).toEqual([]);
    expect(
      classifyActions({
        interactionInfo: {
          clickabilityReasons: [
            "CLICKABILITY_REASON_CLICK_HANDLER",
            "CLICKABILITY_REASON_MOUSE_HOVER",
          ],
          scrollerInfo: { userScrollableVertical: true },
        },
      }),
    ).toEqual(["click", "hover", "scroll"]);
  });

  it("does not infer clicking from the legacy signal that also covers mouseover & mouseenter", () => {
    expect(
      classifyActions({
        interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_MOUSE_EVENTS"] },
      }),
    ).toEqual([]);
  });

  it("keeps redacted controls as targets & drops other redacted content, including unknown decisions", () => {
    for (const redactionDecision of [
      "REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD",
      99,
    ] as const) {
      const attributes = { ...control("FORM_CONTROL_TYPE_INPUT_PASSWORD"), redactionDecision };
      expect(isRedacted(attributes)).toBe(true);
      expect(classifyActions(attributes)).toEqual(["click", "fill", "type"]);
      expect(
        classifyActions({
          redactionDecision,
          interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_CLICK_HANDLER"] },
        }),
      ).toEqual([]);
    }
    expect(
      isRedacted({
        redactionDecision: "REDACTION_DECISION_NO_REDACTION_NECESSARY",
        formControlData: { redactionDecision: "REDACTION_DECISION_REDACTED_IS_OTP" },
      }),
    ).toBe(true);
    expect(
      classifyActions({
        ...control("FORM_CONTROL_TYPE_INPUT_PASSWORD"),
        redactionDecision: "REDACTION_DECISION_UNREDACTED_EMPTY_PASSWORD",
      }),
    ).toEqual(["click", "fill", "type"]);
  });
});
