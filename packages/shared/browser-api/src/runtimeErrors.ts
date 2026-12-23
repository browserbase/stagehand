import { JSONRPCErrorCodes } from "@browserbasehq/stagehand-protocol/json-rpc/schemas";

type RuntimeRejection = { code: number; data?: unknown };

function runtimeRejection(error: unknown): RuntimeRejection | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return undefined;
  return typeof cause.code === "number" ? (cause as RuntimeRejection) : undefined;
}

function issuesReject(issues: unknown, param: string): boolean {
  if (!Array.isArray(issues)) return false;
  return issues.some((issue: unknown) => {
    if (typeof issue !== "object" || issue === null) return false;
    const { path, errors } = issue as { path?: unknown; errors?: unknown };
    if (
      Array.isArray(path) &&
      path.length >= 2 &&
      path.at(-2) === "params" &&
      path.at(-1) === param
    ) {
      return true;
    }
    return Array.isArray(errors) && errors.some((branch) => issuesReject(branch, param));
  });
}

/**
 * Reports whether the runtime rejected a request because it predates this SDK:
 * it does not know the method, or its schema rejected `rejectedParam`. The SDK
 * validates params against its own protocol schema before sending, so a
 * runtime schema rejection of that param means the runtime's protocol is older.
 */
export function isOlderRuntimeRejection(error: unknown, rejectedParam?: string): boolean {
  const rejection = runtimeRejection(error);
  if (!rejection) return false;
  if (rejection.code === JSONRPCErrorCodes.methodNotFound) return true;
  if (rejection.code !== JSONRPCErrorCodes.invalidParams || rejectedParam === undefined) {
    return false;
  }
  const data = rejection.data;
  return (
    typeof data === "object" &&
    data !== null &&
    issuesReject((data as { issues?: unknown }).issues, rejectedParam)
  );
}

export function olderRuntimeError(operation: string, error: unknown): Error {
  return new Error(
    `${operation} is unavailable because the connected Stagehand extension is older than this SDK`,
    { cause: { code: runtimeRejection(error)?.code } },
  );
}
