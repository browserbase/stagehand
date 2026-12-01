import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import { decodeAnnotatedPageContent } from "./decode.js";
import type { ContentAttributeTypeJson } from "./common_quality_data_pb.js";

const fixture = readFileSync(new URL("./fixtures/content.base64", import.meta.url), "utf8").trim();
const expected = {
  version: "ANNOTATED_PAGE_CONTENT_VERSION_1_0",
  mode: "ANNOTATED_PAGE_CONTENT_MODE_ACTIONABLE_ELEMENTS",
  rootNode: {
    childrenNodes: [
      {
        contentAttributes: {
          attributeType: "CONTENT_ATTRIBUTE_TEXT",
          textData: { textContent: "Hello, 世界" },
        },
      },
      {
        contentAttributes: {
          commonAncestorDomNodeId: 42,
          attributeType: "CONTENT_ATTRIBUTE_FORM_CONTROL",
          formControlData: {
            formControlType: "FORM_CONTROL_TYPE_INPUT_EMAIL",
            fieldName: "email",
            isReadonly: false,
          },
          interactionInfo: {
            isDisabled: false,
            clickabilityReasons: ["CLICKABILITY_REASON_EDITABLE"],
          },
        },
      },
      {
        contentAttributes: {
          commonAncestorDomNodeId: 50,
          attributeType: "CONTENT_ATTRIBUTE_IFRAME",
          iframeData: {
            frameData: {
              documentIdentifier: { serializedToken: "child-document" },
              url: "https://child.example/",
            },
          },
        },
        childrenNodes: [
          {
            contentAttributes: {
              commonAncestorDomNodeId: 42,
              attributeType: "CONTENT_ATTRIBUTE_FORM_CONTROL",
              redactionDecision: "REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD",
              formControlData: {
                formControlType: "FORM_CONTROL_TYPE_INPUT_PASSWORD",
                fieldValue: "",
              },
            },
          },
        ],
      },
      {
        contentAttributes: {
          attributeType: "CONTENT_ATTRIBUTE_IFRAME",
          iframeData: { redactedFrameMetadata: { reason: "REASON_CROSS_ORIGIN" } },
        },
      },
    ],
  },
  mainFrameData: {
    documentIdentifier: { serializedToken: "main-document" },
    url: "https://main.example/",
    mediaData: { durationMilliseconds: "9007199254740993", isPlaying: false },
  },
};

describe("APC protobuf decoding", () => {
  it("preserves hierarchy, source identity, frame attribution & redaction metadata", () => {
    expect(decodeAnnotatedPageContent(fixture)).toStrictEqual(expected);
  });

  it("preserves explicit defaults & int64 precision without filling absent fields", () => {
    const decoded = decodeAnnotatedPageContent(fixture);
    expect(decoded.mainFrameData?.mediaData).toStrictEqual({
      durationMilliseconds: "9007199254740993",
      isPlaying: false,
    });
    expect(decodeAnnotatedPageContent("CAE=")).toStrictEqual({
      version: "ANNOTATED_PAGE_CONTENT_VERSION_1_0",
    });
  });

  it("accepts the legacy actionable version without filtering its content", () => {
    const bytes = Buffer.concat([Buffer.from(fixture, "base64"), Buffer.from([0x08, 0x02])]);
    expect(decodeAnnotatedPageContent(bytes.toString("base64"))).toStrictEqual({
      ...expected,
      version: "ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0",
    });
  });

  it("ignores unknown fields & preserves unknown content enum values", () => {
    const bytes = Buffer.concat([Buffer.from(fixture, "base64"), Buffer.from([0xa0, 0x06, 0x01])]);
    expect(decodeAnnotatedPageContent(bytes.toString("base64"))).toStrictEqual(expected);
    const unknownType = Buffer.from([0x08, 0x01, 0x12, 0x04, 0x12, 0x02, 0x18, 0x63]);
    expect(decodeAnnotatedPageContent(unknownType.toString("base64"))).toStrictEqual({
      version: "ANNOTATED_PAGE_CONTENT_VERSION_1_0",
      rootNode: { contentAttributes: { attributeType: 99 } },
    });

    const decoded = decodeAnnotatedPageContent(fixture);
    type Node = NonNullable<typeof decoded.rootNode>;
    type Attributes = NonNullable<Node["contentAttributes"]>;
    expectTypeOf<Attributes["attributeType"]>().toEqualTypeOf<
      ContentAttributeTypeJson | number | undefined
    >();
    expectTypeOf<Node["childrenNodes"]>().toEqualTypeOf<Node[] | undefined>();
    type Reasons = NonNullable<NonNullable<Attributes["interactionInfo"]>["clickabilityReasons"]>;
    expectTypeOf<Reasons[number]>().extract<number>().toEqualTypeOf<number>();
    expectTypeOf<NonNullable<Attributes["textData"]>["textContent"]>().toEqualTypeOf<
      string | undefined
    >();
    expectTypeOf(decoded.mainFrameData?.mediaData?.durationMilliseconds).toEqualTypeOf<
      string | undefined
    >();
  });

  it.each([
    ["", "missing"],
    ["CAA=", "0"],
    ["CGM=", "99"],
  ])("rejects missing or unsupported versions: %s", (content, version) => {
    expect(() => decodeAnnotatedPageContent(content)).toThrow(
      `Unsupported annotated page content version: ${version}`,
    );
  });

  it.each(["not!base64", "A", "EgU=", "AA==", "CAEPAQ=="])(
    "rejects malformed payloads: %s",
    (content) => {
      expect(() => decodeAnnotatedPageContent(content)).toThrow(
        "Invalid annotated page content payload",
      );
    },
  );
});
