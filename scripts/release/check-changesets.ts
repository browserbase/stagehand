import parseChangeset from "@changesets/parse";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertNoGoChangeset } from "./release-scope.ts";

const allowedPackages = new Set([
  "@browserbasehq/stagehand",
  "@browserbasehq/stagehand-protocol",
  "@browserbasehq/stagehand-python",
  "@browserbasehq/stagehand-extension",
  "@browserbasehq/eve",
  "browse",
]);

const anchoredFrontmatterPattern =
  /^\uFEFF?[ \t]*---[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*---(?=[ \t]*(?:\r?\n|$))/;
const emptyFrontmatterPattern = /^\uFEFF?[ \t]*---[ \t]*\r?\n[ \t]*---(?=[ \t]*(?:\r?\n|$))/;

function stripYamlCommentsAndWhitespace(frontmatter: string): string {
  return frontmatter
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter((line) => line.length > 0)
    .join("");
}

export function validateChangeset(contents: string, file: string): void {
  const emptyMatch = emptyFrontmatterPattern.exec(contents);
  const anchoredMatch = emptyMatch === null ? anchoredFrontmatterPattern.exec(contents) : null;
  if (emptyMatch === null && anchoredMatch === null) {
    throw new Error(`${file} does not contain valid changeset frontmatter`);
  }

  let releases: Array<{ name: string }>;
  try {
    releases = parseChangeset(contents).releases;
  } catch (error) {
    throw new Error(`${file} does not contain valid changeset frontmatter`, { cause: error });
  }

  if (releases.length === 0 && anchoredMatch !== null) {
    const stripped = stripYamlCommentsAndWhitespace(anchoredMatch[1] ?? "");
    if (stripped !== "" && !/^\{[ \t]*\}$/.test(stripped)) {
      throw new Error(`${file} does not contain valid changeset frontmatter`);
    }
  }

  assertNoGoChangeset(releases, file);

  if (
    releases.some(({ name }) => name === "browse") &&
    releases.some(({ name }) => name !== "browse")
  ) {
    throw new Error(`${file} must separate Browse and SDK releases into different changeset files`);
  }

  const invalidPackages = releases
    .map(({ name }) => name)
    .filter((packageName) => !allowedPackages.has(packageName));
  if (invalidPackages.length > 0) {
    throw new Error(`${file} selects non-versioned packages: ${invalidPackages.join(", ")}`);
  }
}

export async function checkChangesets(
  changesetDirectory = path.resolve(".changeset"),
): Promise<void> {
  const files = (await readdir(changesetDirectory))
    .filter((file) => !file.startsWith(".") && file.endsWith(".md") && !/^README\.md$/i.test(file))
    .sort();

  for (const file of files) {
    const contents = await readFile(path.join(changesetDirectory, file), "utf8");
    validateChangeset(contents, file);
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  await checkChangesets();
}
