import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RUN_PAGE_PORT_MESSAGE,
  type RunHostToPageMessage,
  type RunPageMessage,
} from "../sandbox/runMessages.js";

// Loads the sandboxed run page against a fake window. The host's side of the run speaks over a
// real MessageChannel, so the port handshake, the call/reply loop, and completion are exercised
// as the run host drives them.

type MessageListener = (event: { source: unknown; data: unknown; ports: MessagePort[] }) => void;

let listeners: MessageListener[];
let parent: object;
const openPorts: MessagePort[] = [];

beforeEach(async () => {
  vi.resetModules();
  listeners = [];
  parent = {};
  vi.stubGlobal("window", {
    parent,
    addEventListener: (type: string, listener: MessageListener) => {
      if (type === "message") listeners.push(listener);
    },
  });
  await import("../sandbox/run.js");
});

afterEach(() => {
  for (const port of openPorts.splice(0)) port.close();
  vi.unstubAllGlobals();
});

/** Hands the page a fresh port as the run host does, and returns the host's end. */
function handPort({ source = parent, data = { type: RUN_PAGE_PORT_MESSAGE } as unknown } = {}) {
  const { port1, port2 } = new MessageChannel();
  openPorts.push(port1, port2);
  for (const listener of listeners) listener({ source, data, ports: [port2] });
  return port1;
}

function messages(port: MessagePort) {
  const received: RunPageMessage[] = [];
  const waiters: Array<() => void> = [];
  port.onmessage = (event) => {
    received.push(event.data as RunPageMessage);
    waiters.splice(0).forEach((wake) => wake());
  };
  return {
    async next(): Promise<RunPageMessage> {
      while (received.length === 0) await new Promise<void>((wake) => waiters.push(wake));
      return received.shift()!;
    },
  };
}

/** Answers the run's first call, for the active page, as the worker's bridge would. */
async function answerActivePage(port: MessagePort, fromPage: ReturnType<typeof messages>) {
  const first = await fromPage.next();
  expect(first).toMatchObject({
    type: "call",
    call: { kind: "request", request: { method: "context.active_page" } },
  });
  const { callId } = first as Extract<RunPageMessage, { type: "call" }>;
  port.postMessage({
    type: "reply",
    callId,
    ok: true,
    value: { page_id: "page-1", url: "about:blank" },
  } satisfies RunHostToPageMessage);
}

function start(port: MessagePort, source: string, input: unknown = null) {
  port.postMessage({
    type: "start",
    source,
    input,
    options: { timeout: 1_000 },
  } satisfies RunHostToPageMessage);
}

describe("sandboxed run page", () => {
  it("evaluates the callback source with its input and reports the result", async () => {
    const port = handPort();
    const fromPage = messages(port);
    start(port, "async (_stagehand, input) => input.a + 1", { a: 1 });
    await answerActivePage(port, fromPage);
    await expect(fromPage.next()).resolves.toMatchObject({
      type: "done",
      ok: true,
      result: { value: 2 },
    });
  });

  it("serves the callback's calls through the host and resumes it with the reply", async () => {
    const port = handPort();
    const fromPage = messages(port);
    start(port, "async (stagehand) => stagehand.evaluateWithShadowRoots('page-1', 'r => r')");
    await answerActivePage(port, fromPage);
    const call = await fromPage.next();
    expect(call).toEqual({
      type: "call",
      callId: 2,
      call: { kind: "evaluateWithShadowRoots", pageId: "page-1", functionSource: "r => r" },
    });
    port.postMessage({ type: "reply", callId: 2, ok: true, value: 3 });
    await expect(fromPage.next()).resolves.toMatchObject({
      type: "done",
      ok: true,
      result: { value: 3 },
    });
  });

  it("sends role-match evaluation to the host with its queries", async () => {
    const port = handPort();
    const fromPage = messages(port);
    start(
      port,
      `async (stagehand) =>
        stagehand.evaluateWithRoleMatches("page-1", [{ role: "button", name: "Save" }], "(r, m) => m")`,
    );
    await answerActivePage(port, fromPage);
    const call = await fromPage.next();
    expect(call).toEqual({
      type: "call",
      callId: 2,
      call: {
        kind: "evaluateWithRoleMatches",
        pageId: "page-1",
        queries: [{ role: "button", name: "Save" }],
        functionSource: "(r, m) => m",
      },
    });
    port.postMessage({ type: "reply", callId: 2, ok: true, value: { count: 1 } });
    await expect(fromPage.next()).resolves.toMatchObject({
      type: "done",
      ok: true,
      result: { value: { count: 1 } },
    });
  });

  it("keeps a role-match failure's phase inside the callback", async () => {
    const port = handPort();
    const fromPage = messages(port);
    start(
      port,
      `async (stagehand) => {
        try {
          await stagehand.evaluateWithRoleMatches("page-1", [{ role: "button" }], "() => 1");
        } catch (error) {
          return error.name + ":" + error.phase;
        }
      }`,
    );
    await answerActivePage(port, fromPage);
    await fromPage.next();
    port.postMessage({
      type: "reply",
      callId: 2,
      ok: false,
      error: { name: "RoleMatchEvaluationError", message: "lost", phase: "resolve" },
    });
    await expect(fromPage.next()).resolves.toMatchObject({
      ok: true,
      result: { value: "RoleMatchEvaluationError:resolve" },
    });
  });

  it("throws a rejected call's error inside the callback", async () => {
    const port = handPort();
    const fromPage = messages(port);
    start(
      port,
      `async (stagehand) => {
        try {
          await stagehand.evaluateWithShadowRoots("page-1", "r => r");
        } catch (error) {
          return error.name + ": " + error.message;
        }
      }`,
    );
    await answerActivePage(port, fromPage);
    await fromPage.next();
    port.postMessage({
      type: "reply",
      callId: 2,
      ok: false,
      error: { name: "TypeError", message: "page.evaluate is not available" },
    });
    await expect(fromPage.next()).resolves.toMatchObject({
      ok: true,
      result: { value: "TypeError: page.evaluate is not available" },
    });
  });

  it.each([
    ["source that is not a function", "42", "TypeError", "must evaluate to a function", false],
    ["source that does not parse", "async () => {", "SyntaxError", "", false],
    [
      "a callback that throws",
      "async () => { throw new RangeError('boom') }",
      "RangeError",
      "boom",
      true,
    ],
  ])("reports %s as a failed run", async (_case, source, name, message, runs) => {
    const port = handPort();
    const fromPage = messages(port);
    start(port, source);
    if (runs) await answerActivePage(port, fromPage);
    const done = await fromPage.next();
    expect(done).toMatchObject({ type: "done", ok: false, error: { name } });
    expect(done.type === "done" && !done.ok && done.error.message).toContain(message);
  });

  it("accepts only the first port, and only from its parent", async () => {
    const stranger = handPort({ source: {} });
    const wrongType = handPort({ data: { type: "something-else" } });
    const port = handPort();
    const late = handPort();
    for (const ignored of [stranger, wrongType, late]) {
      const fromIgnored = messages(ignored);
      start(ignored, "async () => 'hijacked'");
      const outcome = await Promise.race([
        fromIgnored.next(),
        new Promise((resolve) => setTimeout(() => resolve("ignored"), 20)),
      ]);
      expect(outcome).toBe("ignored");
    }
    const fromPage = messages(port);
    start(port, "async () => 'owner'");
    await answerActivePage(port, fromPage);
    await expect(fromPage.next()).resolves.toMatchObject({ ok: true, result: { value: "owner" } });
  });
});
