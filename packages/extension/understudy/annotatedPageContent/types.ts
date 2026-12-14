import type { AnnotatedPageContent } from "./decode.js";

export type ApcContentNode = NonNullable<AnnotatedPageContent["rootNode"]>;
export type ApcAttributes = NonNullable<ApcContentNode["contentAttributes"]>;
export type ApcFrameData = NonNullable<AnnotatedPageContent["mainFrameData"]>;
