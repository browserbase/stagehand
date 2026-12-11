// The sandboxed run page. Listed under the manifest's `sandbox` key, so it has an opaque
// origin, no extension APIs, and a CSP without network access. The run host creates one page
// per run and removes it when the run ends, which also ends anything the run left behind.
import type { CallbackBatchFunction, CallbackRealmTransport } from "../callbackRealm.js";
import { runCallbackInRealm } from "../callbackRealm.js";
import { mousePointSchema } from "../callbackDrag.js";
import {
  RUN_PAGE_PORT_MESSAGE,
  deserializeError,
  serializeError,
  type RunCall,
  type RunHostToPageMessage,
  type RunPageMessage,
} from "./runMessages.js";

// Bundlers that keep function names wrap callbacks in `__name(...)`; the host defines the same
// helper when it evaluates a callback, so source compiled there also compiles here.
Object.defineProperty(globalThis, "__name", {
  value: (fn: unknown, name: string) => {
    try {
      Object.defineProperty(fn, "name", { value: name, configurable: true });
    } catch {}
    return fn;
  },
  configurable: true,
  writable: true,
});

let claimed = false;

window.addEventListener("message", (event) => {
  if (claimed || event.source !== window.parent) return;
  const port = event.ports[0];
  if ((event.data as { type?: unknown } | null)?.type !== RUN_PAGE_PORT_MESSAGE || !port) return;
  claimed = true;
  serve(port);
});

function serve(port: MessagePort): void {
  const post = (message: RunPageMessage) => port.postMessage(message);
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextCallId = 1;

  const call = (request: RunCall) =>
    new Promise<unknown>((resolve, reject) => {
      const callId = nextCallId++;
      pending.set(callId, { resolve, reject });
      post({ type: "call", callId, call: request });
    });

  const transport: CallbackRealmTransport = {
    request: (request) => call({ kind: "request", request }),
    evaluateWithShadowRoots: (pageId, functionSource) =>
      call({ kind: "evaluateWithShadowRoots", pageId, functionSource }),
    dispatchMouseEvent: async (...args) => {
      await call({ kind: "dispatchMouseEvent", args });
    },
    frameDragPoint: async (...args) =>
      mousePointSchema.nullable().parse(await call({ kind: "frameDragPoint", args })),
  };

  port.onmessage = (event: MessageEvent<RunHostToPageMessage>) => {
    const message = event.data;
    if (message.type === "reply") {
      const entry = pending.get(message.callId);
      if (!entry) return;
      pending.delete(message.callId);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(deserializeError(message.error));
      return;
    }
    if (message.type === "start") void start(message);
  };

  async function start(message: Extract<RunHostToPageMessage, { type: "start" }>): Promise<void> {
    try {
      // oxlint-disable-next-line no-eval -- This page exists to evaluate callback source in isolation.
      const callback = (0, eval)(`(${message.source})`) as unknown;
      if (typeof callback !== "function") {
        throw new TypeError("Stagehand callback batch source must evaluate to a function");
      }
      const result = await runCallbackInRealm({
        callback: callback as CallbackBatchFunction,
        input: message.input,
        options: message.options,
        transport,
        // The run host ends the run by removing this page; nothing here needs to cancel it.
        signal: new AbortController().signal,
      });
      post({ type: "done", ok: true, result });
    } catch (error) {
      post({ type: "done", ok: false, error: serializeError(error) });
    }
  }
}
