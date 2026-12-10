import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readPythonProjectVersion } from "./python-version.ts";
import { scopedChangesets } from "./release-scope.ts";

type StatusResponse = {
  ok: boolean;
  status: number;
};

export type PythonPublishStatusOptions = {
  repositoryRoot?: string;
  fetchStatus?: (url: string) => Promise<StatusResponse>;
};

async function defaultFetchStatus(url: string): Promise<StatusResponse> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  await response.body?.cancel();
  return { ok: response.ok, status: response.status };
}

export async function shouldPublishPython({
  repositoryRoot = path.resolve(import.meta.dirname, "../.."),
  fetchStatus = defaultFetchStatus,
}: PythonPublishStatusOptions = {}): Promise<boolean> {
  if ((await scopedChangesets(repositoryRoot, "sdk")).length > 0) return false;

  const pyproject = await readFile(
    path.join(repositoryRoot, "packages/sdk-python/pyproject.toml"),
    "utf8",
  );
  const version = readPythonProjectVersion(pyproject);
  const response = await fetchStatus(
    `https://pypi.org/pypi/stagehand/${encodeURIComponent(version)}/json`,
  );
  if (response.status === 404) {
    return true;
  }
  if (response.ok) {
    return false;
  }
  throw new Error(`PyPI returned ${response.status} while checking stagehand ${version}`);
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  process.stdout.write(`${String(await shouldPublishPython())}\n`);
}
