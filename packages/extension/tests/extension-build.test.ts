import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { unzipSync, zipSync, type Zippable } from "fflate";
import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import extensionPackageJson from "../package.json" with { type: "json" };
import protocolPackageJson from "../../protocol/package.json" with { type: "json" };
import { fingerprintFiles, readDirectoryFiles } from "../buildFingerprint.ts";
import { STAGEHAND_EXTENSION_BUILD_ID } from "../version.ts";

const stagehandExtensionDistDir = fileURLToPath(new URL("../dist", import.meta.url));
const stagehandExtensionArchive = fileURLToPath(
  new URL("../artifacts/stagehand-extension.zip", import.meta.url),
);
const stagehandExtensionSourceManifest = fileURLToPath(
  new URL("../manifest.json", import.meta.url),
);
const expectedManifestVersion = extensionPackageJson.version.replace(/[+-].*$/u, "");

const ManifestSchema = z.looseObject({
  manifest_version: z.literal(3),
  name: z.string(),
  version: z.string(),
  minimum_chrome_version: z.literal("137"),
  permissions: z.array(z.string()),
  host_permissions: z.array(z.string()),
  background: z.object({
    service_worker: z.string(),
    type: z.literal("module"),
  }),
  content_scripts: z.array(
    z.object({
      matches: z.array(z.string()),
      js: z.array(z.string()),
      run_at: z.literal("document_start"),
      all_frames: z.literal(true),
      world: z.literal("ISOLATED"),
      match_about_blank: z.literal(true),
      match_origin_as_fallback: z.literal(true),
    }),
  ),
  options_page: z.string(),
});

describe("extension build", () => {
  it("injects the extension package version instead of storing a manifest placeholder", async () => {
    const sourceManifest = JSON.parse(
      await readFile(stagehandExtensionSourceManifest, "utf8"),
    ) as Record<string, unknown>;
    const builtManifest = ManifestSchema.parse(
      JSON.parse(await readFile(path.join(stagehandExtensionDistDir, "manifest.json"), "utf8")),
    );

    expect(sourceManifest).not.toHaveProperty("version");
    expect(builtManifest.version).toBe(expectedManifestVersion);
  });

  it("minifies the service worker and keeps function and class names", async () => {
    const serviceWorker = await readFile(
      path.join(stagehandExtensionDistDir, "service-worker.js"),
      "utf8",
    );

    expect(serviceWorker.length / serviceWorker.split("\n").length).toBeGreaterThan(1000);
    expect(serviceWorker).not.toContain("sourceMappingURL");
    for (const name of [
      "StagehandRuntime",
      "RPCRouter",
      "CdpConnection",
      "ExecutionContextRegistry",
    ]) {
      expect(serviceWorker).toMatch(new RegExp(`class ${name}\\b|\\b${name}=class\\b`, "u"));
    }
    for (const name of ["startStagehandServiceWorker", "createStagehandRuntime"]) {
      expect(serviceWorker).toMatch(new RegExp(`function ${name}\\(`, "u"));
    }
  });

  it("builds the content script as a classic script that adds no page globals", async () => {
    const contentScript = await readFile(
      path.join(stagehandExtensionDistDir, "content-script.js"),
      "utf8",
    );

    const page = vm.createContext({});
    vm.runInContext("let e = 1; const t = 2; var n = 'user';", page);
    expect(() => vm.runInContext(contentScript, page)).not.toThrow();
    expect(Object.keys(page)).toEqual(["n"]);
    expect(vm.runInContext("[e, t, n]", page)).toEqual([1, 2, "user"]);
    expect(vm.runInContext("typeof __stagehandExtensionWorld", page)).toBe("object");
    expect(() => vm.runInContext("let i = 0; let r = 1; let a; let o;", page)).not.toThrow();
  });

  it("leaves the first copy in place when the content script runs again", async () => {
    const contentScript = await readFile(
      path.join(stagehandExtensionDistDir, "content-script.js"),
      "utf8",
    );
    const world = vm.createContext({ chrome: { dom: { openOrClosedShadowRoot: () => null } } });
    const globals =
      "[__stagehandExtensionWorld, __stagehandLocatorScripts, __stagehandLocatorWorld]";

    vm.runInContext(contentScript, world);
    const first = vm.runInContext(globals, world) as unknown[];
    expect(() => vm.runInContext(contentScript, world)).not.toThrow();
    const second = vm.runInContext(globals, world) as unknown[];

    expect(first.every((value) => typeof value === "object" && value !== null)).toBe(true);
    second.forEach((value, index) => expect(value).toBe(first[index]));
  });

  it("has a loadable MV3 extension artifact", async () => {
    const manifest = ManifestSchema.parse(
      JSON.parse(await readFile(path.join(stagehandExtensionDistDir, "manifest.json"), "utf8")),
    );
    const serviceWorker = await readFile(
      path.join(stagehandExtensionDistDir, "service-worker.js"),
      "utf8",
    );
    const contentScript = await readFile(
      path.join(stagehandExtensionDistDir, "content-script.js"),
      "utf8",
    );
    const blankPage = await readFile(path.join(stagehandExtensionDistDir, "blank.html"), "utf8");
    const wakeServiceWorkerHtml = await readFile(
      path.join(stagehandExtensionDistDir, "wake-service-worker.html"),
      "utf8",
    );
    const wakeServiceWorkerScript = await readFile(
      path.join(stagehandExtensionDistDir, "wake-service-worker.js"),
      "utf8",
    );
    const offscreenHtml = await readFile(
      path.join(stagehandExtensionDistDir, "offscreen/service-worker-heartbeat.html"),
      "utf8",
    );
    const offscreenScript = await readFile(
      path.join(stagehandExtensionDistDir, "offscreen/service-worker-heartbeat.js"),
      "utf8",
    );
    const runHostScript = await readFile(
      path.join(stagehandExtensionDistDir, "offscreen/run-host.js"),
      "utf8",
    );
    const runPageHtml = await readFile(
      path.join(stagehandExtensionDistDir, "sandbox/run.html"),
      "utf8",
    );
    const runPageScript = await readFile(
      path.join(stagehandExtensionDistDir, "sandbox/run.js"),
      "utf8",
    );

    expect(manifest).toMatchObject({
      manifest_version: 3,
      name: "Stagehand Runtime",
      version: expectedManifestVersion,
      minimum_chrome_version: "137",
      background: {
        service_worker: "service-worker.js",
        type: "module",
      },
      content_scripts: [
        {
          matches: ["<all_urls>"],
          js: ["content-script.js"],
          run_at: "document_start",
          all_frames: true,
          world: "ISOLATED",
          match_about_blank: true,
          match_origin_as_fallback: true,
        },
      ],
      options_page: "wake-service-worker.html",
    });
    expect(manifest.permissions).toEqual([
      "debugger",
      "offscreen",
      "scripting",
      "tabs",
      "declarativeNetRequest",
    ]);
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
    expect(serviceWorker).toContain("__stagehandReceiveFromHost");
    expect(serviceWorker).toContain("offscreen/service-worker-heartbeat.html");
    expect(serviceWorker).toContain("OFFSCREEN_DOCUMENT");
    expect(serviceWorker).toMatch(
      /if\(typeof chrome<(["'`])u\1\)\{let (\w+)=installServiceWorkerHeartbeat\(\);injectContentScriptIntoOpenTabs\(chrome\),startStagehandServiceWorker\(void 0,void 0,\2&&createOffscreenCallbackExecutor\(\{ensureDocument:\(\)=>\2\.ensure\(\),onConnect:chrome\.runtime\.onConnect\}\)\)\};?\s*$/u,
    );
    // Callback batches run in the sandboxed run page, never in the worker, and the worker
    // shares no chunk with the classic scripts the offscreen and sandbox pages load.
    expect(serviceWorker).not.toMatch(/^import\b/u);
    expect(manifest.sandbox).toEqual({ pages: ["sandbox/run.html"] });
    expect(manifest.content_security_policy).toEqual({
      sandbox: "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval'",
    });
    expect(runPageHtml).toContain('src="./run.js"');
    expect(runPageHtml).not.toContain('type="module"');
    expect(runPageScript).toContain("StagehandRunPagePort");
    expect(runPageScript).not.toMatch(/\bchrome\.(runtime|debugger|tabs|scripting)\b/u);
    expect(offscreenHtml).toContain('src="./run-host.js"');
    expect(runHostScript).toContain("StagehandRunHost");
    expect(runHostScript).toContain("sandbox/run.html");
    expect(contentScript).toContain("__stagehandExtensionWorld");
    expect(contentScript).toContain("stagehand.v4");
    expect(contentScript).toContain("installCursorOverlay");
    expect(contentScript).not.toContain("fillElementValue");
    expect(contentScript).not.toContain("__v3Cursor");
    expect(blankPage).toContain('src="content-script.js"');
    expect(wakeServiceWorkerHtml).toContain("wake-service-worker.js");
    expect(wakeServiceWorkerScript).toContain("stagehand_wake_service_worker");
    expect(offscreenHtml).toContain("service-worker-heartbeat.js");
    expect(offscreenScript).toContain("StagehandExtensionServiceWorkerHeartbeat");
    expect(serviceWorker).not.toContain("src/shims");
    expect(serviceWorker).toContain("new WebSocket");
    expect(serviceWorker).toMatch(/binaryType\s*=\s*["'`]arraybuffer["'`]/u);
    expect(serviceWorker).not.toContain("Node WebSocket transport is unavailable");
    expect(serviceWorker).not.toContain("__v3Cursor");
    expect(JSON.stringify(manifest)).not.toContain("stagehand-smoke-worker");
  });

  it("writes a ZIP containing the built extension", async () => {
    const archiveBytes = await readFile(stagehandExtensionArchive);
    const archive = unzipSync(archiveBytes);
    const builtFiles = await readBuiltExtensionFiles(stagehandExtensionDistDir);
    expect(Object.keys(archive).toSorted()).toEqual(Object.keys(builtFiles).toSorted());
    for (const [relativePath, contents] of Object.entries(builtFiles)) {
      expect(archive[relativePath], relativePath).toEqual(Uint8Array.from(contents));
    }
    expect(JSON.parse(new TextDecoder().decode(archive["manifest.json"]))).toMatchObject({
      manifest_version: 3,
      version: expectedManifestVersion,
    });

    const deterministicEntries: Zippable = {};
    for (const relativePath of Object.keys(builtFiles).toSorted()) {
      deterministicEntries[relativePath] = [
        builtFiles[relativePath]!,
        { attrs: 0o644 << 16, mtime: new Date(1980, 0, 1), os: 3 },
      ];
    }
    expect(sha256(archiveBytes)).toBe(sha256(zipSync(deterministicEntries, { level: 9 })));
  }, 30_000);

  it("stamps the build identity, the unstamped build's fingerprint, into the worker", async () => {
    const files = await readDirectoryFiles(stagehandExtensionDistDir);
    const buildId = new TextDecoder().decode(files.get("build-id.txt")).trim();
    const serviceWorker = new TextDecoder().decode(files.get("service-worker.js"));

    expect(buildId).toMatch(/^[0-9a-f]{64}$/u);
    expect(serviceWorker).toContain(buildId);
    expect(serviceWorker).not.toContain(STAGEHAND_EXTENSION_BUILD_ID);
    files.delete("build-id.txt");
    files.set(
      "service-worker.js",
      new TextEncoder().encode(serviceWorker.replaceAll(buildId, STAGEHAND_EXTENSION_BUILD_ID)),
    );
    expect(fingerprintFiles(files)).toBe(buildId);
  });

  it("records the build's versions and fingerprint next to the ZIP", async () => {
    const buildInfo = JSON.parse(
      await readFile(new URL("../artifacts/extension-build.json", import.meta.url), "utf8"),
    );
    expect(buildInfo).toEqual({
      extensionVersion: extensionPackageJson.version,
      protocolVersion: protocolPackageJson.version,
      fingerprint: fingerprintFiles(await readDirectoryFiles(stagehandExtensionDistDir)),
    });
  });
});

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readBuiltExtensionFiles(
  directory: string,
  relativeDirectory = "",
): Promise<Record<string, Uint8Array>> {
  const entries = await readdir(path.join(directory, relativeDirectory), { withFileTypes: true });
  const files: Record<string, Uint8Array> = {};

  for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, await readBuiltExtensionFiles(directory, relativePath));
    } else if (entry.isFile()) {
      files[relativePath.split(path.sep).join("/")] = await readFile(
        path.join(directory, relativePath),
      );
    }
  }

  return files;
}
