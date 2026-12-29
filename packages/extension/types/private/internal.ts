export type EncodedId = `${number}-${number}`;

export interface ZodPathSegments {
  segments: Array<string | number | { except: ReadonlySet<string> }>;
}

export type InitScriptSource<Arg> = string | { content: string } | ((arg: Arg) => unknown);
