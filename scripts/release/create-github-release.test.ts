import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  changelogSection,
  createGithubRelease,
  releaseTarget,
  type CommandResult,
} from "./create-github-release.ts";

const rootChangelog = `# Stagehand

Introduction.

## TypeScript SDK 4.6.0

### Patch Changes

- Fix the TypeScript SDK.

## Python SDK 4.6.0

### Patch Changes

- Fix the Python SDK.

## TypeScript SDK 4.5.0

- Older.
`;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
  const repositoryRoot = await mkdtemp(path.join(os.tmpdir(), "github-release-"));
  cleanup.push(() => rm(repositoryRoot, { recursive: true, force: true }));
  await mkdir(path.join(repositoryRoot, "packages/cli"), { recursive: true });
  await writeFile(path.join(repositoryRoot, "CHANGELOG.md"), rootChangelog);
  await writeFile(
    path.join(repositoryRoot, "packages/cli/CHANGELOG.md"),
    "# browse\n\n## 0.12.1\n\n- Fix Browse.\n\n## 0.12.0\n\n- Older.\n",
  );
  return repositoryRoot;
}

function recorder(view: CommandResult, create: CommandResult = { status: 0, stderr: "" }) {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const run = (_command: string, args: string[], input?: string) => {
    calls.push({ args, input });
    return args[0] === "api" ? view : create;
  };
  return { calls, run };
}

const notFound = { status: 1, stderr: "gh: Not Found (HTTP 404)\n" };

describe("releaseTarget", () => {
  it("maps each released package to its changelog section", () => {
    expect(releaseTarget("@browserbasehq/stagehand@4.6.0")).toEqual({
      changelog: "CHANGELOG.md",
      heading: "TypeScript SDK 4.6.0",
      latest: true,
    });
    expect(releaseTarget("stagehand-python@4.6.0")).toEqual({
      changelog: "CHANGELOG.md",
      heading: "Python SDK 4.6.0",
      latest: false,
    });
    expect(releaseTarget("browse@0.12.1")).toEqual({
      changelog: "packages/cli/CHANGELOG.md",
      heading: "0.12.1",
      latest: false,
    });
  });

  it("rejects other packages and prerelease versions", () => {
    for (const tag of [
      "@browserbasehq/eve@0.3.0",
      "stagehand-python@4.6.0a0.dev1787",
      "browse@0.12.1-alpha-abc",
      "@browserbasehq/stagehand@",
    ]) {
      expect(() => releaseTarget(tag)).toThrow(`No GitHub release is configured for ${tag}`);
    }
  });
});

describe("changelogSection", () => {
  it("returns one section without its heading", () => {
    expect(changelogSection(rootChangelog, "TypeScript SDK 4.6.0")).toBe(
      "### Patch Changes\n\n- Fix the TypeScript SDK.",
    );
    expect(changelogSection(rootChangelog, "TypeScript SDK 4.5.0")).toBe("- Older.");
  });

  it("rejects a missing or empty section", () => {
    expect(() => changelogSection(rootChangelog, "TypeScript SDK 4.7.0")).toThrow(
      'The changelog has no "TypeScript SDK 4.7.0" section',
    );
    expect(() => changelogSection("## 1.0.0\n\n## 0.9.0\n", "1.0.0")).toThrow(
      'The changelog "1.0.0" section is empty',
    );
  });
});

describe("createGithubRelease", () => {
  it("creates the latest release for the TypeScript SDK", async () => {
    const { calls, run } = recorder(notFound);
    await expect(
      createGithubRelease("@browserbasehq/stagehand@4.6.0", await fixture(), run),
    ).resolves.toBe("created");
    expect(calls[1]).toEqual({
      args: [
        "release",
        "create",
        "@browserbasehq/stagehand@4.6.0",
        "--verify-tag",
        "--title",
        "@browserbasehq/stagehand@4.6.0",
        "--notes-file",
        "-",
        "--latest=true",
      ],
      input: "### Patch Changes\n\n- Fix the TypeScript SDK.",
    });
  });

  it("does not mark Python or Browse releases as latest", async () => {
    const repositoryRoot = await fixture();
    for (const [tag, notes] of [
      ["stagehand-python@4.6.0", "### Patch Changes\n\n- Fix the Python SDK."],
      ["browse@0.12.1", "- Fix Browse."],
    ]) {
      const { calls, run } = recorder(notFound);
      await createGithubRelease(tag, repositoryRoot, run);
      expect(calls[1].args.at(-1)).toBe("--latest=false");
      expect(calls[1].input).toBe(notes);
    }
  });

  it("leaves an existing release alone", async () => {
    const { calls, run } = recorder({ status: 0, stderr: "" });
    await expect(createGithubRelease("browse@0.12.1", await fixture(), run)).resolves.toBe(
      "existing",
    );
    expect(calls).toEqual([
      {
        args: ["api", "--silent", "repos/{owner}/{repo}/releases/tags/browse@0.12.1"],
        input: undefined,
      },
    ]);
  });

  it("fails when the existing release cannot be checked", async () => {
    const { calls, run } = recorder({ status: 1, stderr: "gh: Bad Gateway (HTTP 502)\n" });
    await expect(createGithubRelease("browse@0.12.1", await fixture(), run)).rejects.toThrow(
      "Could not check for an existing browse@0.12.1 release: gh: Bad Gateway (HTTP 502)",
    );
    expect(calls).toHaveLength(1);
  });

  it("fails when the release cannot be created", async () => {
    const { run } = recorder(notFound, { status: 1, stderr: "tag browse@0.12.1 doesn't exist\n" });
    await expect(createGithubRelease("browse@0.12.1", await fixture(), run)).rejects.toThrow(
      "Could not create the browse@0.12.1 release: tag browse@0.12.1 doesn't exist",
    );
  });

  it("fails before calling GitHub when the changelog has no section", async () => {
    const { calls, run } = recorder(notFound);
    await expect(
      createGithubRelease("@browserbasehq/stagehand@4.7.0", await fixture(), run),
    ).rejects.toThrow('The changelog has no "TypeScript SDK 4.7.0" section');
    expect(calls).toHaveLength(0);
  });
});
