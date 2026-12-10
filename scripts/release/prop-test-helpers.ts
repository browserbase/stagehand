import type * as fc from "fast-check";

export function fcParams(defaultSeed: number, defaultNumRuns = 200): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns !== undefined ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isSafeInteger(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultNumRuns;
  const unseeded = process.env.FC_UNSEEDED === "1";
  return unseeded ? { numRuns } : { numRuns, seed: defaultSeed };
}

export type SemverCore = {
  major: number;
  minor: number;
  patch: number;
};

export function formatSemverCore({ major, minor, patch }: SemverCore): string {
  return `${major}.${minor}.${patch}`;
}

export function compareSemverCore(left: SemverCore, right: SemverCore): number {
  if (left.major !== right.major) return Math.sign(left.major - right.major);
  if (left.minor !== right.minor) return Math.sign(left.minor - right.minor);
  return Math.sign(left.patch - right.patch);
}

type ParsedPep440 = {
  release: [number, number, number];
  pre: { tag: "a" | "b" | "rc"; num: number } | undefined;
  post: number | undefined;
  dev: number | undefined;
};

const pep440Pattern =
  /^(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:(?<preTag>a|b|rc)(?<preNum>0|[1-9]\d*))?(?:\.post(?<postNum>0|[1-9]\d*))?(?:\.dev(?<devNum>0|[1-9]\d*))?$/;

export function parsePep440(version: string): ParsedPep440 {
  const match = pep440Pattern.exec(version);
  if (!match?.groups) {
    throw new Error(`Invalid PEP 440 version: ${version}`);
  }
  const { major, minor, patch, preTag, preNum, postNum, devNum } = match.groups;
  return {
    release: [Number(major), Number(minor), Number(patch)],
    pre:
      preTag !== undefined && preNum !== undefined
        ? { tag: preTag as "a" | "b" | "rc", num: Number(preNum) }
        : undefined,
    post: postNum !== undefined ? Number(postNum) : undefined,
    dev: devNum !== undefined ? Number(devNum) : undefined,
  };
}

function pep440PreRank(tag: "a" | "b" | "rc"): number {
  switch (tag) {
    case "a":
      return 0;
    case "b":
      return 1;
    case "rc":
      return 2;
    default: {
      const exhaustive: never = tag;
      throw new Error(`Unknown pre tag: ${String(exhaustive)}`);
    }
  }
}

function pep440SortKey(v: ParsedPep440): number[] {
  // PEP 440 ordering within a release segment:
  //   X.Y.Z.devN < X.Y.ZaM.devN < X.Y.ZaM < X.Y.ZaM.postP.devN < X.Y.ZaM.postP
  //   < X.Y.ZbM < X.Y.ZrcM < X.Y.Z < X.Y.Z.postP.devN < X.Y.Z.postP
  const [major, minor, patch] = v.release;
  const isFinalDev = v.pre === undefined && v.post === undefined && v.dev !== undefined;
  const phase = isFinalDev ? 0 : v.pre !== undefined ? 1 : 2;
  const preRank = v.pre !== undefined ? pep440PreRank(v.pre.tag) : 0;
  const preNum = v.pre !== undefined ? v.pre.num : 0;
  const hasPost = v.post !== undefined ? 1 : 0;
  const postNum = v.post !== undefined ? v.post : 0;
  const isNotDev = v.dev === undefined ? 1 : 0;
  const devNum = v.dev !== undefined ? v.dev : 0;
  return [major, minor, patch, phase, preRank, preNum, hasPost, postNum, isNotDev, devNum];
}

export function comparePep440(left: string, right: string): number {
  const leftKey = pep440SortKey(parsePep440(left));
  const rightKey = pep440SortKey(parsePep440(right));
  for (let i = 0; i < leftKey.length; i++) {
    const diff = (leftKey[i] ?? 0) - (rightKey[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}
