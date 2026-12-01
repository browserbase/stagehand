import fc from "fast-check";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import {
  comparePep440,
  compareSemverCore,
  fcParams,
  formatSemverCore,
  parsePep440,
  type SemverCore,
} from "./prop-test-helpers.ts";
import { pythonAlphaVersion } from "./python-alpha-version.ts";
import { readPythonProjectVersion, updatePythonProjectVersion } from "./python-version.ts";
import { readUvLockEditableStagehandVersion, syncPythonVersion } from "./sync-python-version.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const semverCoreArb: fc.Arbitrary<SemverCore> = fc.record({
  major: fc.nat({ max: 1000 }),
  minor: fc.nat({ max: 1000 }),
  patch: fc.nat({ max: 1000 }),
});

const hexShaArb = fc.stringMatching(/^[0-9a-f]{1,40}$/);
const safeDevNumArb = fc.oneof(
  fc.nat({ max: 100_000 }),
  fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
);

const pep440VersionArb = fc
  .tuple(
    semverCoreArb,
    fc.oneof(
      fc.constant(""),
      fc.nat({ max: 50 }).map((n) => `a${n}`),
      fc.nat({ max: 50 }).map((n) => `b${n}`),
      fc.nat({ max: 50 }).map((n) => `rc${n}`),
      fc.nat({ max: 5000 }).map((n) => `a0.dev${n}`),
      fc.nat({ max: 5000 }).map((n) => `.dev${n}`),
      fc.nat({ max: 50 }).map((n) => `.post${n}`),
    ),
  )
  .map(([core, suffix]) => `${formatSemverCore(core)}${suffix}`);

const lineEndingArb = fc.constantFrom("\n", "\r\n");
const indentArb = fc.constantFrom("", " ", "  ", "\t", " \t");
const commentSuffixArb = fc.constantFrom("", " # version comment", "   # release [project]");
const quoteStyleArb = fc.constantFrom("basic", "literal", "multiline-basic", "multiline-literal");

function formatQuotedTomlVersion(
  version: string,
  style: "basic" | "literal" | "multiline-basic" | "multiline-literal",
  eol: string,
): string {
  switch (style) {
    case "basic":
      return `"${version}"`;
    case "literal":
      return `'${version}'`;
    case "multiline-basic":
      return `"""${eol}${version}"""`;
    case "multiline-literal":
      return `'''${eol}${version}'''`;
    default: {
      const exhaustive: never = style;
      throw new Error(`Unhandled style: ${String(exhaustive)}`);
    }
  }
}

const pyprojectDocArb = fc
  .record({
    bom: fc.boolean(),
    eol: lineEndingArb,
    projectHeader: fc.constantFrom(
      "[project]",
      "  [project]",
      "[ project ]",
      '["project"]',
      "['project']",
      "[project] # metadata",
    ),
    versionIndent: indentArb,
    versionComment: commentSuffixArb,
    quoteStyle: quoteStyleArb,
    version: pep440VersionArb,
    includePrefixDecoy: fc.boolean(),
    includeMultilineVersionDecoy: fc.boolean(),
    includeInlineTableDecoy: fc.boolean(),
    includeArrayOfTablesAfter: fc.boolean(),
    decoyVersion: pep440VersionArb,
    packageName: fc.constantFrom("stagehand", "stagehand-sdk", "my_pkg"),
  })
  .map((cfg) => {
    const lines: string[] = [];
    if (cfg.includePrefixDecoy) {
      lines.push(
        "# [project]",
        "[tool.notes]",
        `decoy = """`,
        "[project]",
        `version = "${cfg.decoyVersion}"`,
        `"""`,
        "",
      );
    }
    lines.push(cfg.projectHeader);
    lines.push(`name = "${cfg.packageName}"`);
    if (cfg.includeMultilineVersionDecoy) {
      lines.push(`description = """`, `version = "${cfg.decoyVersion}"`, "[tool.fake]", `"""`);
    }
    if (cfg.includeInlineTableDecoy) {
      lines.push(
        `authors = [`,
        `  { name = "Browserbase", version = "${cfg.decoyVersion}" },`,
        `]`,
      );
    }
    lines.push(
      `${cfg.versionIndent}version = ${formatQuotedTomlVersion(cfg.version, cfg.quoteStyle, cfg.eol)}${cfg.versionComment}`,
    );
    lines.push(`dependencies = ["httpx>=0.23,<1"]`);
    if (cfg.includeArrayOfTablesAfter) {
      lines.push("", "[[tool.extra]]", `version = "${cfg.decoyVersion}"`);
    } else {
      lines.push("", "[project.urls]", `Homepage = "https://stagehand.dev"`);
    }
    const body = `${lines.join(cfg.eol)}${cfg.eol}`;
    return {
      toml: cfg.bom ? `\uFEFF${body}` : body,
      version: cfg.version,
      quoteStyle: cfg.quoteStyle,
      eol: cfg.eol,
    };
  });

describe("pythonAlphaVersion properties", () => {
  it("maps every valid snapshot version to strict canonical PEP 440 a0.devN", () => {
    fc.assert(
      fc.property(semverCoreArb, hexShaArb, safeDevNumArb, (core, sha, devNum) => {
        const snapshot = `${formatSemverCore(core)}-alpha-${sha}`;
        const out = pythonAlphaVersion(snapshot, devNum);
        expect(out).toMatch(
          /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)a0\.dev(?:0|[1-9]\d*)$/,
        );
        const parsed = parsePep440(out);
        expect(parsed.release).toEqual([core.major, core.minor, core.patch]);
        expect(parsed.pre).toEqual({ tag: "a", num: 0 });
        expect(parsed.dev).toBe(devNum);
      }),
      fcParams(5101),
    );
  });

  it("preserves SemVer base ordering and devNumber monotonicity under PEP 440 ordering", () => {
    fc.assert(
      fc.property(
        semverCoreArb,
        semverCoreArb,
        hexShaArb,
        hexShaArb,
        safeDevNumArb,
        safeDevNumArb,
        (coreA, coreB, shaA, shaB, devA, devB) => {
          const pepA = pythonAlphaVersion(`${formatSemverCore(coreA)}-alpha-${shaA}`, devA);
          const pepB = pythonAlphaVersion(`${formatSemverCore(coreB)}-alpha-${shaB}`, devB);
          const baseCmp = compareSemverCore(coreA, coreB);
          const pepCmp = comparePep440(pepA, pepB);
          if (baseCmp !== 0) {
            expect(pepCmp).toBe(baseCmp);
          } else {
            expect(pepCmp).toBe(Math.sign(devA - devB));
          }
        },
      ),
      fcParams(5102),
    );
  });

  it("sorts every alpha strictly below its target stable release and strictly above smaller stable releases", () => {
    fc.assert(
      fc.property(semverCoreArb, hexShaArb, safeDevNumArb, (core, sha, devNum) => {
        const stable = formatSemverCore(core);
        const alpha = pythonAlphaVersion(`${stable}-alpha-${sha}`, devNum);
        expect(comparePep440(alpha, stable)).toBe(-1);

        if (core.patch > 0) {
          const prevPatch = formatSemverCore({ ...core, patch: core.patch - 1 });
          expect(comparePep440(prevPatch, alpha)).toBe(-1);
        }
      }),
      fcParams(5103),
    );
  });

  it("is invariant to commit SHA and bijective on (base, devNumber)", () => {
    fc.assert(
      fc.property(
        semverCoreArb,
        hexShaArb,
        hexShaArb,
        safeDevNumArb,
        (core, sha1, sha2, devNum) => {
          const base = formatSemverCore(core);
          expect(pythonAlphaVersion(`${base}-alpha-${sha1}`, devNum)).toBe(
            pythonAlphaVersion(`${base}-alpha-${sha2}`, devNum),
          );
        },
      ),
      fcParams(5104),
    );
  });

  it("rejects malformed snapshot strings (leading zeros, uppercase hex, metadata, non-alpha, newlines)", () => {
    const malformedSnapshotArb = fc.oneof(
      semverCoreArb.map((c) => formatSemverCore(c)),
      fc
        .tuple(semverCoreArb, hexShaArb)
        .map(([c, sha]) => `0${c.major}.${c.minor}.${c.patch}-alpha-${sha}`),
      fc
        .tuple(semverCoreArb, hexShaArb)
        .map(([c, sha]) => `${c.major}.0${c.minor}.${c.patch}-alpha-${sha}`),
      fc.tuple(semverCoreArb, hexShaArb).map(([c, sha]) => `${formatSemverCore(c)}-beta-${sha}`),
      fc.tuple(semverCoreArb, hexShaArb).map(([c, sha]) => `${formatSemverCore(c)}-rc-${sha}`),
      fc
        .tuple(semverCoreArb, hexShaArb)
        .map(([c, sha]) => `${formatSemverCore(c)}-alpha-${sha}+build`),
      fc.tuple(semverCoreArb, hexShaArb).map(([c, sha]) => `${formatSemverCore(c)}-alpha-${sha}\n`),
      fc
        .tuple(semverCoreArb, hexShaArb, fc.constantFrom("A", "B", "C", "D", "E", "F"))
        .map(
          ([c, sha, upperHex]) =>
            `${formatSemverCore(c)}-alpha-${sha.slice(0, 39).toUpperCase()}${upperHex}`,
        ),
      fc.tuple(semverCoreArb, hexShaArb).map(([c, sha]) => `${formatSemverCore(c)}-alpha-${sha}g`),
      semverCoreArb.map((c) => `${formatSemverCore(c)}-alpha-`),
      fc
        .tuple(semverCoreArb, fc.nat({ max: 99 }))
        .map(([c, n]) => `${formatSemverCore(c)}-alpha.${n}`),
    );

    fc.assert(
      fc.property(malformedSnapshotArb, safeDevNumArb, (badSnapshot, devNum) => {
        expect(() => pythonAlphaVersion(badSnapshot, devNum)).toThrow(
          "Not a changesets snapshot version",
        );
      }),
      fcParams(5105),
    );
  });

  it("rejects negative, non-integer, non-finite, and unsafe (> MAX_SAFE_INTEGER) dev numbers", () => {
    const invalidDevNumArb = fc.oneof(
      fc.integer({ min: -1_000_000, max: -1 }),
      fc.double({ min: 0.01, max: 1000, noInteger: true, noNaN: true }),
      fc.constantFrom(
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        1e21,
        1e30,
      ),
    );

    fc.assert(
      fc.property(semverCoreArb, hexShaArb, invalidDevNumArb, (core, sha, badDev) => {
        const snapshot = `${formatSemverCore(core)}-alpha-${sha}`;
        expect(() => pythonAlphaVersion(snapshot, badDev)).toThrow(
          "Invalid developmental release number",
        );
      }),
      fcParams(5106),
    );
  });
});

describe("python-version.ts TOML scanner properties (differential against smol-toml)", () => {
  it("agrees with smol-toml on readPythonProjectVersion across comments, decoys, quotes, CRLF, and BOM", () => {
    fc.assert(
      fc.property(pyprojectDocArb, ({ toml, version }) => {
        const parsed = parse(toml.replace(/^\uFEFF/, "")) as { project: { version: string } };
        expect(readPythonProjectVersion(toml)).toBe(version);
        expect(readPythonProjectVersion(toml)).toBe(parsed.project.version);
      }),
      fcParams(5107),
    );
  });

  it("matches smol-toml on multiline basic and literal strings containing embedded CRLF and line-ending backslashes", () => {
    fc.assert(
      fc.property(
        pep440VersionArb,
        fc.constantFrom('"""', "'''"),
        fc.constantFrom("\n", "\r\n"),
        fc.constantFrom("\n", "\r\n"),
        (version, delimiter, leadingEol, innerEol) => {
          const withEmbeddedNewline = `[project]${innerEol}version = ${delimiter}${leadingEol}${version}${innerEol}extra${delimiter}${innerEol}`;
          const parsedEmbedded = parse(withEmbeddedNewline) as { project: { version: string } };
          expect(readPythonProjectVersion(withEmbeddedNewline)).toBe(
            parsedEmbedded.project.version,
          );

          if (delimiter === '"""') {
            const [major, ...rest] = version.split(".");
            const withLineContinuation = `[project]${innerEol}version = """${leadingEol}${major}.\\${innerEol}  ${rest.join(".")}"""${innerEol}`;
            const parsedContinuation = parse(withLineContinuation) as {
              project: { version: string };
            };
            expect(readPythonProjectVersion(withLineContinuation)).toBe(version);
            expect(readPythonProjectVersion(withLineContinuation)).toBe(
              parsedContinuation.project.version,
            );
          }
        },
      ),
      fcParams(5113),
    );
  });

  it("updates ONLY [project].version while preserving all other TOML data, comments, and formatting", () => {
    fc.assert(
      fc.property(pyprojectDocArb, pep440VersionArb, ({ toml, quoteStyle }, nextVersion) => {
        const beforeParsed = parse(toml.replace(/^\uFEFF/, "")) as Record<string, unknown>;
        const updated = updatePythonProjectVersion(toml, nextVersion);
        const afterParsed = parse(updated.replace(/^\uFEFF/, "")) as {
          project: Record<string, unknown>;
          [key: string]: unknown;
        };

        expect(readPythonProjectVersion(updated)).toBe(nextVersion);
        expect(afterParsed.project.version).toBe(nextVersion);

        // Every other field in the entire TOML document must be untouched.
        const expected = structuredClone(beforeParsed) as { project: Record<string, unknown> };
        expected.project.version = nextVersion;
        expect(afterParsed).toEqual(expected);

        // Idempotence
        expect(updatePythonProjectVersion(updated, nextVersion)).toBe(updated);

        // Roundtrip for single-line quote styles
        if (quoteStyle === "basic" || quoteStyle === "literal") {
          const originalVersion = (beforeParsed.project as { version: string }).version;
          expect(updatePythonProjectVersion(updated, originalVersion)).toBe(toml);
        }
      }),
      fcParams(5108),
    );
  });

  it("never bleeds across [section] or [[array.of.tables]] boundaries when [project].version is absent", () => {
    fc.assert(
      fc.property(
        pep440VersionArb,
        lineEndingArb,
        fc.constantFrom("[tool.other]", "[[tool.other]]", "[project.urls]", "[[project.scripts]]"),
        (otherVersion, eol, nextHeader) => {
          const toml = [
            "[project]",
            'name = "stagehand"',
            'description = """',
            `version = "${otherVersion}"`,
            '"""',
            "",
            nextHeader,
            `version = "${otherVersion}"`,
            "",
          ].join(eol);

          expect(() => readPythonProjectVersion(toml)).toThrow(
            "Could not find the Python project version in pyproject.toml",
          );
          expect(() => updatePythonProjectVersion(toml, "5.0.0")).toThrow(
            "Could not find the Python project version in pyproject.toml",
          );
        },
      ),
      fcParams(5109),
    );
  });

  it("rejects empty or control-character replacement versions", () => {
    const badVersionArb = fc.oneof(
      fc.constant(""),
      fc.constantFrom("\n", "\r", "\0", "\t", "1.0.0\n[evil]", "1.0.0\r\nfoo"),
    );

    fc.assert(
      fc.property(badVersionArb, (badVersion) => {
        const toml = '[project]\nname = "stagehand"\nversion = "4.1.0"\n';
        expect(() => updatePythonProjectVersion(toml, badVersion)).toThrow(
          "Invalid Python project version",
        );
      }),
      fcParams(5110),
    );
  });
});

describe("sync-python-version.ts properties", () => {
  it("parses editable stagehand version in uv.lock regardless of CRLF, field order, or extra packages", () => {
    fc.assert(
      fc.property(
        pep440VersionArb,
        pep440VersionArb,
        lineEndingArb,
        fc.shuffledSubarray(
          [
            () => `name = "stagehand"`,
            (v: string) => `version = "${v}"`,
            () => `source = { editable = "packages/sdk-python" }`,
          ],
          { minLength: 3, maxLength: 3 },
        ),
        (editableVersion, decoyVersion, eol, fieldOrder) => {
          const lock = [
            "version = 1",
            "",
            "[[package]]",
            'name = "stagehand"',
            `version = "${decoyVersion}"`,
            'source = { registry = "https://pypi.org/simple" }',
            "",
            "[[package]]",
            ...fieldOrder.map((fn) => fn(editableVersion)),
            "",
          ].join(eol);

          expect(readUvLockEditableStagehandVersion(lock)).toBe(editableVersion);
        },
      ),
      fcParams(5111),
    );
  });

  it("syncPythonVersion converges and validates checkOnly mode across versions and CRLF", async () => {
    await fc.assert(
      fc.asyncProperty(
        pep440VersionArb,
        pep440VersionArb,
        lineEndingArb,
        async (initialVersion, targetVersion, eol) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-sync-py-"));
          tempDirs.push(root);
          const pyDir = path.join(root, "packages/sdk-python");
          await mkdir(pyDir, { recursive: true });
          await writeFile(
            path.join(pyDir, "package.json"),
            `${JSON.stringify({ version: targetVersion }, null, 2)}\n`,
          );
          await writeFile(
            path.join(pyDir, "pyproject.toml"),
            `[project]${eol}name = "stagehand"${eol}version = "${initialVersion}"${eol}`,
          );
          await writeFile(
            path.join(root, "uv.lock"),
            `[[package]]${eol}name = "stagehand"${eol}version = "${targetVersion}"${eol}source = { editable = "packages/sdk-python" }${eol}`,
          );

          await syncPythonVersion({ repositoryRoot: root });
          const syncedToml = await readFile(path.join(pyDir, "pyproject.toml"), "utf8");
          expect(readPythonProjectVersion(syncedToml)).toBe(targetVersion);
          await expect(
            syncPythonVersion({ checkOnly: true, repositoryRoot: root }),
          ).resolves.toBeUndefined();

          // Idempotence: running sync again does not change the file.
          await syncPythonVersion({ repositoryRoot: root });
          expect(await readFile(path.join(pyDir, "pyproject.toml"), "utf8")).toBe(syncedToml);
        },
      ),
      fcParams(5112, 30),
    );
  });

  it("rejects blank or surrounding-whitespace proxy versions without modifying pyproject.toml", async () => {
    const surroundingWhitespaceVersionArb = fc.oneof(
      fc.constantFrom("", " ", "  ", "\t", "\n"),
      fc
        .tuple(
          pep440VersionArb,
          fc.constantFrom(" ", "  ", "\t", "\n"),
          fc.constantFrom("leading", "trailing", "both"),
        )
        .map(([version, ws, side]) => {
          switch (side) {
            case "leading":
              return `${ws}${version}`;
            case "trailing":
              return `${version}${ws}`;
            case "both":
              return `${ws}${version}${ws}`;
            default: {
              const exhaustive: never = side;
              throw new Error(`Unhandled side: ${String(exhaustive)}`);
            }
          }
        }),
    );

    await fc.assert(
      fc.asyncProperty(
        surroundingWhitespaceVersionArb,
        fc.boolean(),
        async (badVersion, checkOnly) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-sync-py-ws-"));
          tempDirs.push(root);
          const pyDir = path.join(root, "packages/sdk-python");
          await mkdir(pyDir, { recursive: true });
          await writeFile(
            path.join(pyDir, "package.json"),
            `${JSON.stringify({ version: badVersion }, null, 2)}\n`,
          );
          const initialToml = '[project]\nname = "stagehand"\nversion = "4.1.0"\n';
          await writeFile(path.join(pyDir, "pyproject.toml"), initialToml);
          await writeFile(
            path.join(root, "uv.lock"),
            '[[package]]\nname = "stagehand"\nversion = "4.1.0"\nsource = { editable = "packages/sdk-python" }\n',
          );

          await expect(syncPythonVersion({ checkOnly, repositoryRoot: root })).rejects.toThrow(
            "Python version proxy does not define a string version",
          );
          expect(await readFile(path.join(pyDir, "pyproject.toml"), "utf8")).toBe(initialToml);
        },
      ),
      fcParams(5114, 25),
    );
  });
});
