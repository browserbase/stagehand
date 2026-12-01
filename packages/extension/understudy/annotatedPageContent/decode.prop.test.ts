import { create, toBinary, toJson, type MessageInitShape } from "@bufbuild/protobuf";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AnnotatedPageContentMode,
  AnnotatedPageContentSchema,
  AnnotatedPageContentVersion,
  ClickabilityReason,
  ContentAttributeType,
  FormControlType,
  IframeData_RedactedFrameMetadata_Reason,
  type ContentNode,
} from "./common_quality_data_pb.js";
import { decodeAnnotatedPageContent } from "./decode.js";

function fcParams(defaultSeed: number, defaultRuns = 100): fc.Parameters<unknown> {
  const numRuns = Number(process.env.FC_NUM_RUNS);
  return {
    numRuns: Number.isInteger(numRuns) && numRuns > 0 ? numRuns : defaultRuns,
    ...(process.env.FC_UNSEEDED === "1" ? {} : { seed: defaultSeed }),
  };
}

function encodeVarint(value: bigint): number[] {
  const bytes: number[] = [];
  let remaining = BigInt.asUintN(64, value);
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return bytes;
}

function encodeTag(fieldNumber: number, wireType: number): number[] {
  return encodeVarint(BigInt((fieldNumber << 3) | wireType));
}

function encodeUnknownField(
  fieldNumber: number,
  wireType: 0 | 1 | 2 | 5,
  payload: Uint8Array,
): Uint8Array {
  const tag = encodeTag(fieldNumber, wireType);
  switch (wireType) {
    case 0: {
      const value = payload.length > 0 ? BigInt(payload[0]!) : 0n;
      return Uint8Array.from([...tag, ...encodeVarint(value)]);
    }
    case 1: {
      const fixed = new Uint8Array(8);
      fixed.set(payload.subarray(0, 8));
      return Uint8Array.from([...tag, ...fixed]);
    }
    case 2:
      return Uint8Array.from([...tag, ...encodeVarint(BigInt(payload.length)), ...payload]);
    case 5: {
      const fixed = new Uint8Array(4);
      fixed.set(payload.subarray(0, 4));
      return Uint8Array.from([...tag, ...fixed]);
    }
    default: {
      const exhaustive: never = wireType;
      return exhaustive;
    }
  }
}

const supportedVersionArb = fc.constantFrom(
  AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_1_0,
  AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0,
);

const int32Arb = fc.integer({ min: -2_147_483_648, max: 2_147_483_647 });
const int64Arb = fc.bigInt({ min: -(1n << 63n), max: (1n << 63n) - 1n });
const safeUnicodeArb = fc.string({ unit: "grapheme-composite", maxLength: 40 });

const modeArb = fc.oneof(
  fc.constantFrom(AnnotatedPageContentMode.DEFAULT, AnnotatedPageContentMode.ACTIONABLE_ELEMENTS),
  fc.integer({ min: 10, max: 10_000 }) as fc.Arbitrary<AnnotatedPageContentMode>,
);

const attributeTypeArb = fc.oneof(
  fc.constantFrom(
    ContentAttributeType.CONTENT_ATTRIBUTE_UNKNOWN,
    ContentAttributeType.CONTENT_ATTRIBUTE_ROOT,
    ContentAttributeType.CONTENT_ATTRIBUTE_TEXT,
    ContentAttributeType.CONTENT_ATTRIBUTE_FORM_CONTROL,
    ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME,
  ),
  fc.integer({ min: 200, max: 10_000 }) as fc.Arbitrary<ContentAttributeType>,
);

const clickabilityReasonArb = fc.oneof(
  fc.constantFrom(
    ClickabilityReason.CLICKABLE_CONTROL,
    ClickabilityReason.CLICK_HANDLER,
    ClickabilityReason.EDITABLE,
  ),
  fc.integer({ min: 500, max: 10_000 }) as fc.Arbitrary<ClickabilityReason>,
);

const contentNodeArb: fc.Arbitrary<Record<string, unknown>> = fc.letrec((tie) => ({
  node: fc.record(
    {
      childrenNodes: fc.array(tie("node"), { maxLength: 3 }),
      contentAttributes: fc.record(
        {
          commonAncestorDomNodeId: int32Arb,
          attributeType: attributeTypeArb,
          contentData: fc.oneof(
            fc.record({
              case: fc.constant("textData" as const),
              value: fc.record({ textContent: safeUnicodeArb }, { requiredKeys: [] }),
            }),
            fc.record({
              case: fc.constant("formControlData" as const),
              value: fc.record(
                {
                  formControlType: fc.constantFrom(
                    FormControlType.UNSPECIFIED,
                    FormControlType.INPUT_EMAIL,
                    FormControlType.INPUT_PASSWORD,
                  ),
                  fieldName: safeUnicodeArb,
                  fieldValue: safeUnicodeArb,
                  isReadonly: fc.boolean(),
                },
                { requiredKeys: [] },
              ),
            }),
            fc.record({
              case: fc.constant("iframeData" as const),
              value: fc.record(
                {
                  data: fc.oneof(
                    fc.record({
                      case: fc.constant("frameData" as const),
                      value: fc.record(
                        {
                          url: safeUnicodeArb,
                          title: safeUnicodeArb,
                        },
                        { requiredKeys: [] },
                      ),
                    }),
                    fc.record({
                      case: fc.constant("redactedFrameMetadata" as const),
                      value: fc.record(
                        {
                          reason: fc.constantFrom(
                            IframeData_RedactedFrameMetadata_Reason.UNSPECIFIED,
                            IframeData_RedactedFrameMetadata_Reason.CROSS_SITE,
                            IframeData_RedactedFrameMetadata_Reason.CROSS_ORIGIN,
                          ),
                        },
                        { requiredKeys: [] },
                      ),
                    }),
                  ),
                },
                { requiredKeys: [] },
              ),
            }),
          ),
          interactionInfo: fc.record(
            {
              isDisabled: fc.boolean(),
              clickabilityReasons: fc.array(clickabilityReasonArb, { maxLength: 4 }),
            },
            { requiredKeys: [] },
          ),
        },
        { requiredKeys: [] },
      ),
    },
    { requiredKeys: [] },
  ),
})).node;

const validApcInitArb = fc.record(
  {
    version: supportedVersionArb,
    mode: modeArb,
    tabId: int32Arb,
    rootNode: contentNodeArb,
    mainFrameData: fc.record(
      {
        url: safeUnicodeArb,
        title: safeUnicodeArb,
        documentIdentifier: fc.record({ serializedToken: safeUnicodeArb }, { requiredKeys: [] }),
        mediaData: fc.record(
          {
            durationMilliseconds: int64Arb,
            currentPositionMilliseconds: int64Arb,
            isPlaying: fc.boolean(),
          },
          { requiredKeys: [] },
        ),
      },
      { requiredKeys: [] },
    ),
  },
  { requiredKeys: ["version"] },
);

function expectedVersionName(version: AnnotatedPageContentVersion): string {
  return version === AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_1_0
    ? "ANNOTATED_PAGE_CONTENT_VERSION_1_0"
    : "ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0";
}

function hasPrototypePollutionKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some(hasPrototypePollutionKey);
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") return true;
    if (hasPrototypePollutionKey((value as Record<string, unknown>)[key])) return true;
  }
  return false;
}

describe("APC protobuf decoder properties", () => {
  it("round-trips arbitrary valid APC messages & normalizes version aliases", () => {
    fc.assert(
      fc.property(validApcInitArb, (init) => {
        const message = create(
          AnnotatedPageContentSchema,
          init as MessageInitShape<typeof AnnotatedPageContentSchema>,
        );
        const bytes = toBinary(AnnotatedPageContentSchema, message);
        const decoded = decodeAnnotatedPageContent(Buffer.from(bytes).toString("base64"));

        const expected = {
          ...toJson(AnnotatedPageContentSchema, message),
          version: expectedVersionName(init.version),
        };
        expect(decoded).toStrictEqual(expected);
        expect(decoded.version).not.toBe("ANNOTATED_PAGE_CONTENT_VERSION_MAX_VALID");
      }),
      fcParams(0xa9c1001, 150),
    );
  });

  it("preserves full 64-bit signed integer precision across int64 fields", () => {
    fc.assert(
      fc.property(
        supportedVersionArb,
        int64Arb,
        int64Arb,
        int64Arb,
        (version, duration, position, startTimestamp) => {
          const message = create(AnnotatedPageContentSchema, {
            version,
            mainFrameData: {
              mediaData: {
                durationMilliseconds: duration,
                currentPositionMilliseconds: position,
                transcripts: [{ startTimestampMilliseconds: startTimestamp }],
              },
            },
          });
          const encoded = Buffer.from(toBinary(AnnotatedPageContentSchema, message)).toString(
            "base64",
          );
          const decoded = decodeAnnotatedPageContent(encoded);

          expect(decoded.mainFrameData?.mediaData?.durationMilliseconds).toBe(duration.toString());
          expect(decoded.mainFrameData?.mediaData?.currentPositionMilliseconds).toBe(
            position.toString(),
          );
          expect(
            decoded.mainFrameData?.mediaData?.transcripts?.[0]?.startTimestampMilliseconds,
          ).toBe(startTimestamp.toString());
        },
      ),
      fcParams(0xa9c1002, 150),
    );
  });

  it("preserves explicit default values without populating absent optional fields", () => {
    fc.assert(
      fc.property(
        supportedVersionArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (version, setTabId, setUrl, setIsPlaying, setMode) => {
          const message = create(AnnotatedPageContentSchema, {
            version,
            ...(setMode ? { mode: AnnotatedPageContentMode.DEFAULT } : {}),
            ...(setTabId ? { tabId: 0 } : {}),
            ...(setUrl || setIsPlaying
              ? {
                  mainFrameData: {
                    ...(setUrl ? { url: "" } : {}),
                    ...(setIsPlaying ? { mediaData: { isPlaying: false } } : {}),
                  },
                }
              : {}),
          });
          const encoded = Buffer.from(toBinary(AnnotatedPageContentSchema, message)).toString(
            "base64",
          );
          const decoded = decodeAnnotatedPageContent(encoded);

          expect(Object.hasOwn(decoded, "mode")).toBe(setMode);
          if (setMode) expect(decoded.mode).toBe("ANNOTATED_PAGE_CONTENT_MODE_DEFAULT");
          expect(Object.hasOwn(decoded, "tabId")).toBe(setTabId);
          if (setTabId) expect(decoded.tabId).toBe(0);
          expect(Object.hasOwn(decoded, "mainFrameData")).toBe(setUrl || setIsPlaying);
          if (setUrl || setIsPlaying) {
            expect(Object.hasOwn(decoded.mainFrameData!, "url")).toBe(setUrl);
            if (setUrl) expect(decoded.mainFrameData?.url).toBe("");
            expect(Object.hasOwn(decoded.mainFrameData!, "mediaData")).toBe(setIsPlaying);
            if (setIsPlaying) expect(decoded.mainFrameData?.mediaData?.isPlaying).toBe(false);
          }
        },
      ),
      fcParams(0xa9c1003, 100),
    );
  });

  it("ignores arbitrary unknown wire fields without corrupting decoded output", () => {
    const unknownFieldsArb = fc.array(
      fc.tuple(
        fc.integer({ min: 500, max: 50_000 }),
        fc.constantFrom<0 | 1 | 2 | 5>(0, 1, 2, 5),
        fc.uint8Array({ minLength: 0, maxLength: 16 }),
      ),
      { minLength: 1, maxLength: 6 },
    );

    fc.assert(
      fc.property(validApcInitArb, unknownFieldsArb, (init, unknownFields) => {
        const message = create(
          AnnotatedPageContentSchema,
          init as MessageInitShape<typeof AnnotatedPageContentSchema>,
        );
        const baseBytes = toBinary(AnnotatedPageContentSchema, message);
        const extras = unknownFields.map(([fieldNum, wireType, payload]) =>
          encodeUnknownField(fieldNum, wireType, payload),
        );
        const combined = Buffer.concat([Buffer.from(baseBytes), ...extras]);

        expect(decodeAnnotatedPageContent(combined.toString("base64"))).toStrictEqual(
          decodeAnnotatedPageContent(Buffer.from(baseBytes).toString("base64")),
        );
      }),
      fcParams(0xa9c1004, 100),
    );
  });

  it("preserves unknown enum values as numbers in both scalar and repeated fields", () => {
    const unknownEnumArb = fc.oneof(
      fc.integer({ min: 1000, max: 2_000_000 }),
      fc.integer({ min: -2_000_000, max: -1 }),
    );

    fc.assert(
      fc.property(
        supportedVersionArb,
        unknownEnumArb,
        unknownEnumArb,
        fc.array(unknownEnumArb, { minLength: 1, maxLength: 5 }),
        (version, unknownMode, unknownAttrType, unknownReasons) => {
          const message = create(AnnotatedPageContentSchema, {
            version,
            mode: unknownMode as AnnotatedPageContentMode,
            rootNode: {
              contentAttributes: {
                attributeType: unknownAttrType as ContentAttributeType,
                interactionInfo: {
                  clickabilityReasons: unknownReasons as ClickabilityReason[],
                },
              },
            } as ContentNode,
          });
          const decoded = decodeAnnotatedPageContent(
            Buffer.from(toBinary(AnnotatedPageContentSchema, message)).toString("base64"),
          );
          expect(decoded.mode).toBe(unknownMode);
          expect(decoded.rootNode?.contentAttributes?.attributeType).toBe(unknownAttrType);
          expect(decoded.rootNode?.contentAttributes?.interactionInfo?.clickabilityReasons).toEqual(
            unknownReasons,
          );
        },
      ),
      fcParams(0xa9c1005, 100),
    );
  });

  it("rejects missing and unsupported versions with exact version reporting", () => {
    const unsupportedVersionArb = int32Arb.filter(
      (v) =>
        v !== AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_1_0 &&
        v !==
          AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0,
    );

    fc.assert(
      fc.property(unsupportedVersionArb, (version) => {
        const wire = Uint8Array.from([...encodeTag(1, 0), ...encodeVarint(BigInt(version))]);
        expect(() => decodeAnnotatedPageContent(Buffer.from(wire).toString("base64"))).toThrow(
          `Unsupported annotated page content version: ${version}`,
        );
      }),
      fcParams(0xa9c1006, 150),
    );

    fc.assert(
      fc.property(int32Arb, (tabId) => {
        const message = create(AnnotatedPageContentSchema, { tabId });
        const encoded = Buffer.from(toBinary(AnnotatedPageContentSchema, message)).toString(
          "base64",
        );
        expect(() => decodeAnnotatedPageContent(encoded)).toThrow(
          "Unsupported annotated page content version: missing",
        );
      }),
      fcParams(0xa9c1007, 50),
    );
  });

  it("rejects unpadded, whitespace-padded, base64url, non-canonical trailing-bit, and non-string inputs", () => {
    const validBase64Arb = fc
      .tuple(supportedVersionArb, fc.option(int32Arb, { nil: undefined }))
      .map(([version, tabId]) => {
        const message = create(AnnotatedPageContentSchema, {
          version,
          ...(tabId !== undefined ? { tabId } : {}),
        });
        return Buffer.from(toBinary(AnnotatedPageContentSchema, message)).toString("base64");
      });

    // Unpadded base64
    fc.assert(
      fc.property(
        validBase64Arb.filter((s) => s.endsWith("=")),
        (b64) => {
          const unpadded = b64.replace(/=+$/, "");
          expect(() => decodeAnnotatedPageContent(unpadded)).toThrow(
            "Invalid annotated page content payload",
          );
        },
      ),
      fcParams(0xa9c1008, 100),
    );

    // Whitespace injected anywhere
    fc.assert(
      fc.property(
        validBase64Arb,
        fc.constantFrom(" ", "\n", "\r", "\t", "\f"),
        fc.nat({ max: 20 }),
        (b64, ws, rawPos) => {
          const pos = rawPos % (b64.length + 1);
          const mutated = b64.slice(0, pos) + ws + b64.slice(pos);
          expect(() => decodeAnnotatedPageContent(mutated)).toThrow(
            "Invalid annotated page content payload",
          );
        },
      ),
      fcParams(0xa9c1009, 100),
    );

    // Non-canonical trailing padding bits (flipping unused low bits before '=' or '==')
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    fc.assert(
      fc.property(
        validBase64Arb.filter((s) => s.endsWith("=")),
        fc.integer({ min: 1, max: 3 }),
        (b64, bitDelta) => {
          const padLen = b64.endsWith("==") ? 2 : 1;
          const idx = b64.length - padLen - 1;
          const charIndex = alphabet.indexOf(b64[idx]!);
          const mask = padLen === 2 ? 0x0f : 0x03;
          const badCharIndex = (charIndex & ~mask) | (bitDelta & mask);
          const nonCanonical = b64.slice(0, idx) + alphabet[badCharIndex]! + b64.slice(idx + 1);
          expect(() => decodeAnnotatedPageContent(nonCanonical)).toThrow(
            "Invalid annotated page content payload",
          );
        },
      ),
      fcParams(0xa9c100a, 100),
    );

    // Base64url characters and non-string runtime inputs
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom("-", "_").map((ch) => `CA${ch}=`),
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
          fc.boolean(),
          fc.constant({ toString: () => "CAE=" }),
          fc.constant(["CAE="]),
        ),
        (badInput) => {
          expect(() => decodeAnnotatedPageContent(badInput as never)).toThrow(
            "Invalid annotated page content payload",
          );
        },
      ),
      fcParams(0xa9c100b, 50),
    );
  });

  it("enforces total error/output contract on arbitrary raw binary payloads", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 128 }), (bytes) => {
        const content = Buffer.from(bytes).toString("base64");
        try {
          const decoded = decodeAnnotatedPageContent(content);
          expect([
            "ANNOTATED_PAGE_CONTENT_VERSION_1_0",
            "ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0",
          ]).toContain(decoded.version);
          expect(hasPrototypePollutionKey(decoded)).toBe(false);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          const message = (error as Error).message;
          const isPayloadError = message === "Invalid annotated page content payload";
          const isVersionError = message.startsWith("Unsupported annotated page content version: ");
          expect(isPayloadError || isVersionError).toBe(true);
          if (isPayloadError) {
            expect((error as Error).cause).toBeDefined();
          }
        }
      }),
      fcParams(0xa9c100c, 300),
    );
  });

  it("honors oneof last-writer-wins when multiple branches appear on the wire", () => {
    fc.assert(
      fc.property(
        supportedVersionArb,
        safeUnicodeArb,
        fc.constantFrom(
          IframeData_RedactedFrameMetadata_Reason.CROSS_SITE,
          IframeData_RedactedFrameMetadata_Reason.CROSS_ORIGIN,
        ),
        (version, url, reason) => {
          const first = create(AnnotatedPageContentSchema, {
            version,
            rootNode: {
              contentAttributes: {
                contentData: {
                  case: "iframeData",
                  value: {
                    data: {
                      case: "frameData",
                      value: { url },
                    },
                  },
                },
              },
            },
          });
          const second = create(AnnotatedPageContentSchema, {
            version,
            rootNode: {
              contentAttributes: {
                contentData: {
                  case: "iframeData",
                  value: {
                    data: {
                      case: "redactedFrameMetadata",
                      value: { reason },
                    },
                  },
                },
              },
            },
          });
          const merged = Buffer.concat([
            Buffer.from(toBinary(AnnotatedPageContentSchema, first)),
            Buffer.from(toBinary(AnnotatedPageContentSchema, second)),
          ]);
          const decoded = decodeAnnotatedPageContent(merged.toString("base64"));
          const iframeData = decoded.rootNode?.contentAttributes?.iframeData;
          expect(iframeData?.frameData).toBeUndefined();
          expect(iframeData?.redactedFrameMetadata?.reason).toBe(
            reason === IframeData_RedactedFrameMetadata_Reason.CROSS_SITE
              ? "REASON_CROSS_SITE"
              : "REASON_CROSS_ORIGIN",
          );
        },
      ),
      fcParams(0xa9c100d, 50),
    );
  });
});
