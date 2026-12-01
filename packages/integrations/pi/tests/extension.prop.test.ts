import type * as StagehandModule from "@browserbasehq/stagehand";
import type * as FacadeModule from "@browserbasehq/stagehand-integrations/facade";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FACADE_AGENT_INSTRUCTIONS,
  FACADE_TOOLS,
} from "@browserbasehq/stagehand-integrations/facade";

type MockBrowser = {
  id: number;
  connected: boolean;
  closed: boolean;
  closeCalls: number;
  close: () => Promise<void>;
};

type MockStagehand = {
  id: number;
  closed: boolean;
  closeCalls: number;
  close: () => Promise<void>;
};

const mockState = vi.hoisted(() => ({
  nextId: 1,
  browsers: [] as MockBrowser[],
  stagehands: [] as MockStagehand[],
  launchDelayMs: 0,
  launchShouldFail: false,
  createShouldFail: false,
  onLaunchStart: undefined as (() => Promise<void> | void) | undefined,
  onCreateStart: undefined as (() => void) | undefined,
  onBrowserClose: undefined as ((browser: MockBrowser) => Promise<void> | void) | undefined,
  onSnapshot: undefined as ((input: unknown) => Promise<void> | void) | undefined,
  runCalls: [] as Array<{ kind: "code"; code: string } | { kind: "actions"; actions: unknown[] }>,
  snapshotCalls: [] as unknown[],
  screenshotCalls: [] as unknown[],
}));

vi.mock("@browserbasehq/stagehand", async (importOriginal) => {
  const actual = await importOriginal<typeof StagehandModule>();
  return {
    ...actual,
    localBrowser: {
      launch: vi.fn(async () => {
        await mockState.onLaunchStart?.();
        if (mockState.launchDelayMs > 0) {
          await new Promise((r) => setTimeout(r, mockState.launchDelayMs));
        }
        if (mockState.launchShouldFail) {
          throw new Error("simulated browser launch failure");
        }
        const id = mockState.nextId++;
        const browser: MockBrowser = {
          id,
          connected: true,
          closed: false,
          closeCalls: 0,
          async close() {
            browser.closeCalls += 1;
            await mockState.onBrowserClose?.(browser);
            browser.connected = false;
            browser.closed = true;
          },
        };
        mockState.browsers.push(browser);
        return browser;
      }),
    },
    browserbase: {
      launch: vi.fn(async () => {
        throw new Error("unexpected browserbase launch");
      }),
    },
    Stagehand: {
      create: vi.fn(async ({ browser }: { browser: MockBrowser }) => {
        mockState.onCreateStart?.();
        if (mockState.createShouldFail) {
          throw new Error("simulated Stagehand.create failure");
        }
        const sh: MockStagehand = {
          id: browser.id,
          closed: false,
          closeCalls: 0,
          async close() {
            sh.closeCalls += 1;
            sh.closed = true;
          },
        };
        mockState.stagehands.push(sh);
        return sh;
      }),
    },
  };
});

vi.mock("@browserbasehq/stagehand-integrations/facade", async (importOriginal) => {
  const actual = await importOriginal<typeof FacadeModule>();
  class MockStagehandFacadeTools {
    async run(code: string) {
      mockState.runCalls.push({ kind: "code", code });
      return { ok: true, code };
    }
    async runActions(actions: unknown[]) {
      mockState.runCalls.push({ kind: "actions", actions });
      return { ok: true, count: actions.length };
    }
    async snapshot(input?: unknown) {
      mockState.snapshotCalls.push(input);
      await mockState.onSnapshot?.(input);
      return "[1-1] RootWebArea";
    }
    async screenshot(input?: unknown) {
      mockState.screenshotCalls.push(input);
      const mimeType =
        (input as { type?: string } | undefined)?.type === "jpeg" ? "image/jpeg" : "image/png";
      return { data: "iVBORw0KGgo=", mimeType };
    }
  }
  return {
    ...actual,
    StagehandFacadeTools: MockStagehandFacadeTools,
  };
});

import stagehandExtension from "../extensions/stagehand.js";

const DEFAULT_SEED = 20261204;

function fcParams(defaultRuns = 80): fc.Parameters<unknown> {
  const rawRuns = process.env.FC_NUM_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  return process.env.FC_UNSEEDED === "1" ? { numRuns } : { numRuns, seed: DEFAULT_SEED };
}

type RegisteredTool = {
  name: string;
  description: string;
  promptGuidelines?: string[];
  executionMode?: string;
  execute: (
    toolCallId: string,
    params: unknown,
  ) => Promise<{ content: unknown[]; details: unknown }>;
};

function setupExtension() {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, Array<() => Promise<void>>>();
  const fakePi = {
    registerTool: (tool: RegisteredTool) => {
      tools.set(tool.name, tool);
    },
    on: (event: string, handler: () => Promise<void>) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
  stagehandExtension(fakePi as never);
  return {
    tools,
    shutdown: async () => {
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h();
      }
    },
  };
}

function resetMocks() {
  mockState.nextId = 1;
  mockState.browsers.length = 0;
  mockState.stagehands.length = 0;
  mockState.launchDelayMs = 0;
  mockState.launchShouldFail = false;
  mockState.createShouldFail = false;
  mockState.onLaunchStart = undefined;
  mockState.onCreateStart = undefined;
  mockState.onBrowserClose = undefined;
  mockState.onSnapshot = undefined;
  mockState.runCalls.length = 0;
  mockState.snapshotCalls.length = 0;
  mockState.screenshotCalls.length = 0;
  process.env.STAGEHAND_BROWSER = "local";
}

describe("pi stagehand extension formal properties", () => {
  beforeEach(resetMocks);
  afterEach(() => {
    delete process.env.STAGEHAND_BROWSER;
  });

  it("registers the canonical contract with sequential executionMode and zero eager launches", () => {
    const { tools } = setupExtension();
    expect([...tools.keys()].sort()).toEqual(FACADE_TOOLS.map((t) => t.name).sort());
    for (const contractTool of FACADE_TOOLS) {
      const reg = tools.get(contractTool.name);
      expect(reg?.description).toBe(contractTool.description);
      expect(reg?.executionMode).toBe("sequential");
    }
    expect(tools.get("run")?.promptGuidelines).toEqual([FACADE_AGENT_INSTRUCTIONS]);
    expect(mockState.browsers).toHaveLength(0);
  });

  it("rejects invalid run/snapshot/screenshot arguments BEFORE launching a browser", async () => {
    const { tools } = setupExtension();
    const invalidRunArb = fc.oneof(
      fc.constant({}),
      fc.constant({ code: "" }),
      fc.constant({ actions: [] }),
      fc.constant({ code: "1", actions: [{ op: "click", id: "1-1" }] }),
      fc.constant({ actions: [{ kind: "click", ref: "1-1" }] }),
      fc.constant({ actions: [{ op: "click", id: "" }] }),
      fc.constant({ code: "1", extra: true }),
      fc.constant({ actions: [{ op: "type", id: "1-1", text: "a", delay: -1 }] }),
    );
    const invalidSnapshotArb = fc.oneof(
      fc.constant({ includeIframes: "yes" }),
      fc.constant({ unknown: 1 }),
    );
    const invalidScreenshotArb = fc.oneof(
      fc.constant({ type: "gif" }),
      fc.constant({ quality: -1 }),
      fc.constant({ quality: 101 }),
      fc.constant({ fullPage: "true" }),
      fc.constant({ extra: true }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          invalidRunArb.map((p) => ({ tool: "run" as const, params: p })),
          invalidSnapshotArb.map((p) => ({ tool: "snapshot" as const, params: p })),
          invalidScreenshotArb.map((p) => ({ tool: "screenshot" as const, params: p })),
        ),
        async ({ tool, params }) => {
          await expect(tools.get(tool)!.execute("call-1", params)).rejects.toThrow();
          expect(mockState.browsers).toHaveLength(0);
        },
      ),
      fcParams(80),
    );
  });

  it("dispatches valid run/snapshot/screenshot calls and preserves AgentToolResult shape", async () => {
    const validActionArb = fc.oneof(
      fc.record({
        op: fc.constant("click" as const),
        id: fc.string({ minLength: 1, maxLength: 8 }),
      }),
      fc.record({
        op: fc.constant("hover" as const),
        id: fc.string({ minLength: 1, maxLength: 8 }),
      }),
      fc.record({
        op: fc.constant("fill" as const),
        id: fc.string({ minLength: 1, maxLength: 8 }),
        value: fc.string({ maxLength: 12 }),
      }),
      fc.record({
        op: fc.constant("press" as const),
        id: fc.string({ minLength: 1, maxLength: 8 }),
        key: fc.string({ minLength: 1, maxLength: 8 }),
      }),
    );

    const { tools, shutdown } = setupExtension();
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.string({ minLength: 1, maxLength: 20 }).map((code) => ({
              tool: "run" as const,
              params: { code },
            })),
            fc.array(validActionArb, { minLength: 1, maxLength: 3 }).map((actions) => ({
              tool: "run" as const,
              params: { actions },
            })),
            fc.record({ includeIframes: fc.boolean() }, { requiredKeys: [] }).map((params) => ({
              tool: "snapshot" as const,
              params,
            })),
            fc
              .record(
                {
                  fullPage: fc.boolean(),
                  type: fc.constantFrom("png" as const, "jpeg" as const),
                  quality: fc.integer({ min: 0, max: 100 }),
                },
                { requiredKeys: [] },
              )
              .map((params) => ({ tool: "screenshot" as const, params })),
          ),
          async ({ tool, params }) => {
            mockState.runCalls.length = 0;
            mockState.snapshotCalls.length = 0;
            mockState.screenshotCalls.length = 0;

            const res = await tools.get(tool)!.execute("c1", params);
            expect(Array.isArray(res.content)).toBe(true);
            expect(res.content.length).toBeGreaterThan(0);

            switch (tool) {
              case "run":
                expect((res.content[0] as { type: string }).type).toBe("text");
                expect(mockState.snapshotCalls).toHaveLength(0);
                expect(mockState.screenshotCalls).toHaveLength(0);
                if ("code" in params) {
                  expect(mockState.runCalls).toEqual([{ kind: "code", code: params.code }]);
                } else {
                  expect(mockState.runCalls).toEqual([
                    { kind: "actions", actions: params.actions },
                  ]);
                }
                break;
              case "snapshot":
                expect((res.content[0] as { type: string }).type).toBe("text");
                expect(mockState.runCalls).toHaveLength(0);
                expect(mockState.screenshotCalls).toHaveLength(0);
                expect(mockState.snapshotCalls).toEqual([params]);
                break;
              case "screenshot":
                expect((res.content[0] as { type: string }).type).toBe("image");
                expect(mockState.runCalls).toHaveLength(0);
                expect(mockState.snapshotCalls).toHaveLength(0);
                expect(mockState.screenshotCalls).toEqual([params]);
                break;
              default: {
                const _exhaustive: never = tool;
                return _exhaustive;
              }
            }
          },
        ),
        fcParams(60),
      );
      expect(mockState.browsers).toHaveLength(1);
    } finally {
      await shutdown();
    }
    expect(mockState.browsers[0]?.closed).toBe(true);
    expect(mockState.stagehands[0]?.closed).toBe(true);
  });

  it("stateful lifecycle: zero leaked browsers across concurrent calls, connection drops, failures, and shutdown-during-init races", async () => {
    type Op =
      | "call_snapshot"
      | "concurrent_calls"
      | "drop_connection"
      | "launch_fail"
      | "create_fail"
      | "shutdown"
      | "double_shutdown"
      | "shutdown_during_launch"
      | "shutdown_during_reconnect";

    const opArb = fc.constantFrom<Op>(
      "call_snapshot",
      "concurrent_calls",
      "drop_connection",
      "launch_fail",
      "create_fail",
      "shutdown",
      "double_shutdown",
      "shutdown_during_launch",
      "shutdown_during_reconnect",
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
        resetMocks();
        const { tools, shutdown } = setupExtension();
        const snap = tools.get("snapshot")!;

        for (const op of ops) {
          mockState.launchDelayMs = 0;
          mockState.launchShouldFail = false;
          mockState.createShouldFail = false;
          mockState.onLaunchStart = undefined;
          mockState.onBrowserClose = undefined;

          switch (op) {
            case "call_snapshot": {
              await snap.execute("c", {});
              break;
            }
            case "concurrent_calls": {
              mockState.launchDelayMs = 1;
              await Promise.all([
                snap.execute("c1", {}),
                snap.execute("c2", {}),
                snap.execute("c3", {}),
              ]);
              break;
            }
            case "drop_connection": {
              const live = mockState.browsers.find((b) => !b.closed);
              if (live) live.connected = false;
              break;
            }
            case "launch_fail": {
              // Only triggers launch if no connected browser exists
              mockState.launchShouldFail = true;
              await snap.execute("c", {}).catch(() => undefined);
              break;
            }
            case "create_fail": {
              mockState.createShouldFail = true;
              await snap.execute("c", {}).catch(() => undefined);
              break;
            }
            case "shutdown": {
              await shutdown();
              break;
            }
            case "double_shutdown": {
              await Promise.all([shutdown(), shutdown()]);
              break;
            }
            case "shutdown_during_launch": {
              await shutdown();
              mockState.launchDelayMs = 1;
              const callPromise = snap.execute("c", {}).catch(() => undefined);
              // Trigger shutdown while browser launch is still in flight
              const shutdownPromise = shutdown();
              await Promise.all([callPromise, shutdownPromise]);
              // After shutdown finishes, ZERO browsers may remain unclosed!
              const unclosed = mockState.browsers.filter((b) => !b.closed);
              expect(unclosed).toHaveLength(0);
              break;
            }
            case "shutdown_during_reconnect": {
              await snap.execute("c-init", {});
              const live = mockState.browsers.find((b) => !b.closed);
              if (live) live.connected = false;
              let releaseClose!: () => void;
              const closeBlocked = new Promise<void>((resolve) => {
                releaseClose = resolve;
              });
              let closeEntered!: () => void;
              const closeStarted = new Promise<void>((resolve) => {
                closeEntered = resolve;
              });
              mockState.onBrowserClose = async (b) => {
                if (b === live) {
                  closeEntered();
                  await closeBlocked;
                }
              };
              const reconnectCall = snap.execute("c-reconnect", {}).catch(() => undefined);
              await closeStarted;
              const shutdownPromise = shutdown();
              releaseClose();
              await Promise.all([reconnectCall, shutdownPromise]);
              const unclosed = mockState.browsers.filter((b) => !b.closed);
              expect(unclosed).toHaveLength(0);
              break;
            }
            default: {
              const _exhaustive: never = op;
              return _exhaustive;
            }
          }

          // Invariant after every operation: at most 1 unclosed browser ever exists
          const liveBrowsers = mockState.browsers.filter((b) => !b.closed);
          expect(liveBrowsers.length).toBeLessThanOrEqual(1);
        }

        // Final shutdown MUST close every created browser & stagehand with zero leaks
        await shutdown();
        for (const browser of mockState.browsers) {
          expect(browser.closed).toBe(true);
        }
        for (const sh of mockState.stagehands) {
          expect(sh.closed).toBe(true);
        }
      }),
      fcParams(40),
    );
  });

  it("does not leak a browser or execute tool calls after shutdown_during_launch, concurrent reconnect race, or shutdown during reconnect close", async () => {
    // Race 1: shutdown during launch must not allow the in-flight tool call to execute on a shutting-down browser
    resetMocks();
    const { tools, shutdown } = setupExtension();
    mockState.launchDelayMs = 5;
    const callDuringShutdown = tools.get("snapshot")!.execute("c1", {});
    const shutdownPromise = shutdown();
    await expect(callDuringShutdown).rejects.toThrow();
    await shutdownPromise;
    expect(mockState.snapshotCalls).toHaveLength(0);
    expect(mockState.browsers.filter((b) => !b.closed)).toHaveLength(0);

    // Race 2: concurrent callers sharing P1 must not wipe a subsequent P2 in their finally block
    resetMocks();
    const ext2 = setupExtension();
    const snap2 = ext2.tools.get("snapshot")!;
    let launchCount = 0;
    let releaseP1b!: () => void;
    const p1bGate = new Promise<void>((resolve) => {
      releaseP1b = resolve;
    });
    let markP2LaunchStarted!: () => void;
    const p2LaunchStarted = new Promise<void>((resolve) => {
      markP2LaunchStarted = resolve;
    });
    let releaseP2Launch!: () => void;
    const p2LaunchGate = new Promise<void>((resolve) => {
      releaseP2Launch = resolve;
    });

    mockState.onLaunchStart = async () => {
      launchCount += 1;
      if (launchCount === 2) {
        markP2LaunchStarted();
        await p2LaunchGate;
      }
    };
    mockState.onSnapshot = async (input) => {
      if ((input as { includeIframes?: boolean } | undefined)?.includeIframes === true) {
        await p1bGate;
      }
    };

    // Launch P1 with 2 concurrent waiters; p1b stays blocked in snapshot until P2 is in flight
    mockState.launchDelayMs = 5;
    const p1a = snap2.execute("a", { includeIframes: false });
    let p1bSettled = false;
    const p1b = snap2.execute("b", { includeIframes: true }).finally(() => {
      p1bSettled = true;
    });
    await p1a;
    expect(p1bSettled).toBe(false);

    // Disconnect browser 1 and start P2 while p1b is still pending
    if (mockState.browsers[0]) mockState.browsers[0].connected = false;
    mockState.launchDelayMs = 0;
    const p2a = snap2.execute("c", { includeIframes: false });
    await p2LaunchStarted;
    expect(p1bSettled).toBe(false);

    // Release p1b only after P2 has started launching
    releaseP1b();
    await p1b;
    expect(p1bSettled).toBe(true);

    // Now if p1b's cleanup wiped resourcesPromise, p2b will launch a DUPLICATE browser
    const p2b = snap2.execute("d", { includeIframes: false });
    releaseP2Launch();
    await Promise.all([p2a, p2b]);
    // Exactly 2 launches total (1 for P1, 1 for P2), NEVER 3!
    expect(launchCount).toBe(2);
    await ext2.shutdown();
    expect(mockState.browsers.filter((b) => !b.closed)).toHaveLength(0);

    // Race 3: session_shutdown while reconnect awaits closing the disconnected browser must reject without launching
    resetMocks();
    const ext3 = setupExtension();
    const snap3 = ext3.tools.get("snapshot")!;
    await snap3.execute("init", {});
    expect(mockState.browsers).toHaveLength(1);
    const oldBrowser = mockState.browsers[0]!;
    oldBrowser.connected = false;

    let markOldCloseStarted!: () => void;
    const oldCloseStarted = new Promise<void>((resolve) => {
      markOldCloseStarted = resolve;
    });
    let releaseOldClose!: () => void;
    const oldCloseGate = new Promise<void>((resolve) => {
      releaseOldClose = resolve;
    });
    mockState.onBrowserClose = async (browser) => {
      if (browser === oldBrowser) {
        markOldCloseStarted();
        await oldCloseGate;
      }
    };

    const reconnectPromise = snap3.execute("reconnect", {});
    await oldCloseStarted;
    const shutdownDuringReconnect = ext3.shutdown();
    releaseOldClose();

    await expect(reconnectPromise).rejects.toThrow("Stagehand session closed during reconnect.");
    await shutdownDuringReconnect;
    expect(mockState.browsers).toHaveLength(1);
    expect(mockState.snapshotCalls).toHaveLength(1);
    expect(mockState.browsers.filter((b) => !b.closed)).toHaveLength(0);
    expect(mockState.stagehands.filter((s) => !s.closed)).toHaveLength(0);
  });
});
