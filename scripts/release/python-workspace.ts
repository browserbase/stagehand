import { glob, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "smol-toml";

const stagehandRequirementPrefix = /^\s*stagehand(?=$|[\s[<>=!~;@(])/i;

export function pinStagehandDependency(dependency: string, version: string): string {
  const match = stagehandRequirementPrefix.exec(dependency);
  if (match === null) {
    return dependency;
  }

  let cursor = match[0].length;
  while (cursor < dependency.length && /\s/.test(dependency[cursor] ?? "")) {
    cursor++;
  }

  let extras = "";
  if (dependency[cursor] === "[") {
    const closeBracket = dependency.indexOf("]", cursor + 1);
    if (closeBracket === -1) {
      return dependency;
    }
    extras = dependency.slice(cursor, closeBracket + 1);
    cursor = closeBracket + 1;
    while (cursor < dependency.length && /\s/.test(dependency[cursor] ?? "")) {
      cursor++;
    }
  }

  let marker = "";
  if (dependency[cursor] === "@") {
    cursor++;
    while (cursor < dependency.length && /\s/.test(dependency[cursor] ?? "")) {
      cursor++;
    }
    while (cursor < dependency.length && !/[\s;]/.test(dependency[cursor] ?? "")) {
      cursor++;
    }
    while (cursor < dependency.length && /\s/.test(dependency[cursor] ?? "")) {
      cursor++;
    }
    if (dependency[cursor] === ";") {
      marker = dependency.slice(cursor).trimEnd();
    }
  } else {
    const markerIndex = dependency.indexOf(";", cursor);
    if (markerIndex !== -1) {
      marker = dependency.slice(markerIndex).trimEnd();
    }
  }

  return `stagehand${extras}==${version}${marker}`;
}

function memberGlobPattern(member: string): string {
  return path.posix.join(member.replace(/\/+$/, ""), "pyproject.toml");
}

export async function pinPythonWorkspaceSdkVersion(repositoryRoot: string, version: string) {
  const root = parse(await readFile(path.join(repositoryRoot, "pyproject.toml"), "utf8"));
  const workspace = (root.tool as { uv?: { workspace?: { members?: unknown; exclude?: unknown } } })
    ?.uv?.workspace;
  const members = workspace?.members;
  if (!Array.isArray(members) || !members.every((member) => typeof member === "string")) {
    throw new Error("Expected workspace members to be strings");
  }
  const exclude = workspace?.exclude;
  if (
    exclude !== undefined &&
    (!Array.isArray(exclude) || !exclude.every((pattern) => typeof pattern === "string"))
  ) {
    throw new Error("Expected workspace excludes to be strings");
  }

  const files = new Set<string>();
  for (const member of members) {
    for await (const file of glob(memberGlobPattern(member), { cwd: repositoryRoot })) {
      files.add(file);
    }
  }
  if (exclude !== undefined) {
    for (const pattern of exclude) {
      for await (const file of glob(memberGlobPattern(pattern), { cwd: repositoryRoot })) {
        files.delete(file);
      }
    }
  }

  for (const file of files) {
    const location = path.join(repositoryRoot, file);
    const document = parse(await readFile(location, "utf8"), { integersAsBigInt: false });
    const project = document.project as { dependencies?: unknown } | undefined;
    if (!Array.isArray(project?.dependencies)) continue;
    let changed = false;
    project.dependencies = project.dependencies.map((dependency) => {
      if (typeof dependency !== "string") return dependency;
      const pinned = pinStagehandDependency(dependency, version);
      if (pinned !== dependency) changed = true;
      return pinned;
    });
    if (changed) await writeFile(location, stringify(document));
  }
}
