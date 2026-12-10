import { describe, expect, it } from "vitest";
import {
  resolveStagehandExtensionArchivePath,
  resolveStagehandExtensionDirectoryPath,
  resolveStagehandExtensionBuildInfoPath,
} from "../src/extensionAssets.js";

describe("Stagehand extension asset resolution", () => {
  it("does not resolve an import-relative URL when an explicit path is configured", () => {
    expect(
      resolveStagehandExtensionArchivePath(
        { STAGEHAND_EXTENSION_ARCHIVE_PATH: " /worker/stagehand.zip " },
        "not a URL",
      ),
    ).toBe("/worker/stagehand.zip");
    expect(
      resolveStagehandExtensionDirectoryPath(
        { STAGEHAND_EXTENSION_DIRECTORY_PATH: " /worker/extension " },
        "not a URL",
      ),
    ).toBe("/worker/extension");
    expect(
      resolveStagehandExtensionBuildInfoPath(
        { STAGEHAND_EXTENSION_BUILD_INFO_PATH: " /worker/build.json " },
        "not a URL",
      ),
    ).toBe("/worker/build.json");
  });

  it("resolves package-relative paths lazily for Node callers", () => {
    const moduleUrl = "file:///example/package/dist/index.mjs";
    expect(resolveStagehandExtensionArchivePath({}, moduleUrl)).toBe(
      "/example/package/dist/assets/stagehand-extension.zip",
    );
    expect(resolveStagehandExtensionBuildInfoPath({}, moduleUrl)).toBe(
      "/example/package/dist/assets/extension-build.json",
    );
    expect(resolveStagehandExtensionDirectoryPath({}, moduleUrl)).toBe(
      "/example/package/dist/extension/",
    );
  });
});
