import fc from "fast-check";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { fcParams } from "./prop-test-helpers.ts";
import { shouldPublishPython } from "./python-publish-status.ts";
import { pinPythonWorkspaceSdkVersion, pinStagehandDependency } from "./python-workspace.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const pep440VersionArb = fc
  .tuple(
    fc.nat({ max: 99 }),
    fc.nat({ max: 99 }),
    fc.nat({ max: 99 }),
    fc.constantFrom("", "a0.dev1", "a0.dev42", ".dev0+gabc123", "rc1"),
  )
  .map(([maj, min, pat, suf]) => `${maj}.${min}.${pat}${suf}`);

const stagehandCaseArb = fc.constantFrom("stagehand", "Stagehand", "STAGEHAND", "StAgEhAnD");
const extrasArb = fc.oneof(
  fc.constant(""),
  fc
    .array(fc.constantFrom("dev", "browser", "cli", "otel", "extra-1"), {
      minLength: 1,
      maxLength: 3,
    })
    .map((items) => `[${items.join(", ")}]`),
);
const versionSpecArb = fc.constantFrom(
  "",
  ">=4.0.0,<5",
  " == 4.3.0",
  "~=4.2",
  "!=4.1.0,>=4.0",
  "(>=4.0.0,<5)",
  " @ https://example.com/stagehand-4.0.0-py3-none-any.whl",
  " @ https://host/file;param=x",
  " @ https://host/archive.whl;a=1;b=2",
);
const markerArb = fc.constantFrom(
  "",
  '; python_version >= "3.11"',
  '; sys_platform == "linux"',
  '; os_name != "nt" and python_version >= "3.12"',
);

function buildStagehandDependency(
  leadingWs: string,
  pkgName: string,
  extras: string,
  spec: string,
  marker: string,
): string {
  // PEP 508 requires whitespace before a marker on direct-reference (`@ url`) requirements.
  const markerSep = spec.trimStart().startsWith("@") && marker !== "" ? " " : "";
  return `${leadingWs}${pkgName}${extras}${spec}${markerSep}${marker}`;
}

const unrelatedPackageArb = fc.constantFrom(
  "stagehand-middleware>=0.1.0",
  "stagehand_extra>=1.0",
  "stagehand.plugin==0.2.0",
  "my-stagehand>=4.0",
  "httpx>=0.23,<1",
  "pydantic[email]>=2.12,<3",
  'browserbase>=1.15; python_version >= "3.11"',
);

describe("python-workspace.ts properties", () => {
  it("pins stagehand dependencies while preserving extras and environment markers", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("", " ", "  "),
        stagehandCaseArb,
        extrasArb,
        versionSpecArb,
        markerArb,
        pep440VersionArb,
        (leadingWs, pkgName, extras, spec, marker, version) => {
          const dep = buildStagehandDependency(leadingWs, pkgName, extras, spec, marker);
          const pinned = pinStagehandDependency(dep, version);
          expect(pinned).toBe(`stagehand${extras}==${version}${marker}`);
        },
      ),
      fcParams(5201),
    );
  });

  it("never modifies unrelated packages including stagehand-* prefix collisions", () => {
    fc.assert(
      fc.property(unrelatedPackageArb, pep440VersionArb, (dep, version) => {
        expect(pinStagehandDependency(dep, version)).toBe(dep);
      }),
      fcParams(5202),
    );
  });

  it("is idempotent and confluent across repeated pinning", () => {
    fc.assert(
      fc.property(
        stagehandCaseArb,
        extrasArb,
        versionSpecArb,
        markerArb,
        pep440VersionArb,
        pep440VersionArb,
        (pkgName, extras, spec, marker, v1, v2) => {
          const dep = buildStagehandDependency("", pkgName, extras, spec, marker);
          const once = pinStagehandDependency(dep, v1);
          expect(pinStagehandDependency(once, v1)).toBe(once);
          expect(pinStagehandDependency(once, v2)).toBe(pinStagehandDependency(dep, v2));
        },
      ),
      fcParams(5203),
    );
  });

  it("does not mistake semicolons inside direct-reference URLs for environment markers", () => {
    const semicolonUrlArb = fc.constantFrom(
      "https://host/file;param=x",
      "https://example.com/pkg;foo=bar;baz=qux/stagehand-4.0.0-py3-none-any.whl",
      "git+https://host/repo.git@main;ref=1",
    );

    fc.assert(
      fc.property(
        stagehandCaseArb,
        extrasArb,
        semicolonUrlArb,
        fc.constantFrom(" ", "  ", "\t"),
        markerArb,
        pep440VersionArb,
        (pkgName, extras, url, markerWs, marker, version) => {
          const withoutMarker = `${pkgName}${extras} @ ${url}`;
          expect(pinStagehandDependency(withoutMarker, version)).toBe(
            `stagehand${extras}==${version}`,
          );

          if (marker !== "") {
            const withMarker = `${pkgName}${extras} @ ${url}${markerWs}${marker}`;
            expect(pinStagehandDependency(withMarker, version)).toBe(
              `stagehand${extras}==${version}${marker}`,
            );
          }
        },
      ),
      fcParams(5207),
    );
  });

  it("pins included workspace members while leaving excluded members and unrelated files untouched", async () => {
    await fc.assert(
      fc.asyncProperty(
        pep440VersionArb,
        extrasArb,
        markerArb,
        fc.boolean(),
        async (version, extras, marker, trailingSlash) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-py-ws-"));
          tempDirs.push(root);
          const memberGlob = trailingSlash ? "packages/*/" : "packages/*";
          const rootToml = `[tool.uv.workspace]\nmembers = ["${memberGlob}"]\nexclude = ["packages/excluded"]\n`;
          await writeFile(path.join(root, "pyproject.toml"), rootToml);

          for (const dir of ["included", "excluded", "unrelated"]) {
            await mkdir(path.join(root, "packages", dir), { recursive: true });
          }

          const includedDep = `stagehand${extras}>=4.0.0,<5${marker}`;
          const excludedToml = `[project]\nname = "excluded"\ndependencies = [${JSON.stringify(includedDep)}]\n`;
          const unrelatedToml = `[project]\nname = "unrelated"\ndependencies = ["stagehand-middleware>=0.1", "httpx<1"]\n`;

          await writeFile(
            path.join(root, "packages/included/pyproject.toml"),
            `[project]\nname = "included"\ndependencies = [${JSON.stringify(includedDep)}, "stagehand-middleware>=0.1"]\n`,
          );
          await writeFile(path.join(root, "packages/excluded/pyproject.toml"), excludedToml);
          await writeFile(path.join(root, "packages/unrelated/pyproject.toml"), unrelatedToml);

          await pinPythonWorkspaceSdkVersion(root, version);

          const includedParsed = parse(
            await readFile(path.join(root, "packages/included/pyproject.toml"), "utf8"),
          ) as { project: { dependencies: string[] } };
          expect(includedParsed.project.dependencies).toEqual([
            `stagehand${extras}==${version}${marker}`,
            "stagehand-middleware>=0.1",
          ]);
          expect(await readFile(path.join(root, "packages/excluded/pyproject.toml"), "utf8")).toBe(
            excludedToml,
          );
          expect(await readFile(path.join(root, "packages/unrelated/pyproject.toml"), "utf8")).toBe(
            unrelatedToml,
          );
          expect(await readFile(path.join(root, "pyproject.toml"), "utf8")).toBe(rootToml);
        },
      ),
      fcParams(5204, 25),
    );
  });
});

describe("python-publish-status.ts properties", () => {
  it("classifies every HTTP status code deterministically and URL-encodes the version", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          pep440VersionArb,
          fc.constantFrom("4.1.0+local", "4.1.0/../../other", "4.1.0?foo=1#bar", "4.1.0%20beta"),
        ),
        fc.integer({ min: 100, max: 599 }),
        fc.boolean(),
        async (version, status, hasBrowseChangeset) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-py-status-"));
          tempDirs.push(root);
          await mkdir(path.join(root, ".changeset"), { recursive: true });
          await mkdir(path.join(root, "packages/sdk-python"), { recursive: true });
          await writeFile(
            path.join(root, "packages/sdk-python/pyproject.toml"),
            `[project]\nversion = ${JSON.stringify(version)}\n`,
          );
          if (hasBrowseChangeset) {
            await writeFile(
              path.join(root, ".changeset/browse.md"),
              '---\n"browse": minor\n---\nCLI note\n',
            );
          }

          let seenUrl: string | undefined;
          const ok = status >= 200 && status <= 299;
          const call = shouldPublishPython({
            repositoryRoot: root,
            fetchStatus: async (url) => {
              seenUrl = url;
              return { ok, status };
            },
          });

          if (status === 404) {
            await expect(call).resolves.toBe(true);
          } else if (ok) {
            await expect(call).resolves.toBe(false);
          } else {
            await expect(call).rejects.toThrow(`PyPI returned ${status}`);
          }

          expect(seenUrl).toBe(
            `https://pypi.org/pypi/stagehand/${encodeURIComponent(version)}/json`,
          );
        },
      ),
      fcParams(5205, 40),
    );
  });

  it("never queries PyPI when any SDK changeset is pending", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "@browserbasehq/stagehand",
          "@browserbasehq/stagehand-python",
          "@browserbasehq/stagehand-protocol",
          "@browserbasehq/stagehand-extension",
          "@browserbasehq/eve",
        ),
        fc.constantFrom("major", "minor", "patch"),
        async (sdkPkg, bump) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "fv-py-status-sdk-"));
          tempDirs.push(root);
          await mkdir(path.join(root, ".changeset"), { recursive: true });
          await mkdir(path.join(root, "packages/sdk-python"), { recursive: true });
          await writeFile(
            path.join(root, "packages/sdk-python/pyproject.toml"),
            '[project]\nversion = "4.1.0"\n',
          );
          await writeFile(
            path.join(root, ".changeset/sdk.md"),
            `---\n"${sdkPkg}": ${bump}\n---\nPending SDK change\n`,
          );

          let called = false;
          const result = await shouldPublishPython({
            repositoryRoot: root,
            fetchStatus: async () => {
              called = true;
              return { ok: false, status: 404 };
            },
          });
          expect(result).toBe(false);
          expect(called).toBe(false);
        },
      ),
      fcParams(5206, 20),
    );
  });
});
