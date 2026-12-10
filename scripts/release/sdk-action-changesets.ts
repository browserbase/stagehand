import { copyFile, mkdtemp, readdir, rename, rmdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { scopedChangesets } from "./release-scope.ts";

async function moveFile(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }
    await copyFile(source, destination);
    await unlink(source);
  }
}

export async function hideCliChangesets(repositoryRoot: string): Promise<string | undefined> {
  if ((await scopedChangesets(repositoryRoot, "sdk")).length > 0) {
    return undefined;
  }
  const cliChangesets = await scopedChangesets(repositoryRoot, "cli");
  if (cliChangesets.length === 0) {
    return undefined;
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), "browse-changesets-"));
  for (const changeset of cliChangesets) {
    await moveFile(
      path.join(repositoryRoot, ".changeset", `${changeset.id}.md`),
      path.join(directory, `${changeset.id}.md`),
    );
  }
  return directory;
}

export async function restoreCliChangesets(
  repositoryRoot: string,
  directory: string,
): Promise<void> {
  for (const file of await readdir(directory)) {
    await moveFile(path.join(directory, file), path.join(repositoryRoot, ".changeset", file));
  }
  await rmdir(directory);
}

// The action chooses version vs. publish by counting *all* changeset files.
// When only Browse is pending, hide those files for its publish-only invocation.
// Nothing is hidden while it creates/updates the SDK release PR.
const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  if (process.argv[2] === "hide") {
    const directory = await hideCliChangesets(process.cwd());
    if (directory !== undefined) {
      process.stdout.write(`directory=${directory}\n`);
    }
  } else if (process.argv[2] === "restore" && process.argv[3]) {
    await restoreCliChangesets(process.cwd(), process.argv[3]);
  } else {
    throw new Error("Expected hide or restore <directory>");
  }
}
