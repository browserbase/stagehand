import { fromBinary, isFieldSet, toJson } from "@bufbuild/protobuf";
import {
  AnnotatedPageContentSchema,
  AnnotatedPageContentVersion,
  type AnnotatedPageContentJson,
} from "./common_quality_data_pb.js";

// Generated JSON types use string literals for enums, but unknown values serialize as numbers.
type WithUnknownEnums<T> = T extends string
  ? string extends T
    ? T
    : T | number
  : T extends object
    ? { [K in keyof T]: WithUnknownEnums<T[K]> }
    : T;

export type AnnotatedPageContent = WithUnknownEnums<AnnotatedPageContentJson>;

export function decodeAnnotatedPageContent(content: string): AnnotatedPageContent {
  let decoded;
  try {
    const bytes = Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
    decoded = fromBinary(AnnotatedPageContentSchema, bytes);
  } catch (cause) {
    throw new Error("Invalid annotated page content payload", { cause });
  }
  if (
    decoded.version !== AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_1_0 &&
    decoded.version !==
      AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0
  ) {
    const version = isFieldSet(decoded, AnnotatedPageContentSchema.field.version)
      ? decoded.version
      : "missing";
    throw new Error(`Unsupported annotated page content version: ${version}`);
  }
  // ProtoJSON preserves optional field presence, enum names, & 64-bit integers as strings.
  return {
    ...toJson(AnnotatedPageContentSchema, decoded),
    // MAX_VALID aliases the latest version & can change when the schema is updated.
    version:
      decoded.version === AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_1_0
        ? "ANNOTATED_PAGE_CONTENT_VERSION_1_0"
        : "ANNOTATED_PAGE_CONTENT_VERSION_ONLY_ACTIONABLE_ELEMENTS_1_0",
  };
}
