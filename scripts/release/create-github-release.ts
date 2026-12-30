import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type ReleaseTarget = {
  changelog: string;
  heading: string;
  latest: boolean;
};

export type CommandResult = {
  status: number | null;
  stderr: string;
};

export type RunCommand = (command: string, args: string[], input?: string) => CommandResult;

const releaseTargets: Array<{
  prefix: string;
  changelog: string;
  label?: string;
  latest: boolean;
}> = [
  {
    prefix: "@browserbasehq/stagehand@",
    changelog: "CHANGELOG.md",
    label: "TypeScript SDK",
    latest: true,
  },
  { prefix: "stagehand-python@", changelog: "CHANGELOG.md", label: "Python SDK", latest: false },
  { prefix: "browse@", changelog: "packages/cli/CHANGELOG.md", latest: false },
];

export function releaseTarget(tag: string): ReleaseTarget {
  const target = releaseTargets.find(({ prefix }) => tag.startsWith(prefix));
  const version = target ? tag.slice(target.prefix.length) : "";
  if (!target || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`No GitHub release is configured for ${tag}`);
  }
  return {
    changelog: target.changelog,
    heading: target.label ? `${target.label} ${version}` : version,
    latest: target.latest,
  };
}

export function changelogSection(changelog: string, heading: string): string {
  const lines = changelog.split(/\r?\n/);
  const start = lines.indexOf(`## ${heading}`);
  if (start === -1) throw new Error(`The changelog has no "${heading}" section`);
  const length = lines.slice(start + 1).findIndex((line) => line.startsWith("## "));
  const section = lines
    .slice(start + 1, length === -1 ? undefined : start + 1 + length)
    .join("\n")
    .trim();
  if (!section) throw new Error(`The changelog "${heading}" section is empty`);
  return section;
}

function runCommand(command: string, args: string[], input?: string): CommandResult {
  const result = spawnSync(command, args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "inherit", "pipe"],
  });
  if (result.error) throw result.error;
  return { status: result.status, stderr: result.stderr };
}

export async function createGithubRelease(
  tag: string,
  repositoryRoot: string,
  run: RunCommand = runCommand,
): Promise<"existing" | "created"> {
  const target = releaseTarget(tag);
  const notes = changelogSection(
    await readFile(path.join(repositoryRoot, target.changelog), "utf8"),
    target.heading,
  );

  // `gh release view` can report a release as not found when its lookup fails.
  const existing = run("gh", ["api", "--silent", `repos/{owner}/{repo}/releases/tags/${tag}`]);
  if (existing.status === 0) return "existing";
  if (!existing.stderr.includes("HTTP 404")) {
    throw new Error(`Could not check for an existing ${tag} release: ${existing.stderr.trim()}`);
  }

  const created = run(
    "gh",
    [
      "release",
      "create",
      tag,
      "--verify-tag",
      "--title",
      tag,
      "--notes-file",
      "-",
      `--latest=${target.latest}`,
    ],
    notes,
  );
  if (created.status !== 0) {
    throw new Error(`Could not create the ${tag} release: ${created.stderr.trim()}`);
  }
  return "created";
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [tag, ...rest] = process.argv.slice(2);
  if (!tag || rest.length > 0) throw new Error("Expected one release tag");
  const repositoryRoot = path.resolve(import.meta.dirname, "../..");
  process.stdout.write(`${tag} release: ${await createGithubRelease(tag, repositoryRoot)}\n`);
}
