import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "smol-toml";
import { readPythonProjectVersion, updatePythonProjectVersion } from "./python-version.ts";

export type SyncPythonVersionOptions = {
  checkOnly?: boolean;
  repositoryRoot?: string;
};

type UvLockPackage = {
  name?: unknown;
  version?: unknown;
  source?: {
    editable?: unknown;
  };
};

export function readUvLockEditableStagehandVersion(uvLock: string): string | undefined {
  const parsed = parse(uvLock, { integersAsBigInt: false }) as { package?: unknown };
  if (!Array.isArray(parsed.package)) {
    return undefined;
  }
  const match = (parsed.package as UvLockPackage[]).find(
    (pkg) => pkg.name === "stagehand" && pkg.source?.editable === "packages/sdk-python",
  );
  return typeof match?.version === "string" ? match.version : undefined;
}

export async function syncPythonVersion({
  checkOnly = false,
  repositoryRoot = path.resolve(import.meta.dirname, "../.."),
}: SyncPythonVersionOptions = {}): Promise<void> {
  const pythonDirectory = path.join(repositoryRoot, "packages/sdk-python");
  const proxyManifestPath = path.join(pythonDirectory, "package.json");
  const pyprojectPath = path.join(pythonDirectory, "pyproject.toml");
  const uvLockPath = path.join(repositoryRoot, "uv.lock");

  const proxyManifest = JSON.parse(await readFile(proxyManifestPath, "utf8")) as {
    version?: unknown;
  };
  if (
    typeof proxyManifest.version !== "string" ||
    proxyManifest.version.length === 0 ||
    proxyManifest.version !== proxyManifest.version.trim()
  ) {
    throw new TypeError("Python version proxy does not define a string version");
  }
  const expectedVersion = proxyManifest.version;

  const pyproject = await readFile(pyprojectPath, "utf8");
  const pyprojectVersion = readPythonProjectVersion(pyproject);

  if (!checkOnly && pyprojectVersion !== expectedVersion) {
    await writeFile(pyprojectPath, updatePythonProjectVersion(pyproject, expectedVersion));
  }

  if (checkOnly) {
    const uvLock = await readFile(uvLockPath, "utf8");
    const uvVersion = readUvLockEditableStagehandVersion(uvLock);

    const mismatches = [
      pyprojectVersion === expectedVersion
        ? undefined
        : `pyproject.toml is ${pyprojectVersion}; expected ${expectedVersion}`,
      uvVersion === expectedVersion
        ? undefined
        : `uv.lock is ${uvVersion ?? "missing"}; expected ${expectedVersion}`,
    ].filter((message): message is string => message !== undefined);

    if (mismatches.length > 0) {
      throw new Error(`Python versions are out of sync:\n${mismatches.join("\n")}`);
    }
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  await syncPythonVersion({ checkOnly: process.argv.includes("--check") });
}
