import { execFileSync, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { exactSemverPattern, isCliVersionPublished, runReleaseCommand } from "./scoped-release.ts";

export async function pushCliReleaseTag(
  repositoryRoot: string,
  registry = "https://registry.npmjs.org",
): Promise<"existing" | "unpublished" | "pushed"> {
  const manifestPath = "packages/cli/package.json";
  const { version } = JSON.parse(
    await readFile(path.join(repositoryRoot, manifestPath), "utf8"),
  ) as { version?: unknown };
  if (typeof version !== "string" || !exactSemverPattern.test(version)) {
    throw new Error(`Invalid Browse version for release tag: ${String(version)}`);
  }
  const tag = `browse@${version}`;
  const ref = `refs/tags/${tag}`;
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8" }).trim();
  const remoteTags = git(["ls-remote", "--tags", "origin", ref])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t")[1]);
  if (remoteTags.includes(ref)) return "existing";

  const local = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (local.error) throw local.error;
  if (local.status === 1) {
    if (!(await isCliVersionPublished(repositoryRoot, registry))) return "unpublished";
    const previous = JSON.parse(git(["show", `HEAD^:${manifestPath}`])) as { version?: unknown };
    if (previous.version === version) {
      throw new Error(
        `Cannot recover ${tag} from a later commit; rerun the original version-bump workflow`,
      );
    }
    runReleaseCommand("git", ["tag", tag, "HEAD"], repositoryRoot);
  } else if (local.status !== 0) {
    throw new Error("Could not inspect the local Browse release tag");
  } else {
    // Changesets creates this tag after a successful upload. Registry reads can
    // still return 404 while npm propagates the version, so trust the local tag.
    const tagged = JSON.parse(git(["show", `${local.stdout.trim()}:${manifestPath}`])) as {
      version?: unknown;
    };
    if (tagged.version !== version)
      throw new Error("Local Browse tag points to a different package version");
  }

  runReleaseCommand("git", ["push", "origin", ref], repositoryRoot);
  return "pushed";
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.stdout.write(`Browse release tag: ${await pushCliReleaseTag(process.cwd())}\n`);
}
