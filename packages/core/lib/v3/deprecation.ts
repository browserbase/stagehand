import process from "process";

export const V3_DEPRECATION_WARNING_CODE = "STAGEHAND_V3_DEPRECATED";

let warned = false;

/**
 * Warns once per process. Node prints it to stderr, and `--no-deprecation`
 * silences it, so long-running servers that embed v3 can turn it off.
 */
export function warnV3Deprecated(): void {
  if (warned) return;
  warned = true;
  process.emitWarning(
    "Stagehand v3 is deprecated. Migrate to Stagehand v4: https://docs.stagehand.dev/v4/migrations/v3",
    { type: "DeprecationWarning", code: V3_DEPRECATION_WARNING_CODE },
  );
}
