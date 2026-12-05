import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { trimApcSchema } from "../scripts/trim-apc-schema.mjs";

function fcParams(defaultSeed: number, defaultRuns = 80): fc.Parameters<unknown> {
  const numRuns = Number(process.env.FC_NUM_RUNS);
  return {
    numRuns: Number.isInteger(numRuns) && numRuns > 0 ? numRuns : defaultRuns,
    ...(process.env.FC_UNSEEDED === "1" ? {} : { seed: defaultSeed }),
  };
}

type SyntheticMessage = {
  kind: "message";
  name: string;
  deps: string[];
  nestedMessages: readonly { name: string; deps: string[] }[];
  nestedEnums: readonly string[];
  hasMapField: boolean;
  hasOneof: boolean;
  hasTrickyComments: boolean;
  leadingComments: string[];
};

type SyntheticEnum = {
  kind: "enum";
  name: string;
  leadingComments: string[];
};

type SyntheticDecl = SyntheticMessage | SyntheticEnum;

type BuiltSchema = {
  source: string;
  file: {
    package: string;
    dependency: string[];
    service: unknown[];
    extension: unknown[];
    messageType: Array<{
      name: string;
      field: Array<{ typeName?: string }>;
      nestedType: Array<{
        name: string;
        field: Array<{ typeName?: string }>;
        nestedType: unknown[];
        enumType: unknown[];
        extension?: unknown[];
      }>;
      enumType: Array<{ name: string }>;
      extension?: unknown[];
    }>;
    enumType: Array<{ name: string }>;
    sourceCodeInfo: { location: Array<{ path: number[]; span: number[] }> };
  };
  expectedRetained: Set<string>;
};

function buildSchema(pkg: string, headerLines: string[], decls: SyntheticDecl[]): BuiltSchema {
  const prefix = pkg ? `.${pkg}` : "";
  const lines: string[] = [...headerLines];
  const messageType: BuiltSchema["file"]["messageType"] = [];
  const enumType: BuiltSchema["file"]["enumType"] = [];
  const locations: Array<{ path: number[]; span: number[] }> = [];

  for (const decl of decls) {
    if (lines.length > 0) lines.push("");
    for (const comment of decl.leadingComments) {
      lines.push(`// ${comment}`);
    }
    const start = lines.length;
    if (decl.kind === "message") {
      const index = messageType.length;
      lines.push(`message ${decl.name} {`);
      if (decl.hasTrickyComments) {
        lines.push('  // comment with braces { } and "quotes"');
        lines.push("  /* block comment { message Fake {} } */");
        lines.push('  string note = 99 [default = "{ not a block }"];');
      }
      const fields: Array<{ typeName?: string }> = [];
      let fieldNum = 1;
      for (const dep of decl.deps) {
        fields.push({ typeName: dep });
        lines.push(`  ${dep.replace(/^\./, "")} f_${fieldNum} = ${fieldNum};`);
        fieldNum++;
      }
      if (decl.hasOneof && decl.deps.length > 0) {
        lines.push("  oneof choice {");
        lines.push(`    string alt_text = ${fieldNum++};`);
        lines.push("  }");
      }
      const nestedType: BuiltSchema["file"]["messageType"][number]["nestedType"] = [];
      for (const nested of decl.nestedMessages) {
        lines.push(`  message ${nested.name} {`);
        const nestedFields: Array<{ typeName?: string }> = [];
        let nf = 1;
        for (const dep of nested.deps) {
          nestedFields.push({ typeName: dep });
          lines.push(`    ${dep.replace(/^\./, "")} nf_${nf} = ${nf};`);
          nf++;
        }
        lines.push("  }");
        nestedType.push({
          name: nested.name,
          field: nestedFields,
          nestedType: [],
          enumType: [],
        });
      }
      if (decl.hasMapField && decl.deps.length > 0) {
        const valType = decl.deps[0]!;
        lines.push(`  map<string, ${valType.replace(/^\./, "")}> entries = ${fieldNum++};`);
        nestedType.push({
          name: "EntriesEntry",
          field: [{}, { typeName: valType }],
          nestedType: [],
          enumType: [],
        });
      }
      const nestedEnums: Array<{ name: string }> = [];
      for (const ne of decl.nestedEnums) {
        lines.push(`  enum ${ne} { ${ne.toUpperCase()}_UNSPECIFIED = 0; }`);
        nestedEnums.push({ name: ne });
      }
      lines.push("}");
      const end = lines.length - 1;
      messageType.push({
        name: decl.name,
        field: fields,
        nestedType,
        enumType: nestedEnums,
      });
      locations.push({ path: [4, index], span: [start, 0, end, lines[end]!.length] });
    } else {
      const index = enumType.length;
      lines.push(`enum ${decl.name} {`);
      lines.push(`  ${decl.name.toUpperCase()}_UNSPECIFIED = 0;`);
      lines.push("}");
      const end = lines.length - 1;
      enumType.push({ name: decl.name });
      locations.push({ path: [5, index], span: [start, 0, end, lines[end]!.length] });
    }
  }

  // Reference BFS closure
  const ownerOf = new Map<string, string>();
  const edges = new Map<string, string[]>();
  for (const decl of decls) {
    const full = `${prefix}.${decl.name}`;
    ownerOf.set(full, decl.name);
    if (decl.kind === "message") {
      const outs: string[] = [...decl.deps];
      for (const n of decl.nestedMessages) {
        ownerOf.set(`${full}.${n.name}`, decl.name);
        outs.push(...n.deps);
      }
      for (const ne of decl.nestedEnums) {
        ownerOf.set(`${full}.${ne}`, decl.name);
      }
      edges.set(decl.name, outs);
    } else {
      edges.set(decl.name, []);
    }
  }

  const expectedRetained = new Set<string>();
  const queue = ["AnnotatedPageContent"];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (expectedRetained.has(cur)) continue;
    expectedRetained.add(cur);
    for (const target of edges.get(cur) ?? []) {
      const owner = ownerOf.get(target)!;
      if (!expectedRetained.has(owner)) queue.push(owner);
    }
  }

  return {
    source: `${lines.join("\n")}\n`,
    file: {
      package: pkg,
      dependency: [],
      service: [],
      extension: [],
      messageType,
      enumType,
      sourceCodeInfo: { location: locations },
    },
    expectedRetained,
  };
}

function rebuildDescriptorForTrimmed(trimmed: string, original: BuiltSchema["file"]) {
  const lines = trimmed.split("\n");
  const retainedMessages: BuiltSchema["file"]["messageType"] = [];
  const retainedEnums: BuiltSchema["file"]["enumType"] = [];
  const locations: Array<{ path: number[]; span: number[] }> = [];

  for (const msg of original.messageType) {
    const start = lines.findIndex((line) => line === `message ${msg.name} {`);
    if (start === -1) continue;
    let end = start;
    while (end < lines.length && lines[end] !== "}") end++;
    const index = retainedMessages.length;
    retainedMessages.push(msg);
    locations.push({ path: [4, index], span: [start, 0, end, lines[end]!.length] });
  }

  for (const en of original.enumType) {
    const start = lines.findIndex((line) => line === `enum ${en.name} {`);
    if (start === -1) continue;
    let end = start;
    while (end < lines.length && lines[end] !== "}") end++;
    const index = retainedEnums.length;
    retainedEnums.push(en);
    locations.push({ path: [5, index], span: [start, 0, end, lines[end]!.length] });
  }

  return {
    ...original,
    messageType: retainedMessages,
    enumType: retainedEnums,
    sourceCodeInfo: { location: locations },
  };
}

const schemaGraphArb = fc
  .tuple(
    fc.constantFrom("", "opt.proto", "optimization_guide.proto"),
    fc.boolean(),
    fc.integer({ min: 1, max: 6 }),
    fc.integer({ min: 0, max: 4 }),
    fc.integer({ min: 0, max: 1000 }),
  )
  .chain(([pkg, includeHeader, extraMsgs, numEnums, shuffleSeed]) => {
    const msgNames = [
      "AnnotatedPageContent",
      ...Array.from({ length: extraMsgs }, (_, i) => `Msg${i}`),
    ];
    const enumNames = Array.from({ length: numEnums }, (_, i) => `Enum${i}`);
    const prefix = pkg ? `.${pkg}` : "";
    const allTargets = [
      ...msgNames.map((n) => `${prefix}.${n}`),
      ...enumNames.map((n) => `${prefix}.${n}`),
      // Also allow referencing a nested type on Msg0 if present
      ...(extraMsgs > 0 ? [`${prefix}.Msg0.NestedMsg`, `${prefix}.Msg0.NestedEnum`] : []),
    ];

    const declArbs: fc.Arbitrary<SyntheticDecl>[] = [
      ...msgNames.map((name) =>
        fc.record({
          kind: fc.constant("message" as const),
          name: fc.constant(name),
          deps: fc.array(fc.constantFrom(...allTargets), { maxLength: 3 }),
          nestedMessages:
            name === "Msg0"
              ? fc
                  .array(fc.constantFrom(...allTargets), { maxLength: 2 })
                  .map((deps) => [{ name: "NestedMsg", deps }])
              : fc.constant([]),
          nestedEnums: name === "Msg0" ? fc.constant(["NestedEnum"]) : fc.constant([]),
          hasMapField: fc.boolean(),
          hasOneof: fc.boolean(),
          hasTrickyComments: fc.boolean(),
          leadingComments: fc.array(fc.constantFrom("Doc line 1", "Next ID: 5", "Details here"), {
            maxLength: 2,
          }),
        }),
      ),
      ...enumNames.map((name) =>
        fc.record({
          kind: fc.constant("enum" as const),
          name: fc.constant(name),
          leadingComments: fc.array(fc.constantFrom("Enum doc", "Deprecated soon"), {
            maxLength: 2,
          }),
        }),
      ),
    ];

    return fc.tuple(...declArbs).map((decls) => {
      // Deterministic permutation of declaration order
      const ordered = [...decls].sort(
        (a, b) =>
          ((a.name.charCodeAt(0) * 31 + shuffleSeed) % 97) -
          ((b.name.charCodeAt(0) * 31 + shuffleSeed) % 97),
      );
      const headerLines = includeHeader
        ? [
            "// Copyright Header",
            "",
            'edition = "2023";',
            ...(pkg ? [`package ${pkg};`] : []),
            "option optimize_for = LITE_RUNTIME;",
          ]
        : [];
      return buildSchema(pkg, headerLines, ordered);
    });
  });

describe("trimApcSchema properties", () => {
  it("retains the exact transitive dependency closure in original declaration order", () => {
    fc.assert(
      fc.property(schemaGraphArb, (built) => {
        const trimmed = trimApcSchema(built.source, built.file);
        const declared = [...trimmed.matchAll(/^(?:message|enum) (\w+) \{/gm)].map((m) => m[1]!);

        expect(new Set(declared)).toStrictEqual(built.expectedRetained);

        // Order matches original source order
        const originalOrder = [...built.source.matchAll(/^(?:message|enum) (\w+) \{/gm)]
          .map((m) => m[1]!)
          .filter((name) => built.expectedRetained.has(name));
        expect(declared).toStrictEqual(originalOrder);
      }),
      fcParams(0xa9c3001, 100),
    );
  });

  it("is strictly idempotent: trim(trim(s)) === trim(s)", () => {
    fc.assert(
      fc.property(schemaGraphArb, (built) => {
        const once = trimApcSchema(built.source, built.file);
        const secondDescriptor = rebuildDescriptorForTrimmed(once, built.file);
        const twice = trimApcSchema(once, secondDescriptor);

        expect(twice).toBe(once);
        const bannerCount = once
          .split("\n")
          .filter((line) => line.startsWith("// Generated APC dependency subset;")).length;
        expect(bannerCount).toBe(1);
      }),
      fcParams(0xa9c3002, 100),
    );
  });

  it("rejects imports, services, top-level extensions, nested extensions, unknown deps & bad spans", () => {
    fc.assert(
      fc.property(schemaGraphArb, (built) => {
        // Non-empty dependency
        expect(() =>
          trimApcSchema(built.source, { ...built.file, dependency: ["other.proto"] }),
        ).toThrow("self-contained schema without services or extensions");

        // Non-empty service
        expect(() =>
          trimApcSchema(built.source, { ...built.file, service: [{ name: "Svc" }] }),
        ).toThrow("self-contained schema without services or extensions");

        // Non-empty top-level extension
        expect(() =>
          trimApcSchema(built.source, { ...built.file, extension: [{ name: "ext" }] }),
        ).toThrow("self-contained schema without services or extensions");

        // Non-empty nested extension
        const withNestedExt = {
          ...built.file,
          messageType: built.file.messageType.map((m, idx) =>
            idx === 0 ? { ...m, extension: [{ name: "nested_ext" }] } : m,
          ),
        };
        expect(() => trimApcSchema(built.source, withNestedExt)).toThrow(
          "self-contained schema without services or extensions",
        );

        // Unknown dependency from AnnotatedPageContent
        const withUnknown = {
          ...built.file,
          messageType: built.file.messageType.map((m) =>
            m.name === "AnnotatedPageContent"
              ? { ...m, field: [...m.field, { typeName: ".missing.Ghost" }] }
              : m,
          ),
        };
        expect(() => trimApcSchema(built.source, withUnknown)).toThrow(
          "Unknown APC dependency: .missing.Ghost",
        );

        // Missing source span
        expect(() =>
          trimApcSchema(built.source, { ...built.file, sourceCodeInfo: { location: [] } }),
        ).toThrow("Missing protoc source span");

        // Out-of-bounds span
        const withBadSpan = {
          ...built.file,
          sourceCodeInfo: {
            location: built.file.sourceCodeInfo.location.map((loc, idx) =>
              idx === 0 ? { ...loc, span: [0, 0, 99999, 1] } : loc,
            ),
          },
        };
        expect(() => trimApcSchema(built.source, withBadSpan)).toThrow(
          "APC declaration must occupy complete lines",
        );
      }),
      fcParams(0xa9c3003, 40),
    );
  });

  it("preserves the committed common_quality_data.proto byte-for-byte on re-trim", () => {
    const proto = readFileSync(
      new URL("../understudy/annotatedPageContent/common_quality_data.proto", import.meta.url),
      "utf8",
    );
    const lines = proto.split("\n");
    const messageType: Array<{
      name: string;
      field: Array<{ typeName?: string }>;
      nestedType: unknown[];
      enumType: unknown[];
    }> = [];
    const enumType: Array<{ name: string }> = [];
    const locations: Array<{ path: number[]; span: number[] }> = [];

    for (let i = 0; i < lines.length; i++) {
      const match = /^(message|enum) (\w+) \{/.exec(lines[i]!);
      if (!match) continue;
      let depth = 0;
      let end = i;
      for (; end < lines.length; end++) {
        for (const ch of lines[end]!) {
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
        }
        if (depth === 0) break;
      }
      if (match[1] === "message") {
        const idx = messageType.length;
        messageType.push({ name: match[2]!, field: [], nestedType: [], enumType: [] });
        locations.push({ path: [4, idx], span: [i, 0, end, lines[end]!.length] });
      } else {
        const idx = enumType.length;
        enumType.push({ name: match[2]! });
        locations.push({ path: [5, idx], span: [i, 0, end, lines[end]!.length] });
      }
    }

    // Wire AnnotatedPageContent to reference every top-level declaration so all are retained
    const apc = messageType.find((m) => m.name === "AnnotatedPageContent")!;
    apc.field = [
      ...messageType.map((m) => ({ typeName: `.optimization_guide.proto.${m.name}` })),
      ...enumType.map((e) => ({ typeName: `.optimization_guide.proto.${e.name}` })),
    ];

    const retrimmed = trimApcSchema(proto, {
      package: "optimization_guide.proto",
      dependency: [],
      service: [],
      extension: [],
      messageType,
      enumType,
      sourceCodeInfo: { location: locations },
    });

    expect(retrimmed).toBe(proto);
  });
});
