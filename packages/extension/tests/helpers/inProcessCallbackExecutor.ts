// Runs callback batches in the test's own realm, through the real service-worker bridge.
// Production runs them in a sandboxed run page; this skips only the postMessage hops so unit
// tests can exercise the realm runner and the bridge without a browser.
import type { CallbackBatchExecutor } from "../../callbackBatch.js";
import { runCallbackInRealm, type CallbackBatchFunction } from "../../callbackRealm.js";

export const inProcessCallbackExecutor: CallbackBatchExecutor = async (job, attachments) => {
  if (typeof attachments?.callback !== "function") {
    throw new TypeError(
      "Stagehand callback batch request is missing its runtime callback attachment",
    );
  }
  return await runCallbackInRealm({
    callback: attachments.callback as CallbackBatchFunction,
    input: job.input,
    options: job.options,
    transport: job.bridge,
    signal: job.signal,
  });
};
