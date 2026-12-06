import type { ProtocolIncompatibilityReason } from "@browserbasehq/stagehand-protocol/protocol-version";

export class TimeoutError extends Error {
  constructor(operation: string, timeout: number) {
    super(`${operation} timed out after ${timeout}ms`);
    this.name = "TimeoutError";
  }
}

export class StagehandProtocolCompatibilityError extends Error {
  constructor(readonly reason: ProtocolIncompatibilityReason) {
    super(`Incompatible Stagehand protocol (${reason})`);
    this.name = "StagehandProtocolCompatibilityError";
  }
}

export class DuplicatePageEventSubscriptionError extends Error {
  constructor() {
    super("A page event subscription with this identifier already exists");
    this.name = "DuplicatePageEventSubscriptionError";
  }
}

export class ShadowRootEvaluationError extends Error {
  constructor() {
    super("Shadow-root evaluation failed");
    this.name = "ShadowRootEvaluationError";
  }
}

/**
 * `phase` says whether role matching failed while resolving matches, before
 * the page function ran ("resolve"), or while calling it ("invoke"). Only a
 * resolve failure is safe to retry: the page function may already have acted.
 */
export class RoleMatchEvaluationError extends Error {
  readonly phase: "resolve" | "invoke";

  constructor(detail: string, options: ErrorOptions & { phase?: "resolve" | "invoke" } = {}) {
    super(`Role matching failed: ${detail}`, options);
    this.name = "RoleMatchEvaluationError";
    this.phase = options.phase ?? "resolve";
  }
}

export class ShadowRootEvaluationUnavailableError extends Error {
  constructor() {
    super("Shadow-root evaluation is unavailable");
    this.name = "ShadowRootEvaluationUnavailableError";
  }
}
