import { fromBinary, toJson } from "@bufbuild/protobuf";
import {
  AnnotatedPageContentSchema,
  AnnotatedPageContentVersion,
  type AnnotatedPageContentJson,
} from "./common_quality_data_pb.js";

export type AnnotatedPageContent = AnnotatedPageContentJson;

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
    throw new Error(`Unsupported annotated page content version: ${decoded.version ?? "missing"}`);
  }
  // ProtoJSON preserves optional field presence, enum names, & 64-bit integers as strings.
  return toJson(AnnotatedPageContentSchema, decoded);
}
