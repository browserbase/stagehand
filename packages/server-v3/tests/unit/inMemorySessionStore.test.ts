import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { V3 } from "@browserbasehq/stagehand";

import { InMemorySessionStore } from "../../src/lib/InMemorySessionStore.js";

function makeFakeV3(id: string) {
  let ctx: object | null = {};
  let initCalls = 0;
  let closeCalls = 0;
  const instance = {
    id,
    get context() {
      if (!ctx) {
        throw new Error(
          "`context` is unavailable: the Stagehand session is closed or was never initialized.",
        );
      }
      return ctx;
    },
    async init() {
      initCalls += 1;
      ctx = {};
    },
    async close() {
      closeCalls += 1;
      ctx = null;
    },
    simulateTransportDrop() {
      ctx = null;
    },
    get initCalls() {
      return initCalls;
    },
    get closeCalls() {
      return closeCalls;
    },
  };
  return instance;
}

describe("InMemorySessionStore.getOrCreateStagehand stale-owner recovery (#2910)", () => {
  const baseParams = {
    browserType: "local" as const,
    modelName: "openai/gpt-4.1-mini",
  };
  const baseCtx = {
    modelApiKey: "test-key",
  };

  it("evicts a closed V3 instance after CDP transport drop and rebuilds on the next request", async () => {
    const created: ReturnType<typeof makeFakeV3>[] = [];
    const store = new InMemorySessionStore({ maxCapacity: 5, ttlMs: 0 }, () => {
      const next = makeFakeV3(`v3-${created.length + 1}`);
      created.push(next);
      return next as unknown as V3;
    });

    const { sessionId } = await store.startSession(baseParams);
    const first = (await store.getOrCreateStagehand(
      sessionId,
      baseCtx,
    )) as unknown as ReturnType<typeof makeFakeV3>;
    assert.equal(first.id, "v3-1");
    assert.equal(first.initCalls, 1);

    // Same healthy session is reused.
    const reused = (await store.getOrCreateStagehand(
      sessionId,
      baseCtx,
    )) as unknown as ReturnType<typeof makeFakeV3>;
    assert.equal(reused, first);
    assert.equal(created.length, 1);

    // Simulate CDP transport drop mid-request: ctx is nulled on the cached handle.
    first.simulateTransportDrop();
    assert.throws(() => first.context, /`context` is unavailable/);

    // Next request must NOT return the dead cached handle; it must rebuild.
    const second = (await store.getOrCreateStagehand(
      sessionId,
      baseCtx,
    )) as unknown as ReturnType<typeof makeFakeV3>;
    assert.equal(second.id, "v3-2");
    assert.equal(second.initCalls, 1);
    assert.equal(created.length, 2);
    assert.ok(second.context);

    await store.destroy();
  });

  it("closes a redundant concurrent init when another usable instance won", async () => {
    let releaseFirstInit!: () => void;
    const firstInitStarted = new Promise<void>((resolve) => {
      releaseFirstInit = resolve;
    });
    let resolveSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      resolveSlow = resolve;
    });
    const created: ReturnType<typeof makeFakeV3>[] = [];

    const store = new InMemorySessionStore({ maxCapacity: 5, ttlMs: 0 }, () => {
      const idx = created.length + 1;
      const next = makeFakeV3(`v3-${idx}`);
      if (idx === 1) {
        next.init = async () => {
          releaseFirstInit();
          await slowGate;
        };
      }
      created.push(next);
      return next as unknown as V3;
    });

    const { sessionId } = await store.startSession(baseParams);
    const p1 = store.getOrCreateStagehand(sessionId, baseCtx);
    await firstInitStarted;
    const p2 = store.getOrCreateStagehand(sessionId, baseCtx);
    const winner = (await p2) as unknown as ReturnType<typeof makeFakeV3>;
    assert.equal(winner.id, "v3-2");

    resolveSlow();
    const resolvedFirst = (await p1) as unknown as ReturnType<typeof makeFakeV3>;
    assert.equal(resolvedFirst, winner);
    assert.equal(created[0].closeCalls, 1);
    assert.equal(created[1].closeCalls, 0);

    await store.destroy();
  });

  it("closes a newly initialized instance if the session was deleted during init", async () => {
    let signalInit!: () => void;
    const initStarted = new Promise<void>((resolve) => {
      signalInit = resolve;
    });
    let finishInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      finishInit = resolve;
    });
    const created: ReturnType<typeof makeFakeV3>[] = [];

    const store = new InMemorySessionStore({ maxCapacity: 5, ttlMs: 0 }, () => {
      const next = makeFakeV3(`v3-${created.length + 1}`);
      next.init = async () => {
        signalInit();
        await initGate;
      };
      created.push(next);
      return next as unknown as V3;
    });

    const { sessionId } = await store.startSession(baseParams);
    const pending = store.getOrCreateStagehand(sessionId, baseCtx);
    await initStarted;
    await store.deleteSession(sessionId);
    finishInit();

    await assert.rejects(pending, /Session not found/);
    assert.equal(created[0].closeCalls, 1);

    await store.destroy();
  });
});
