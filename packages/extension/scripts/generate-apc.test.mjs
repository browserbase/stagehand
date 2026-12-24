import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { env, execPath } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
assert.ok(env.APC_UPSTREAM, "Set APC_UPSTREAM to the pinned Chromium source; requires protoc 35.0");
const upstream = readFileSync(env.APC_UPSTREAM, "utf8");

test("APC generation verifies artifacts without rewriting them", async (t) => {
  const copy = mkdtempSync(path.join(tmpdir(), "stagehand-apc-check-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(path.join(packageDir, "scripts"), path.join(copy, "scripts"), { recursive: true });
  cpSync(path.join(packageDir, "package.json"), path.join(copy, "package.json"));
  cpSync(
    path.join(packageDir, "understudy/annotatedPageContent"),
    path.join(copy, "understudy/annotatedPageContent"),
    { recursive: true },
  );
  symlinkSync(path.join(packageDir, "node_modules"), path.join(copy, "node_modules"), "dir");
  const source = path.join(copy, "upstream.proto");
  writeFileSync(source, upstream);

  function check() {
    const result = spawnSync(
      execPath,
      [path.join(copy, "scripts/generate-apc.mjs"), "--check", `--upstream=${source}`],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...env, pnpm_config_verify_deps_before_run: "false" },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, output: result.stdout + result.stderr };
  }

  const clean = check();
  assert.equal(clean.status, 0, clean.output);

  for (const { name, mutate } of [
    { name: "common_quality_data.proto", mutate: (text) => text + "\n// drift\n" },
    {
      name: "common_quality_data_pb.ts",
      mutate: (text) =>
        text.replace(
          /(fileDesc\(\s*")([A-Za-z0-9+/])/,
          (_, prefix, first) => prefix + (first === "A" ? "B" : "A"),
        ),
    },
    { name: "fixtures/content.base64", mutate: (text) => "!" + text.slice(1) },
  ]) {
    await t.test(`rejects drift in ${name}`, () => {
      const file = path.join(copy, "understudy/annotatedPageContent", name);
      const original = readFileSync(file, "utf8");
      const edited = mutate(original);
      assert.notEqual(edited, original);
      writeFileSync(file, edited);
      try {
        const result = check();
        assert.equal(result.status, 1, result.output);
        assert.ok(result.output.includes(`Generated APC file is stale: ${name};`), result.output);
        assert.equal(readFileSync(file, "utf8"), edited);
      } finally {
        writeFileSync(file, original);
      }
    });
  }

  await t.test("rejects an altered upstream source", () => {
    writeFileSync(source, upstream + "\n// drift\n");
    const result = check();
    assert.equal(result.status, 1, result.output);
    assert.ok(
      result.output.includes("APC upstream schema differs from the pinned Chromium source"),
      result.output,
    );
  });
});
