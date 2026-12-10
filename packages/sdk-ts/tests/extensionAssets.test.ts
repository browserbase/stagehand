import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

describe("extension asset paths", () => {
  beforeEach(() => {
    vi.stubEnv("STAGEHAND_EXTENSION_ARCHIVE_PATH", "");
    vi.stubEnv("STAGEHAND_EXTENSION_DIRECTORY_PATH", "");
    vi.stubEnv("STAGEHAND_EXTENSION_BUILD_INFO_PATH", "");
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("resolves bundled assets to the package's dist directory", async () => {
    const assets = await import("../src/extensionAssets.js");

    expect(assets.STAGEHAND_EXTENSION_ARCHIVE_PATH).toBe(
      path.join(packageRoot, "dist/assets/stagehand-extension.zip"),
    );
    expect(assets.STAGEHAND_EXTENSION_DIRECTORY_PATH).toBe(
      path.join(packageRoot, "dist/extension/"),
    );
    expect(assets.STAGEHAND_EXTENSION_BUILD_INFO_PATH).toBe(
      path.join(packageRoot, "dist/assets/extension-build.json"),
    );
  });
});
