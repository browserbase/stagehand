import fc from "fast-check";
import { zipSync } from "fflate";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fingerprintFiles } from "../../packages/extension/buildFingerprint.ts";
import { checkExtensionBuild, readBuildFingerprint } from "./check-extension-build.ts";
import { prepareCliAlpha } from "./cli-alpha.ts";
import { fcParams, formatSemverCore, type SemverCore } from "./prop-test-helpers.ts";
import { pushCliReleaseTag } from "./push-cli-release-tag.ts";
import { assertCliAlphaVersion } from "./scoped-release.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) {
    await dispose();
  }
});

const encoder = new TextEncoder();

const semverCoreArb: fc.Arbitrary<SemverCore> = fc.record({
  major: fc.nat({ max: 99 }),
  minor: fc.nat({ max: 99 }),
  patch: fc.nat({ max: 99 }),
});

const safeRelPathArb = fc
  .array(fc.stringMatching(/^[A-Za-z0-9_-]{1,10}$/), { minLength: 1, maxLength: 3 })
  .map((segments) => `${segments.join("/")}.js`);

const fileMapArb = fc
  .uniqueArray(safeRelPathArb, { minLength: 1, maxLength: 8 })
  .chain((paths) =>
    fc
      .tuple(
        ...paths.map((p) =>
          fc.uint8Array({ minLength: 0, maxLength: 64 }).map((b) => [p, b] as const),
        ),
      )
      .map((entries) => new Map<string, Uint8Array>(entries)),
  );

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function createMockRegistry(getStatus: (url: string) => number): Promise<{
  registry: string;
  requests: string[];
}> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    requests.push(url);
    res.writeHead(getStatus(url)).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing HTTP server address");
  }
  return { registry: `http://127.0.0.1:${address.port}`, requests };
}

async function writeTree(root: string, files: ReadonlyMap<string, Uint8Array>): Promise<void> {
  for (const [relativePath, contents] of files) {
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), contents);
  }
}

describe("cli-alpha.ts & push-cli-release-tag.ts properties", () => {
  it("prepares valid commit-addressed alphas that satisfy assertCliAlphaVersion across normal, root-commit, and multi-commit null-SHA pushes", async () => {
    const { registry } = await createMockRegistry(() => 404);
    await fc.assert(
      fc.asyncProperty(
        semverCoreArb,
        fc.constantFrom("normal", "null-root", "null-multi-trailing-docs"),
        async (core, mode) => {
          const version = formatSemverCore(core);
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-cli-alpha-"));
          try {
            await mkdir(path.join(root, "packages/cli"), { recursive: true });
            await writeFile(
              path.join(root, "packages/cli/package.json"),
              `${JSON.stringify({ name: "browse", version }, null, 2)}\n`,
            );
            await writeFile(path.join(root, "packages/cli/index.ts"), "export const v = 1;\n");

            const git = (...args: string[]) =>
              execFileSync("git", args, {
                cwd: root,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              }).trim();
            git("init", "-b", "main");
            git("config", "user.name", "FV");
            git("config", "user.email", "fv@example.com");
            git("add", ".");
            git("commit", "-m", "initial");

            if (mode === "normal" || mode === "null-multi-trailing-docs") {
              await writeFile(path.join(root, "packages/cli/index.ts"), "export const v = 2;\n");
              git("add", ".");
              git("commit", "-m", "cli change");
            }
            if (mode === "null-multi-trailing-docs") {
              await writeFile(path.join(root, "README.md"), "trailing docs commit\n");
              git("add", ".");
              git("commit", "-m", "docs change");
            }
            const head = git("rev-parse", "HEAD");

            const baseRef = mode === "normal" ? "HEAD^" : "0".repeat(40);
            const prepared = await prepareCliAlpha(root, baseRef, `${registry}/`);

            expect(prepared).toBe(`${version}-alpha-${head}`);
            await expect(assertCliAlphaVersion(root)).resolves.toBeUndefined();
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        },
      ),
      fcParams(5501, 12),
    );
  }, 60_000);

  it("rejects leading-zero or prerelease Browse versions and option-like baseRef in prepareCliAlpha", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("01.0.0", "1.02.0", "1.2.03", "1.2.3-alpha.1", "1.2.3-rc.0"),
        async (badVersion) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-cli-alpha-bad-"));
          try {
            await mkdir(path.join(root, "packages/cli"), { recursive: true });
            await writeFile(
              path.join(root, "packages/cli/package.json"),
              `${JSON.stringify({ name: "browse", version: badVersion }, null, 2)}\n`,
            );
            await writeFile(path.join(root, "packages/cli/index.ts"), "export const v = 1;\n");

            const git = (...args: string[]) =>
              execFileSync("git", args, {
                cwd: root,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              }).trim();
            git("init", "-b", "main");
            git("config", "user.name", "FV");
            git("config", "user.email", "fv@example.com");
            git("add", ".");
            git("commit", "-m", "initial");

            await writeFile(path.join(root, "packages/cli/index.ts"), "export const v = 2;\n");
            git("add", ".");
            git("commit", "-m", "cli change");

            await expect(prepareCliAlpha(root, "--cached")).rejects.toThrow("Invalid git base ref");
            await expect(prepareCliAlpha(root, "HEAD^")).rejects.toThrow(
              "Expected a stable Browse version before preparing an alpha",
            );
            expect(git("status", "--porcelain")).toBe("");
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        },
      ),
      fcParams(5502, 5),
    );
  }, 60_000);

  it("pushCliReleaseTag rejects malformed/glob-injection versions before invoking git and validates ref format for all valid versions", async () => {
    // Pure git check-ref-format property for valid SemVer tags.
    fc.assert(
      fc.property(
        semverCoreArb,
        fc.constantFrom("", "-alpha.1", "-rc.0", "-beta-1"),
        (core, pre) => {
          const tag = `browse@${formatSemverCore(core)}${pre}`;
          const result = spawnSync("git", ["check-ref-format", `refs/tags/${tag}`], {
            encoding: "utf8",
          });
          expect(result.status).toBe(0);
        },
      ),
      fcParams(5503, 40),
    );

    // Malformed / glob-injection versions must be rejected even if a remote tag exists!
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "fv-cli-tag-"));
    cleanup.push(() => rm(rootDir, { recursive: true, force: true }));
    const repo = path.join(rootDir, "checkout");
    await mkdir(path.join(repo, "packages/cli"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "FV");
    git("config", "user.email", "fv@example.com");
    git("init", "--bare", path.join(rootDir, "remote.git"));
    git("remote", "add", "origin", path.join(rootDir, "remote.git"));
    await writeFile(
      path.join(repo, "packages/cli/package.json"),
      JSON.stringify({ name: "browse", version: "0.10.0" }),
    );
    git("add", ".");
    git("commit", "-m", "release");
    git("tag", "browse@0.10.0");
    git("push", "origin", "refs/tags/browse@0.10.0");

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("*", "0.*", "0.10.?", "[0-9].10.0", "01.2.3", "", "1.2.3..4", "1.2.3 bad"),
        async (badVersion) => {
          await writeFile(
            path.join(repo, "packages/cli/package.json"),
            JSON.stringify({ name: "browse", version: badVersion }),
          );
          await expect(pushCliReleaseTag(repo)).rejects.toThrow(
            "Invalid Browse version for release tag",
          );
        },
      ),
      fcParams(5504, 8),
    );
  }, 60_000);

  it("assertCliAlphaVersion rejects leading zeros, uppercase SHAs, wrong SHA lengths, and wrong commits", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "fv-cli-assert-alpha-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, "packages/cli"), { recursive: true });
    const manifestFile = path.join(root, "packages/cli/package.json");
    await writeFile(manifestFile, JSON.stringify({ name: "browse", version: "1.0.0" }));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "FV");
    git("config", "user.email", "fv@example.com");
    git("add", ".");
    git("commit", "-m", "init");
    const head = git("rev-parse", "HEAD");

    const invalidAlphaArb = fc.constantFrom(
      `01.0.0-alpha-${head}`,
      `1.02.0-alpha-${head}`,
      `1.0.03-alpha-${head}`,
      `1.0.0-alpha-${head.toUpperCase()}`,
      `1.0.0-alpha-${head.slice(0, 39)}`,
      `1.0.0-alpha-${head}a`,
      `1.0.0-beta-${head}`,
      "1.0.0",
    );

    await fc.assert(
      fc.asyncProperty(invalidAlphaArb, async (badVersion) => {
        await writeFile(manifestFile, JSON.stringify({ name: "browse", version: badVersion }));
        await expect(assertCliAlphaVersion(root)).rejects.toThrow("Prepare a Browse alpha");
      }),
      fcParams(5509, 8),
    );
  });
});

describe("check-extension-build.ts & buildFingerprint.ts properties", () => {
  it("fingerprintFiles is deterministic, permutation-invariant, and always produces 64-char lowercase hex", () => {
    fc.assert(
      fc.property(fileMapArb, (files) => {
        const entries = [...files.entries()];
        const reversed = new Map([...entries].reverse());
        const fp1 = fingerprintFiles(files);
        const fp2 = fingerprintFiles(reversed);
        expect(fp1).toMatch(/^[0-9a-f]{64}$/);
        expect(fp1).toBe(fp2);
      }),
      fcParams(5505),
    );
  });

  it("fingerprintFiles changes on any single-byte tamper, file addition, deletion, or rename", () => {
    fc.assert(
      fc.property(fileMapArb, fc.nat(), (files, seedIdx) => {
        const keys = [...files.keys()];
        const targetKey = keys[seedIdx % keys.length]!;
        const original = fingerprintFiles(files);

        // 1. Byte tamper (append or flip byte)
        const tampered = new Map(files);
        const prevBytes = files.get(targetKey)!;
        const nextBytes = new Uint8Array(prevBytes.length + 1);
        nextBytes.set(prevBytes);
        nextBytes[prevBytes.length] = 0x5a;
        tampered.set(targetKey, nextBytes);
        expect(fingerprintFiles(tampered)).not.toBe(original);

        // 2. Rename
        const renamed = new Map(files);
        renamed.delete(targetKey);
        renamed.set(`${targetKey}.renamed`, prevBytes);
        expect(fingerprintFiles(renamed)).not.toBe(original);

        // 3. Addition
        const added = new Map(files);
        added.set("__extra_file__.js", encoder.encode("extra"));
        expect(fingerprintFiles(added)).not.toBe(original);

        // 4. Deletion
        const deleted = new Map(files);
        deleted.delete(targetKey);
        expect(fingerprintFiles(deleted)).not.toBe(original);
      }),
      fcParams(5506),
    );
  });

  it("checkExtensionBuild rejects non-SHA-256 buildInfo.fingerprint (including 'no files' bypass on empty wheels) and readBuildFingerprint rejects empty dist", async () => {
    const badDigestArb = fc.constantFrom(
      "no files",
      "",
      "a".repeat(63),
      "a".repeat(65),
      sha256Hex("x").toUpperCase(),
      "g".repeat(64),
    );

    await fc.assert(
      fc.asyncProperty(badDigestArb, async (badFingerprint) => {
        const root = await mkdtemp(path.join(os.tmpdir(), "fv-ext-bad-fp-"));
        cleanup.push(() => rm(root, { recursive: true, force: true }));
        const buildInfoBytes = encoder.encode(
          JSON.stringify({
            extensionVersion: "1.0.0",
            protocolVersion: "1.0.0",
            fingerprint: badFingerprint,
          }),
        );
        await writeTree(
          root,
          new Map([
            ["packages/extension/package.json", encoder.encode('{"version":"1.0.0"}')],
            ["packages/protocol/package.json", encoder.encode('{"version":"1.0.0"}')],
            ["packages/extension/artifacts/extension-build.json", buildInfoBytes],
          ]),
        );
        const wheel = path.join(root, "stagehand-1.0.0-py3-none-any.whl");
        await writeFile(
          wheel,
          zipSync({
            "stagehand/__init__.py": encoder.encode(""),
            "stagehand/_extension_build.json": buildInfoBytes,
            "stagehand/_extension/": new Uint8Array(),
          }),
        );

        await expect(checkExtensionBuild(root, { wheel })).rejects.toThrow(
          "fingerprint is not a SHA-256 hex digest",
        );
      }),
      fcParams(5507, 10),
    );

    // Empty dist directory must also be rejected by readBuildFingerprint even if buildInfo holds sha256("").
    const emptyRoot = await mkdtemp(path.join(os.tmpdir(), "fv-ext-empty-dist-"));
    cleanup.push(() => rm(emptyRoot, { recursive: true, force: true }));
    await mkdir(path.join(emptyRoot, "packages/extension/dist"), { recursive: true });
    await mkdir(path.join(emptyRoot, "packages/extension/artifacts"), { recursive: true });
    await writeFile(
      path.join(emptyRoot, "packages/extension/artifacts/extension-build.json"),
      JSON.stringify({
        extensionVersion: "1.0.0",
        protocolVersion: "1.0.0",
        fingerprint: sha256Hex(""),
      }),
    );
    await expect(readBuildFingerprint(emptyRoot)).rejects.toThrow("dist has no files");
  });

  it("checkExtensionBuild accepts matching arbitrary file trees across TypeScript dist and Python wheel and rejects any single tamper", async () => {
    await fc.assert(
      fc.asyncProperty(
        fileMapArb,
        semverCoreArb,
        semverCoreArb,
        async (files, extCore, protoCore) => {
          const extVer = formatSemverCore(extCore);
          const protoVer = formatSemverCore(protoCore);
          const fp = fingerprintFiles(files);
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-ext-ok-"));
          cleanup.push(() => rm(root, { recursive: true, force: true }));

          const buildInfoBytes = encoder.encode(
            JSON.stringify({
              extensionVersion: extVer,
              protocolVersion: protoVer,
              fingerprint: fp,
            }),
          );
          await writeTree(
            root,
            new Map([
              [
                "packages/extension/package.json",
                encoder.encode(JSON.stringify({ version: extVer })),
              ],
              [
                "packages/protocol/package.json",
                encoder.encode(JSON.stringify({ version: protoVer })),
              ],
              ["packages/extension/artifacts/extension-build.json", buildInfoBytes],
            ]),
          );
          await writeTree(path.join(root, "packages/extension/dist"), files);

          const tsDist = path.join(root, "packages/sdk-ts/dist");
          await writeTree(path.join(tsDist, "extension"), files);
          await writeTree(
            tsDist,
            new Map([
              ["assets/stagehand-extension.zip", zipSync(Object.fromEntries(files))],
              ["assets/extension-build.json", buildInfoBytes],
            ]),
          );

          const wheel = path.join(root, "stagehand.whl");
          await writeFile(
            wheel,
            zipSync({
              "stagehand/__init__.py": encoder.encode(""),
              "stagehand/_extension_build.json": buildInfoBytes,
              ...Object.fromEntries(
                [...files].map(([name, bytes]) => [`stagehand/_extension/${name}`, bytes]),
              ),
            }),
          );

          expect(await readBuildFingerprint(root)).toBe(fp);
          const result = await checkExtensionBuild(root, { typescriptDist: tsDist, wheel }, fp);
          expect(result.info.fingerprint).toBe(fp);

          // Tamper with one file in the wheel -> must reject.
          const [firstKey, firstBytes] = [...files.entries()][0]!;
          const tamperedFiles = new Map(files);
          tamperedFiles.set(firstKey, new Uint8Array([...firstBytes, 0xff]));
          await writeFile(
            wheel,
            zipSync({
              "stagehand/__init__.py": encoder.encode(""),
              "stagehand/_extension_build.json": buildInfoBytes,
              ...Object.fromEntries(
                [...tamperedFiles].map(([name, bytes]) => [`stagehand/_extension/${name}`, bytes]),
              ),
            }),
          );
          await expect(
            checkExtensionBuild(root, { typescriptDist: tsDist, wheel }, fp),
          ).rejects.toThrow("Packaged extension mismatch");
        },
      ),
      fcParams(5508, 12),
    );
  });
});
