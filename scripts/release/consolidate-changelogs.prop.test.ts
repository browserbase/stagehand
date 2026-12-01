import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { consolidateChangelog, formatPackageChangelog } from "./consolidate-changelogs.ts";
import { fcParams } from "./prop-test-helpers.ts";

const eolArb = fc.constantFrom("\n", "\r\n");

const versionArb = fc
  .tuple(fc.nat({ max: 20 }), fc.nat({ max: 50 }), fc.nat({ max: 50 }))
  .map(([maj, min, pat]) => `${maj}.${min}.${pat}`);

const labelArb = fc.constantFrom(
  "TypeScript SDK",
  "Python SDK",
  "Extension Runtime",
  "Protocol",
  "Eve Extension",
  "SDK $& $1 $$ $' $`",
);

const fencedCodeBlockArb = fc
  .tuple(
    fc.constantFrom("```", "````", "~~~", "~~~~"),
    fc.constantFrom("", "md", "bash", "ts"),
    fc.constantFrom("## Fake Heading", "## 9.9.9", "## TypeScript SDK 9.9.9"),
  )
  .map(([fence, lang, innerLine]) => `${fence}${lang}\n${innerLine}\nconsole.log("ok");\n${fence}`);

const bulletLineArb = fc.constantFrom(
  "- Add feature.",
  "- Fix crash on shutdown.",
  "- Update dependencies.",
);

function outsideFenceHeadings(markdown: string): string[] {
  const headings: string[] = [];
  let fence: { char: "`" | "~"; length: number } | undefined;
  for (const rawLine of markdown.split(/\r?\n/)) {
    if (fence !== undefined) {
      const closePattern = fence.char === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = closePattern.exec(rawLine);
      if (closeMatch?.[1] !== undefined && closeMatch[1].length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    const openBacktick = /^ {0,3}(`{3,})[^`]*$/.exec(rawLine);
    if (openBacktick?.[1] !== undefined) {
      fence = { char: "`", length: openBacktick[1].length };
      continue;
    }
    const openTilde = /^ {0,3}(~{3,}).*$/.exec(rawLine);
    if (openTilde?.[1] !== undefined) {
      fence = { char: "~", length: openTilde[1].length };
      continue;
    }
    if (/^##\s+\S/.test(rawLine)) {
      headings.push(rawLine.trimEnd());
    }
  }
  return headings;
}

function buildSection(
  heading: string,
  bullets: string[],
  codeBlock: string | undefined,
  eol: string,
): string {
  const parts = [`## ${heading}`, "", "### Patch Changes", "", ...bullets];
  if (codeBlock !== undefined) {
    parts.push("", codeBlock.replace(/\n/g, eol));
  }
  return parts.join(eol);
}

describe("consolidate-changelogs.ts properties", () => {
  it("formatPackageChangelog labels only outside-fence headings, preserves code blocks, and is immune to $ replacement patterns", () => {
    fc.assert(
      fc.property(
        labelArb,
        fc.uniqueArray(versionArb, { minLength: 1, maxLength: 3 }),
        fc.option(fencedCodeBlockArb, { nil: undefined }),
        fc.option(fencedCodeBlockArb, { nil: undefined }),
        eolArb,
        (label, versions, preambleFence, bodyFence, eol) => {
          const preambleLines = ["# @browserbasehq/stagehand", ""];
          if (preambleFence !== undefined) {
            preambleLines.push(preambleFence.replace(/\n/g, eol), "");
          }
          const versionBlocks = versions.map((version, idx) =>
            buildSection(version, ["- Change note."], idx === 0 ? bodyFence : undefined, eol),
          );
          const raw = [...preambleLines, versionBlocks.join(`${eol}${eol}`)].join(eol);
          const formatted = formatPackageChangelog(raw, label);

          // Every real version heading is prefixed with the exact literal label.
          for (const version of versions) {
            expect(formatted).toContain(`## ${label} ${version}`);
          }
          // Code block inside the body is preserved verbatim (never prefixed with label!).
          if (bodyFence !== undefined) {
            expect(formatted).toContain(bodyFence);
          }
          // Preamble (including any fenced ## heading inside preamble) is stripped.
          expect(formatted.startsWith(`## ${label} ${versions[0]}`)).toBe(true);
          // LF/CRLF equivalence: formatting CRLF produces the exact same output as LF.
          const lfEquivalent = formatPackageChangelog(raw.replace(/\r\n/g, "\n"), label);
          expect(formatted).toBe(lfEquivalent);
        },
      ),
      fcParams(5401),
    );
  });

  it("formatPackageChangelog rejects changelogs whose only ## lines live inside fenced code blocks", () => {
    fc.assert(
      fc.property(labelArb, fencedCodeBlockArb, eolArb, (label, fence, eol) => {
        const raw = `# Package${eol}${eol}${fence.replace(/\n/g, eol)}${eol}`;
        expect(() => formatPackageChangelog(raw, label)).toThrow(
          `The ${label} changelog does not contain a version heading`,
        );
      }),
      fcParams(5402),
    );
  });

  it("consolidateChangelog is idempotent across LF/CRLF, empty/non-empty intro, and fenced code blocks", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(fencedCodeBlockArb, { nil: undefined }),
        fc.option(fencedCodeBlockArb, { nil: undefined }),
        fc.uniqueArray(versionArb, { minLength: 2, maxLength: 5 }),
        eolArb,
        eolArb,
        (hasIntro, introFence, sectionFence, versions, rootEol, secEol) => {
          const [historyVersion, ...newVersions] = versions;
          const introParts: string[] = [];
          if (hasIntro) {
            introParts.push("# Stagehand", "", "Release notes.");
            if (introFence !== undefined) {
              introParts.push("", introFence.replace(/\n/g, rootEol));
            }
            introParts.push("");
          }
          const historyBlock = buildSection(
            historyVersion!,
            ["- Initial release."],
            undefined,
            rootEol,
          );
          const root = `${introParts.join(rootEol)}${hasIntro ? rootEol : ""}${historyBlock}${rootEol}`;

          const sections = newVersions.map((v, idx) =>
            buildSection(
              `TypeScript SDK ${v}`,
              ["- Added item."],
              idx === 0 ? sectionFence : undefined,
              secEol,
            ),
          );

          const once = consolidateChangelog(root, sections);
          const twice = consolidateChangelog(once, sections);
          expect(twice).toBe(once);

          // Duplicate sections within a single call must yield the exact same result.
          const withDupes = consolidateChangelog(root, [...sections, ...sections]);
          expect(withDupes).toBe(once);

          // New outside-fence headings appear in order and strictly ahead of existing history,
          // even when a fenced code block contains a colliding `## 9.9.9` heading.
          expect(outsideFenceHeadings(once)).toEqual([
            ...newVersions.map((v) => `## TypeScript SDK ${v}`),
            `## ${historyVersion!}`,
          ]);

          // Fenced code blocks in intro and sections are preserved verbatim.
          if (hasIntro && introFence !== undefined) {
            expect(once).toContain(introFence);
          }
          if (sectionFence !== undefined) {
            expect(once).toContain(sectionFence);
          }

          // When intro is empty, result must not start with spurious blank lines.
          if (!hasIntro) {
            expect(once.startsWith("## ")).toBe(true);
          }
        },
      ),
      fcParams(5403),
    );
  });

  it("consolidateChangelog does not duplicate an existing heading when root uses CRLF", () => {
    fc.assert(
      fc.property(versionArb, bulletLineArb, (version, bullet) => {
        const heading = `## TypeScript SDK ${version}`;
        const rootCrlf = `# Stagehand\r\n\r\n${heading}\r\n\r\n${bullet}\r\n\r\n## 1.0.0\r\n\r\n- Old\r\n`;
        const sectionLf = `${heading}\n\n${bullet}`;
        expect(consolidateChangelog(rootCrlf, [sectionLf])).toBe(rootCrlf);
      }),
      fcParams(5404),
    );
  });

  it("consolidateChangelog rejects partially overlapping multi-heading sections", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(versionArb, { minLength: 3, maxLength: 3 }),
        ([vHistory, vA, vB]) => {
          const root = `# Stagehand\n\n## ${vHistory}\n\n- Old\n`;
          const secA = `## TypeScript SDK ${vA}\n\n- Change A`;
          const secB = `## TypeScript SDK ${vB}\n\n- Change B`;
          const combined = `${secA}\n\n${secB}`;

          const afterA = consolidateChangelog(root, [secA]);
          expect(() => consolidateChangelog(afterA, [combined])).toThrow(
            "The root changelog contains only part of",
          );
          // Also detects partial overlap within a single call!
          expect(() => consolidateChangelog(root, [secA, combined])).toThrow(
            "The root changelog contains only part of",
          );
        },
      ),
      fcParams(5405),
    );
  });

  it("consolidateChangelog rejects root or section lacking a real outside-fence heading", () => {
    fc.assert(
      fc.property(fencedCodeBlockArb, (fence) => {
        const fakeRoot = `# Stagehand\n\n${fence}\n`;
        const validSection = "## TypeScript SDK 4.1.0\n\n- Fix";
        const validRoot = "# Stagehand\n\n## 3.0.0\n\n- Old\n";

        expect(() => consolidateChangelog(fakeRoot, [validSection])).toThrow(
          "The root changelog does not contain a version heading",
        );
        expect(() => consolidateChangelog(validRoot, [fence])).toThrow(
          "A generated changelog section does not contain a version heading",
        );
      }),
      fcParams(5406),
    );
  });
});
