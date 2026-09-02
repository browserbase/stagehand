export type AsyncCloser = {
  close(): Promise<unknown>;
};

export const SHUTDOWN_GRACE_MS = 5_000;

/**
 * Closes every resource concurrently and reports whether all of them settled
 * within the grace window. A browser that refuses to exit must not hold the
 * process open, so the deadline resolves `false` rather than rejecting.
 */
export async function closeAll(
  resources: readonly AsyncCloser[],
  timeoutMs = SHUTDOWN_GRACE_MS,
): Promise<boolean> {
  let timeout: NodeJS.Timeout | undefined;
  const cleanup = Promise.allSettled(
    resources.map((resource) => Promise.resolve().then(() => resource.close())),
  ).then((results) => results.every((result) => result.status === "fulfilled"));
  const deadline = new Promise<boolean>((resolve) => {
    timeout = setTimeout(() => resolve(false), timeoutMs);
    timeout.unref();
  });

  try {
    return await Promise.race([cleanup, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
