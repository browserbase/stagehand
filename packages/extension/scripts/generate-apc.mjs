import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";
import { equals, fromBinary } from "@bufbuild/protobuf";
import {
  DescriptorProtoSchema,
  EnumDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { trimApcSchema } from "./trim-apc-schema.mjs";

// Chromium source for the APC dependency subset (copyright & adjacent LICENSE retained):
// https://chromium.googlesource.com/chromium/src/+/de0f42384e7b53ba61eefe0ecda7f17f406bde13/components/optimization_guide/proto/features/common_quality_data.proto
// Requires protoc 35.0; protoc-gen-es is pinned in the workspace catalog.
// Run: pnpm --filter @browserbasehq/stagehand-extension generate:apc [--check] [--upstream=<path>]
// --upstream rebuilds the subset from a downloaded copy of the pinned source; otherwise generation is offline.
const args = argv.slice(2);
if (
  args.some((arg) => arg !== "--check" && !arg.startsWith("--upstream=")) ||
  args.filter((arg) => arg.startsWith("--upstream=")).length > 1
) {
  throw new Error("Usage: generate-apc.mjs [--check] [--upstream=<path>]");
}
const check = args.includes("--check");
const upstream = args.find((arg) => arg.startsWith("--upstream="))?.slice("--upstream=".length);
const packageDir = fileURLToPath(new URL("../", import.meta.url));
const schemaDir = path.join(packageDir, "understudy/annotatedPageContent");
const schema = path.join(schemaDir, "common_quality_data.proto");
const compiler = execFileSync("protoc", ["--version"], { encoding: "utf8" }).trim();
if (compiler !== "libprotoc 35.0") {
  throw new Error(`APC generation requires protoc 35.0; found ${compiler}`);
}

const output = mkdtempSync(path.join(tmpdir(), "stagehand-apc-"));
try {
  let subset = readFileSync(schema, "utf8");
  let original;
  if (upstream !== undefined) {
    const source = readFileSync(upstream, "utf8");
    if (
      createHash("sha256").update(source).digest("hex") !==
      "b3050692e363e4538b8d40c4d81c84d172cfd407d3b719d6c6787d6f2c7dec1c"
    ) {
      throw new Error("APC upstream schema differs from the pinned Chromium source");
    }
    const fullSchema = path.join(output, "common_quality_data.proto");
    writeFileSync(fullSchema, source);
    const descriptor = path.join(output, "upstream.bin");
    execFileSync("protoc", [
      "-I",
      output,
      "--include_source_info",
      "--retain_options",
      "--descriptor_set_out=" + descriptor,
      fullSchema,
    ]);
    original = fromBinary(FileDescriptorSetSchema, readFileSync(descriptor)).file[0];
    subset = trimApcSchema(source, original);
  }
  const trimmedSchema = path.join(output, "common_quality_data.proto");
  writeFileSync(trimmedSchema, subset);
  if (original) {
    const descriptor = path.join(output, "subset.bin");
    execFileSync("protoc", [
      "-I",
      output,
      "--retain_options",
      "--descriptor_set_out=" + descriptor,
      trimmedSchema,
    ]);
    const trimmed = fromBinary(FileDescriptorSetSchema, readFileSync(descriptor)).file[0];
    for (const [key, descriptorSchema] of [
      ["messageType", DescriptorProtoSchema],
      ["enumType", EnumDescriptorProtoSchema],
    ]) {
      for (const entry of trimmed[key]) {
        const before = original[key].find((candidate) => candidate.name === entry.name);
        if (!before || !equals(descriptorSchema, before, entry)) {
          throw new Error(`APC trimming changed the definition of ${entry.name}`);
        }
      }
    }
  }
  execFileSync(
    "protoc",
    [
      "--plugin=protoc-gen-es=" + path.join(packageDir, "node_modules/.bin/protoc-gen-es"),
      "--es_out=" + output,
      "--es_opt=target=ts,json_types=true",
      "-I",
      output,
      trimmedSchema,
    ],
    { stdio: "inherit" },
  );
  const generated = path.join(output, "common_quality_data_pb.ts");
  execFileSync("pnpm", ["exec", "oxfmt", "--write", generated], {
    cwd: packageDir,
    stdio: "inherit",
  });
  // Encode with protoc, independently of the decoder's JavaScript runtime.
  const fixture = execFileSync(
    "protoc",
    ["--encode=optimization_guide.proto.AnnotatedPageContent", "-I", output, trimmedSchema],
    { input: readFileSync(path.join(schemaDir, "fixtures/content.textproto")) },
  );
  const files = [
    ["common_quality_data.proto", subset],
    ["common_quality_data_pb.ts", readFileSync(generated, "utf8")],
    ["fixtures/content.base64", fixture.toString("base64") + "\n"],
  ];
  for (const [name, contents] of files) {
    const destination = path.join(schemaDir, name);
    if (check) {
      if (readFileSync(destination, "utf8") !== contents) {
        throw new Error(`Generated APC file is stale: ${name}; run generate:apc`);
      }
    } else {
      writeFileSync(destination, contents);
    }
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
