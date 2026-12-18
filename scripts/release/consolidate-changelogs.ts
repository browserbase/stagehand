import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const rootChangelogPath = path.join(repositoryRoot, "CHANGELOG.md");
export const packageChangelogs = [
  {
    label: "TypeScript SDK",
    path: path.join(repositoryRoot, "packages/sdk-ts/CHANGELOG.md"),
  },
  {
    label: "Python SDK",
    path: path.join(repositoryRoot, "packages/sdk-python/CHANGELOG.md"),
  },
  {
    label: "Extension Runtime",
    path: path.join(repositoryRoot, "packages/extension/CHANGELOG.md"),
  },
  {
    label: "Protocol",
    path: path.join(repositoryRoot, "packages/protocol/CHANGELOG.md"),
  },
  {
    label: "Eve Extension",
    path: path.join(repositoryRoot, "packages/integrations/eve/CHANGELOG.md"),
  },
];

type FenceState = {
  char: "`" | "~";
  length: number;
};

const openingBacktickFencePattern = /^ {0,3}(`{3,})[^`]*$/;
const openingTildeFencePattern = /^ {0,3}(~{3,}).*$/;
const versionHeadingPattern = /^##\s+(\S.*)$/;

function updateFenceState(line: string, fence: FenceState | undefined): FenceState | undefined {
  if (fence !== undefined) {
    const closePattern = fence.char === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
    const closeMatch = closePattern.exec(line);
    if (closeMatch?.[1] !== undefined && closeMatch[1].length >= fence.length) {
      return undefined;
    }
    return fence;
  }

  const backtickMatch = openingBacktickFencePattern.exec(line);
  if (backtickMatch?.[1] !== undefined) {
    return { char: "`", length: backtickMatch[1].length };
  }

  const tildeMatch = openingTildeFencePattern.exec(line);
  if (tildeMatch?.[1] !== undefined) {
    return { char: "~", length: tildeMatch[1].length };
  }

  return undefined;
}

type LineSpan = {
  text: string;
  start: number;
  inFence: boolean;
};

function scanMarkdownLines(contents: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let fence: FenceState | undefined;
  let offset = 0;

  while (offset <= contents.length) {
    const lfIndex = contents.indexOf("\n", offset);
    const lineEnd = lfIndex === -1 ? contents.length : lfIndex;
    const rawLine = contents.slice(offset, lineEnd);
    const text = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const wasInFence = fence !== undefined;
    const nextFence = updateFenceState(text, fence);
    const isFenceDelimiter = wasInFence !== (nextFence !== undefined);
    spans.push({ text, start: offset, inFence: wasInFence || isFenceDelimiter });
    fence = nextFence;

    if (lfIndex === -1) break;
    offset = lfIndex + 1;
  }

  return spans;
}

function isFileNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { code?: unknown }).code === "ENOENT"
  );
}

async function readIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isFileNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

export function formatPackageChangelog(contents: string, label: string): string {
  const spans = scanMarkdownLines(contents.trim());
  const firstVersionHeading = spans.findIndex(
    (span) => !span.inFence && versionHeadingPattern.test(span.text),
  );
  if (firstVersionHeading === -1) {
    throw new Error(`The ${label} changelog does not contain a version heading`);
  }

  return spans
    .slice(firstVersionHeading)
    .map((span) => {
      if (span.inFence) return span.text;
      const match = versionHeadingPattern.exec(span.text);
      if (match?.[1] === undefined) return span.text;
      return `## ${label} ${match[1]}`;
    })
    .join("\n");
}

function normalizeHeading(line: string): string {
  return line.trimEnd();
}

function sectionHeadings(section: string): string[] {
  return scanMarkdownLines(section)
    .filter((span) => !span.inFence && versionHeadingPattern.test(span.text))
    .map((span) => normalizeHeading(span.text));
}

export function consolidateChangelog(rootChangelog: string, sections: string[]): string {
  const rootSpans = scanMarkdownLines(rootChangelog);
  const firstHeadingSpan = rootSpans.find(
    (span) => !span.inFence && versionHeadingPattern.test(span.text),
  );
  if (firstHeadingSpan === undefined) {
    throw new Error("The root changelog does not contain a version heading");
  }
  const historyIndex = firstHeadingSpan.start;
  const seenHeadings = new Set(
    rootSpans
      .filter((span) => !span.inFence && versionHeadingPattern.test(span.text))
      .map((span) => normalizeHeading(span.text)),
  );

  const additions: string[] = [];
  for (const section of sections) {
    const headings = sectionHeadings(section);
    if (headings.length === 0) {
      throw new Error("A generated changelog section does not contain a version heading");
    }

    const existingHeadings = headings.filter((heading) => seenHeadings.has(heading));
    if (existingHeadings.length > 0 && existingHeadings.length !== headings.length) {
      throw new Error(`The root changelog contains only part of ${headings.join(", ")}`);
    }
    if (existingHeadings.length === 0) {
      for (const heading of headings) {
        seenHeadings.add(heading);
      }
      additions.push(section.replace(/\r\n/g, "\n").trim());
    }
  }

  if (additions.length === 0) {
    return rootChangelog;
  }

  const introduction = rootChangelog.slice(0, historyIndex).replace(/\r\n/g, "\n").trimEnd();
  const history = rootChangelog.slice(historyIndex).replace(/\r\n/g, "\n").trim();
  if (introduction.length === 0) {
    return `${additions.join("\n\n")}\n\n${history}\n`;
  }
  return `${introduction}\n\n${additions.join("\n\n")}\n\n${history}\n`;
}

export async function cleanupGeneratedChangelogs(
  generatedPaths: string[],
  preservePackageChangelogs: boolean,
): Promise<void> {
  if (preservePackageChangelogs) {
    return;
  }

  for (const generatedPath of generatedPaths) {
    await unlink(generatedPath);
  }
}

export function shouldPreservePackageChangelogs(value: string | undefined): boolean {
  return value === "true";
}

async function checkPackageChangelogsAreTemporary(): Promise<void> {
  const existingPaths: string[] = [];
  for (const changelog of packageChangelogs) {
    if ((await readIfPresent(changelog.path)) !== undefined) {
      existingPaths.push(path.relative(repositoryRoot, changelog.path));
    }
  }

  if (existingPaths.length > 0) {
    throw new Error(
      `Package changelogs must be consolidated into CHANGELOG.md: ${existingPaths.join(", ")}`,
    );
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--check")) {
    await readFile(rootChangelogPath, "utf8");
    await checkPackageChangelogsAreTemporary();
    return;
  }

  const generated: Array<{ path: string; section: string }> = [];
  for (const changelog of packageChangelogs) {
    const contents = await readIfPresent(changelog.path);
    if (contents !== undefined) {
      generated.push({
        path: changelog.path,
        section: formatPackageChangelog(contents, changelog.label),
      });
    }
  }

  if (generated.length === 0) {
    return;
  }

  const currentRootChangelog = await readFile(rootChangelogPath, "utf8");
  const nextRootChangelog = consolidateChangelog(
    currentRootChangelog,
    generated.map(({ section }) => section),
  );
  if (nextRootChangelog !== currentRootChangelog) {
    await writeFile(rootChangelogPath, nextRootChangelog);
  }

  // changesets/action reads each versioned package changelog after this command exits.
  await cleanupGeneratedChangelogs(
    generated.map(({ path: generatedPath }) => generatedPath),
    shouldPreservePackageChangelogs(process.env.CHANGESETS_ACTION_PRESERVE_CHANGELOGS),
  );
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  await main();
}
