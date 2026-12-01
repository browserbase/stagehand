import fc from "fast-check";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkChangesets, validateChangeset } from "./check-changesets.ts";
import { fcParams } from "./prop-test-helpers.ts";
import {
  assertNoGoChangeset,
  belongsToScope,
  parseReleaseScope,
  scopedChangesets,
  type ReleaseScope,
} from "./release-scope.ts";
import {
  exactSemverPattern,
  MANUALLY_PUBLISHED_PACKAGES,
  withPublishScope,
} from "./scoped-release.ts";
import { hideCliChangesets, restoreCliChangesets } from "./sdk-action-changesets.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const allowedSdkPackages = [
  "@browserbasehq/stagehand",
  "@browserbasehq/stagehand-protocol",
  "@browserbasehq/stagehand-python",
  "@browserbasehq/stagehand-extension",
  "@browserbasehq/eve",
] as const;

const goPackage = "@browserbasehq/stagehand-go";
const bumpTypeArb = fc.constantFrom("major", "minor", "patch", "none");
const lineEndingArb = fc.constantFrom("\n", "\r\n");

function formatYamlEntry(name: string, bump: string, quoted: boolean, comment: string): string {
  const formattedName = quoted || name.startsWith("@") ? `"${name}"` : name;
  return `${formattedName}: ${bump}${comment}`;
}

const bodyWithPossibleHrArb = fc.oneof(
  fc.constant("Fix release edge case."),
  fc.constant("Line 1\n---\nLine 2 after horizontal rule."),
  fc.constant('Line 1\r\n---\r\n"@browserbasehq/stagehand-go": patch\r\n---\r\nNot frontmatter'),
  fc.constant(""),
);

describe("release-scope.ts partition invariants", () => {
  it("partitions all package names cleanly: Go in neither, browse in cli only, others in sdk only", () => {
    const pkgNameArb = fc.oneof(
      fc.constantFrom(...allowedSdkPackages, "browse", goPackage, "stagehand-middleware"),
      fc.constantFrom("__proto__", "constructor", "toString", "valueOf", "hasOwnProperty"),
      fc.string({ minLength: 1, maxLength: 40 }),
    );

    fc.assert(
      fc.property(pkgNameArb, (name) => {
        const inCli = belongsToScope(name, "cli");
        const inSdk = belongsToScope(name, "sdk");

        // Mutual exclusion: no package ever belongs to both scopes.
        expect(inCli && inSdk).toBe(false);

        if (name === goPackage) {
          expect(inCli).toBe(false);
          expect(inSdk).toBe(false);
        } else if (name === "browse") {
          expect(inCli).toBe(true);
          expect(inSdk).toBe(false);
        } else {
          expect(inCli).toBe(false);
          expect(inSdk).toBe(true);
        }
      }),
      fcParams(5301),
    );
  });

  it("parseReleaseScope accepts only literal cli or sdk and rejects all other inputs", () => {
    expect(parseReleaseScope("cli")).toBe("cli");
    expect(parseReleaseScope("sdk")).toBe("sdk");

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.constantFrom("CLI", "SDK", "cli ", " sdk", "all", "", "__proto__", "toString"),
          fc.string().filter((s) => s !== "cli" && s !== "sdk"),
        ),
        (value) => {
          expect(() => parseReleaseScope(value)).toThrow("Expected release scope: cli or sdk");
        },
      ),
      fcParams(5302),
    );
  });

  it("assertNoGoChangeset rejects any release list containing @browserbasehq/stagehand-go", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...allowedSdkPackages, "browse"), { maxLength: 5 }),
        fc.nat({ max: 5 }),
        (others, insertIdx) => {
          const list = others.map((name) => ({ name }));
          expect(() => assertNoGoChangeset(list, "ok.md")).not.toThrow();

          const withGo: Array<{ name: string }> = [...list];
          withGo.splice(insertIdx % (withGo.length + 1), 0, { name: goPackage });
          expect(() => assertNoGoChangeset(withGo, "bad.md")).toThrow(
            "prepare Go patches on v4-go",
          );
        },
      ),
      fcParams(5303),
    );
  });
});

describe("check-changesets.ts validation properties", () => {
  it("accepts any valid pure-SDK subset or pure-CLI changeset across CRLF, comments, quoting, and body horizontal rules", () => {
    const validSelectionArb = fc.oneof(
      fc
        .uniqueArray(fc.constantFrom(...allowedSdkPackages), { minLength: 1, maxLength: 5 })
        .chain((pkgs) =>
          fc.tuple(...pkgs.map((pkg) => bumpTypeArb.map((bump) => [pkg, bump] as const))),
        ),
      bumpTypeArb.map((bump) => [["browse", bump] as const]),
      fc.constant([] as ReadonlyArray<readonly [string, string]>),
    );

    fc.assert(
      fc.property(
        validSelectionArb,
        lineEndingArb,
        fc.boolean(),
        fc.constantFrom("", " # release note", "   # comment"),
        fc.constantFrom("empty", "flow", "flow-space", "flow-tab", "flow-multiline"),
        bodyWithPossibleHrArb,
        (entries, eol, quoted, comment, emptyVariant, body) => {
          const fmLines = entries.map(([name, bump]) =>
            formatYamlEntry(name, bump, quoted, comment),
          );
          let contents: string;
          if (fmLines.length > 0) {
            contents = `---${eol}${fmLines.join(eol)}${eol}---${eol}${body}${eol}`;
          } else {
            switch (emptyVariant) {
              case "empty":
                contents = `---${eol}---${eol}${body}${eol}`;
                break;
              case "flow":
                contents = `---${eol}{}${comment}${eol}---${eol}${body}${eol}`;
                break;
              case "flow-space":
                contents = `---${eol}{ }${comment}${eol}---${eol}${body}${eol}`;
                break;
              case "flow-tab":
                contents = `---${eol}{\t}${comment}${eol}---${eol}${body}${eol}`;
                break;
              case "flow-multiline":
                contents = `---${eol}{${comment}${eol}  }${eol}---${eol}${body}${eol}`;
                break;
              default: {
                const exhaustive: never = emptyVariant;
                throw new Error(`Unhandled emptyVariant: ${String(exhaustive)}`);
              }
            }
          }
          expect(() => validateChangeset(contents, "valid.md")).not.toThrow();
        },
      ),
      fcParams(5304),
    );
  });

  it("always rejects mixed CLI + SDK changesets regardless of subset, order, or CRLF", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...allowedSdkPackages), { minLength: 1, maxLength: 5 }),
        bumpTypeArb,
        bumpTypeArb,
        lineEndingArb,
        fc.boolean(),
        (sdkPkgs, cliBump, sdkBump, eol, cliFirst) => {
          const sdkLines = sdkPkgs.map((pkg) => `"${pkg}": ${sdkBump}`);
          const cliLine = `"browse": ${cliBump}`;
          const lines = cliFirst ? [cliLine, ...sdkLines] : [...sdkLines, cliLine];
          const contents = `---${eol}${lines.join(eol)}${eol}---${eol}Mixed change${eol}`;
          expect(() => validateChangeset(contents, "mixed.md")).toThrow(
            "must separate Browse and SDK releases",
          );
        },
      ),
      fcParams(5305),
    );
  });

  it("always rejects disallowed packages including JS prototype keys", () => {
    const disallowedPkgArb = fc.oneof(
      fc.constantFrom(
        "__proto__",
        "constructor",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "@browserbasehq/stagehand-docs",
        "stagehand-middleware",
        "browse-cli",
        "@browserbasehq/stagehand-evals",
      ),
      fc
        .stringMatching(/^[a-z][a-z0-9-]{2,20}$/)
        .filter((name) => name !== "browse" && !allowedSdkPackages.includes(name as never)),
    );

    fc.assert(
      fc.property(disallowedPkgArb, bumpTypeArb, lineEndingArb, (pkg, bump, eol) => {
        const contents = `---${eol}"${pkg}": ${bump}${eol}---${eol}Disallowed${eol}`;
        expect(() => validateChangeset(contents, "bad.md")).toThrow(
          "selects non-versioned packages",
        );
      }),
      fcParams(5306),
    );
  });

  it("rejects invalid bump types, duplicate keys, scalar/date frontmatter, and unanchored prose before ---", () => {
    const invalidChangesetArb = fc.oneof(
      // Invalid bump type
      fc
        .constantFrom("MAJOR", "Minor", "banana", "1", "true", "null", "alpha")
        .map((badBump) => `---\n"browse": ${badBump}\n---\nNote\n`),
      // Duplicate YAML key
      fc
        .tuple(bumpTypeArb, bumpTypeArb)
        .map(([b1, b2]) => `---\n"browse": ${b1}\n"browse": ${b2}\n---\nNote\n`),
      // Scalar / Date / Array YAML values that @changesets/parse previously turned into empty releases
      fc
        .constantFrom("false", "0", "2026-01-01", '""', "- browse", "just a string")
        .map((fm) => `---\n${fm}\n---\nNote\n`),
      // Prose before frontmatter delimiter
      fc
        .constantFrom("Hello", "# Title", "Some preamble")
        .map((prefix) => `${prefix}\n---\n"browse": minor\n---\nNote\n`),
    );

    fc.assert(
      fc.property(invalidChangesetArb, (contents) => {
        expect(() => validateChangeset(contents, "invalid.md")).toThrow(
          "does not contain valid changeset frontmatter",
        );
      }),
      fcParams(5307),
    );
  });
});

describe("scopedChangesets, hide/restore, and withPublishScope isolation properties", () => {
  it("partitions pending changesets disjointly across cli and sdk and roundtrips hide/restore byte-for-byte", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat({ max: 3 }),
        fc.nat({ max: 3 }),
        fc.boolean(),
        async (cliCount, sdkCount, includeEmpty) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-scope-"));
          tempDirs.push(root);
          const csDir = path.join(root, ".changeset");
          await mkdir(csDir, { recursive: true });
          await writeFile(path.join(csDir, "README.md"), "# Changesets\n");

          const expectedFiles = new Map<string, string>();
          for (let i = 0; i < cliCount; i++) {
            const name = `cli-${i}.md`;
            const body = `---\n"browse": patch\n---\nCLI note ${i}\n`;
            await writeFile(path.join(csDir, name), body);
            expectedFiles.set(name, body);
          }
          for (let i = 0; i < sdkCount; i++) {
            const name = `sdk-${i}.md`;
            const body = `---\n"@browserbasehq/stagehand": minor\n---\nSDK note ${i}\n`;
            await writeFile(path.join(csDir, name), body);
            expectedFiles.set(name, body);
          }
          if (includeEmpty) {
            const name = "empty-note.md";
            const body = "---\n---\nEmpty release note\n";
            await writeFile(path.join(csDir, name), body);
            expectedFiles.set(name, body);
          }

          // checkChangesets must accept the directory.
          await expect(checkChangesets(csDir)).resolves.toBeUndefined();

          const cliSet = await scopedChangesets(root, "cli");
          const sdkSet = await scopedChangesets(root, "sdk");
          const cliIds = new Set(cliSet.map((c) => c.id));
          const sdkIds = new Set(sdkSet.map((c) => c.id));

          expect(cliIds.size).toBe(cliCount);
          expect(sdkIds.size).toBe(sdkCount + (includeEmpty ? 1 : 0));
          // Strict disjointness
          for (const id of cliIds) {
            expect(sdkIds.has(id)).toBe(false);
          }

          // hideCliChangesets / restoreCliChangesets roundtrip
          const backupDir = await hideCliChangesets(root);
          if (sdkIds.size > 0 || cliIds.size === 0) {
            expect(backupDir).toBeUndefined();
          } else {
            expect(backupDir).toBeDefined();
            expect(await scopedChangesets(root, "cli")).toEqual([]);
            expect((await readdir(csDir)).sort()).toEqual(["README.md"]);
            await restoreCliChangesets(root, backupDir!);
          }

          // Every changeset file must be identical byte-for-byte after hide+restore.
          for (const [name, content] of expectedFiles) {
            expect(await readFile(path.join(csDir, name), "utf8")).toBe(content);
          }
        },
      ),
      fcParams(5308, 25),
    );
  });

  it("withPublishScope exposes only the chosen scope and restores every manifest byte-for-byte on both success and error", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<ReleaseScope>("cli", "sdk"),
        fc.boolean(),
        async (scope, shouldThrow) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-publish-scope-"));
          tempDirs.push(root);
          await writeFile(
            path.join(root, "package.json"),
            JSON.stringify({ name: "root", private: true }),
          );
          await writeFile(path.join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');

          const pkgDefs = [
            { dir: "cli", manifest: { name: "browse", version: "0.9.6" } },
            { dir: "sdk", manifest: { name: "@browserbasehq/stagehand", version: "4.1.0" } },
            {
              dir: "py",
              manifest: {
                name: "@browserbasehq/stagehand-python",
                version: "4.1.0",
                private: true,
              },
            },
            { dir: "mw", manifest: { name: "stagehand-middleware", version: "0.1.0" } },
          ];
          const originals = new Map<string, string>();
          for (const { dir, manifest } of pkgDefs) {
            const pkgDir = path.join(root, "packages", dir);
            await mkdir(pkgDir, { recursive: true });
            const raw = `${JSON.stringify(manifest, null, 2)}\n`;
            const manifestFile = path.join(pkgDir, "package.json");
            await writeFile(manifestFile, raw);
            originals.set(manifestFile, raw);
          }

          const run = withPublishScope(root, scope, async () => {
            for (const { dir, manifest } of pkgDefs) {
              const current = JSON.parse(
                await readFile(path.join(root, "packages", dir, "package.json"), "utf8"),
              ) as { private?: boolean };
              const shouldBeExposed =
                !manifest.private &&
                belongsToScope(manifest.name, scope) &&
                !MANUALLY_PUBLISHED_PACKAGES.has(manifest.name);
              expect(Boolean(current.private)).toBe(!shouldBeExposed);
            }
            if (shouldThrow) {
              throw new Error("simulated publish failure");
            }
          });

          if (shouldThrow) {
            await expect(run).rejects.toThrow("simulated publish failure");
          } else {
            await expect(run).resolves.toBeUndefined();
          }

          for (const [file, original] of originals) {
            expect(await readFile(file, "utf8")).toBe(original);
          }
        },
      ),
      fcParams(5309, 20),
    );
  });

  it("exactSemverPattern accepts valid SemVer 2.0.0 exact versions and rejects ranges, leading zeros, and malformed dots", () => {
    const validSemverArb = fc
      .tuple(
        fc.nat({ max: 999 }),
        fc.nat({ max: 999 }),
        fc.nat({ max: 999 }),
        fc.oneof(
          fc.constant(""),
          fc.constantFrom("-alpha.0", "-alpha.10", "-beta.1", "-rc.2", "-alpha-abc123", "-0.1.2"),
        ),
        fc.oneof(fc.constant(""), fc.constantFrom("+build.1", "+001", "+sha.5114f85")),
      )
      .map(([maj, min, pat, pre, build]) => `${maj}.${min}.${pat}${pre}${build}`);

    fc.assert(
      fc.property(validSemverArb, (version) => {
        expect(exactSemverPattern.test(version)).toBe(true);
      }),
      fcParams(5310),
    );

    const invalidSemverArb = fc.constantFrom(
      "",
      "^1.2.3",
      "~1.2.3",
      ">=1.2.3",
      "1.2.x",
      "*",
      "workspace:*",
      "link:../sdk",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "1.2.3-01",
      "1.2.3-alpha..1",
      "1.2.3-..",
      "1.2.3-",
      "1.2.3+",
      "1.2.3+build..1",
      "1.2",
      "1.2.3.4",
      "v1.2.3",
      "1.2.3 ",
      " 1.2.3",
      "1.2.3\n",
    );

    fc.assert(
      fc.property(invalidSemverArb, (bad) => {
        expect(exactSemverPattern.test(bad)).toBe(false);
      }),
      fcParams(5311),
    );
  });

  it("checkChangesets ignores dotfiles and case-insensitive README.md just like @changesets/read", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("README.md", "readme.md", "Readme.MD", ".draft.md", ".hidden.md"),
        fc.constantFrom(
          "not a changeset at all",
          '---\n"@browserbasehq/stagehand-go": patch\n---\n',
        ),
        async (ignoredFilename, invalidBody) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-cs-ignore-"));
          tempDirs.push(root);
          const csDir = path.join(root, ".changeset");
          await mkdir(csDir, { recursive: true });
          await writeFile(path.join(csDir, ignoredFilename), invalidBody);
          await writeFile(
            path.join(csDir, "valid.md"),
            '---\n"@browserbasehq/stagehand": patch\n---\nValid note\n',
          );
          await expect(checkChangesets(csDir)).resolves.toBeUndefined();
          expect(await scopedChangesets(root, "sdk")).toHaveLength(1);
        },
      ),
      fcParams(5312, 15),
    );
  });
});
