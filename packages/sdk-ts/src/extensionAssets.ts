import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Env overrides exist for bundlers (nitro, eve dev's authored-module
// compiler) that inline this module and re-anchor import.meta.url away from
// the installed package, leaving the derived paths pointing at files the
// bundle does not carry.
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveStagehandExtensionArchivePath(
  env: Record<string, string | undefined> = process.env,
  moduleUrl: string = import.meta.url,
): string {
  return (
    nonEmpty(env.STAGEHAND_EXTENSION_ARCHIVE_PATH) ??
    fileURLToPath(new URL("dist/assets/stagehand-extension.zip", new URL("../", moduleUrl)))
  );
}

export function resolveStagehandExtensionDirectoryPath(
  env: Record<string, string | undefined> = process.env,
  moduleUrl: string = import.meta.url,
): string {
  return (
    nonEmpty(env.STAGEHAND_EXTENSION_DIRECTORY_PATH) ??
    fileURLToPath(new URL("dist/extension/", new URL("../", moduleUrl)))
  );
}

export function resolveStagehandExtensionBuildInfoPath(
  env: Record<string, string | undefined> = process.env,
  moduleUrl: string = import.meta.url,
): string {
  return (
    nonEmpty(env.STAGEHAND_EXTENSION_BUILD_INFO_PATH) ??
    fileURLToPath(new URL("dist/assets/extension-build.json", new URL("../", moduleUrl)))
  );
}

/**
 * Returns the ZIP archive of the extension bundled with this SDK.
 * Save or upload the bytes directly, or extract it to a directory for Chrome's
 * Load unpacked option. No browser session is required.
 */
export async function getExtensionArchive(): Promise<Uint8Array> {
  return readFile(resolveStagehandExtensionArchivePath());
}

export async function getExtensionFingerprint(): Promise<string> {
  const buildInfo = resolveStagehandExtensionBuildInfoPath();
  const contents = await readFile(buildInfo, "utf8").catch((error: unknown) => {
    throw new Error(`Stagehand extension build file could not be read at ${buildInfo}`, {
      cause: error,
    });
  });
  let fingerprint: unknown;
  try {
    fingerprint = (JSON.parse(contents) as { fingerprint?: unknown } | null)?.fingerprint;
  } catch {
    fingerprint = undefined;
  }
  if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new Error(`${buildInfo} does not contain an extension fingerprint`);
  }
  return fingerprint;
}
