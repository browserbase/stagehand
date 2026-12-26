import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import keyCases from "../../../tests/fixtures/client-cache-keys.json" with { type: "json" };
import {
  type CacheStore,
  type CacheStoreEntry,
  cacheKeyFor,
  FileCacheStore,
  MemoryCacheStore,
  serveCacheRequest,
} from "../src/cacheStore.js";

type Method = "act" | "observe" | "extract";

function tree(...names: string[]) {
  return {
    rootFrameId: "frame-1",
    frames: [
      {
        frameId: "frame-1",
        axNodes: names.map((name, index) => ({
          nodeId: String(index),
          ignored: false,
          role: { type: "role", value: "button" },
          name: { type: "computedString", value: name },
        })),
      },
    ],
  };
}

function body(
  method: Method,
  {
    url = "https://example.com/",
    names = ["Submit"],
    instruction = "click submit",
    threshold,
    value,
    llmUsage,
  }: {
    url?: string;
    names?: string[];
    instruction?: string;
    threshold?: number;
    value?: unknown;
    llmUsage?: { inputTokens?: number; outputTokens?: number };
  } = {},
) {
  return JSON.stringify({
    method,
    sessionId: "client-cache-store",
    url,
    cdpTree: tree(...names),
    data: {
      instruction,
      options: { timeout: 1000, ...(threshold === undefined ? {} : { cacheThreshold: threshold }) },
    },
    ...(value === undefined ? {} : { value }),
    ...(llmUsage === undefined ? {} : { llmUsage }),
  });
}

async function call(
  store: CacheStore,
  operation: "cache.get" | "cache.set",
  requestBody: string,
  now = 1_000,
) {
  const result = await serveCacheRequest(
    store,
    { operation, headers: { "content-type": "application/json" }, body: requestBody },
    () => now,
  );
  if (result.type !== "response") throw new Error("expected a response");
  expect(result.status).toBe(200);
  return JSON.parse(result.body) as { success: boolean; data?: any; message?: string };
}

describe("cacheKeyFor", () => {
  it.each(Object.entries(keyCases))(
    "matches the key the Python SDK computes for %s",
    (_, testCase) => {
      expect(cacheKeyFor(testCase.request as Parameters<typeof cacheKeyFor>[0])).toBe(testCase.key);
    },
  );
});

describe("serveCacheRequest", () => {
  it("misses, stores the value, then serves it with age and token savings", async () => {
    const store = new MemoryCacheStore();
    const miss = await call(store, "cache.get", body("extract"));
    expect(miss).toEqual({
      success: true,
      data: {
        cacheKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        hit: false,
        missReason: "not_found",
        threshold: 1,
      },
    });

    const written = await call(
      store,
      "cache.set",
      body("extract", {
        value: { title: "Hello" },
        llmUsage: { inputTokens: 900, outputTokens: 40 },
      }),
    );
    expect(written.data).toEqual({ cacheKey: miss.data.cacheKey, written: true });

    const hit = await call(store, "cache.get", body("extract"), 3_500);
    expect(hit.data).toEqual({
      cacheKey: miss.data.cacheKey,
      hit: true,
      value: { title: "Hello" },
      hitCount: 1,
      threshold: 1,
      ageMs: 2_500,
      tokensSaved: { input: 900, output: 40, total: 940 },
    });
  });

  it("serves a hit only after the same value was written threshold times", async () => {
    const store = new MemoryCacheStore();
    const options = { threshold: 2, value: [{ selector: "xpath=/html/body/button" }] };

    await call(store, "cache.set", body("observe", options));
    expect((await call(store, "cache.get", body("observe", options))).data).toMatchObject({
      hit: false,
      missReason: "threshold",
      hitCount: 1,
      threshold: 2,
    });

    await call(
      store,
      "cache.set",
      body("observe", { ...options, value: [{ selector: "xpath=/other" }] }),
    );
    expect((await call(store, "cache.get", body("observe", options))).data).toMatchObject({
      hit: false,
      hitCount: 1,
    });

    await call(
      store,
      "cache.set",
      body("observe", { ...options, value: [{ selector: "xpath=/other" }] }),
    );
    expect((await call(store, "cache.get", body("observe", options))).data).toMatchObject({
      hit: true,
      value: [{ selector: "xpath=/other" }],
      hitCount: 2,
    });
  });

  it("keeps the entry when only the threshold changes", async () => {
    const store = new MemoryCacheStore();
    await call(store, "cache.set", body("extract", { value: { a: 1 } }));
    expect((await call(store, "cache.get", body("extract", { threshold: 1 }))).data.hit).toBe(true);
  });

  it("keys observe and extract on page text, but not act", async () => {
    const store = new MemoryCacheStore();
    for (const method of ["act", "observe", "extract"] as const) {
      await call(store, "cache.set", body(method, { value: [{ selector: "xpath=/a" }] }));
    }
    const changed = { names: ["Submit", "New banner"] };
    expect((await call(store, "cache.get", body("act", changed))).data.hit).toBe(true);
    expect((await call(store, "cache.get", body("observe", changed))).data.hit).toBe(false);
    expect((await call(store, "cache.get", body("extract", changed))).data.hit).toBe(false);
  });

  it("keys on the URL, the instruction and the method", async () => {
    const store = new MemoryCacheStore();
    await call(store, "cache.set", body("act", { value: [{ selector: "xpath=/a" }] }));
    expect(
      (await call(store, "cache.get", body("act", { url: "https://example.com/b" }))).data.hit,
    ).toBe(false);
    expect(
      (await call(store, "cache.get", body("act", { instruction: "click cancel" }))).data.hit,
    ).toBe(false);
    expect((await call(store, "cache.get", body("observe"))).data.hit).toBe(false);
  });

  it("ignores frame and node IDs, which change between sessions", async () => {
    const store = new MemoryCacheStore();
    await call(store, "cache.set", body("extract", { value: { a: 1 } }));
    const request = JSON.parse(body("extract"));
    request.cdpTree.rootFrameId = "frame-2";
    request.cdpTree.frames[0].frameId = "frame-2";
    request.cdpTree.frames[0].axNodes[0].nodeId = "99";
    expect((await call(store, "cache.get", JSON.stringify(request))).data.hit).toBe(true);
  });

  it("skips empty values without writing", async () => {
    const set = vi.fn();
    const store: CacheStore = { get: () => undefined, set };
    expect((await call(store, "cache.set", body("observe", { value: [] }))).data).toMatchObject({
      written: false,
      skippedReason: "empty_array",
    });
    expect(set).not.toHaveBeenCalled();
  });

  it("reports a failing store in the error envelope", async () => {
    const store: CacheStore = {
      get: async () => {
        throw new Error("redis is down");
      },
      set: async () => {},
    };
    expect(await call(store, "cache.get", body("act"))).toEqual({
      success: false,
      message: "Cache store failed: redis is down",
    });
  });

  it("rejects gateway requests", async () => {
    const result = await serveCacheRequest(new MemoryCacheStore(), {
      operation: "gateway.responses",
      headers: {},
      body: "{}",
    });
    expect(result).toMatchObject({
      type: "response",
      body: expect.stringContaining('"success":false'),
    });
  });
});

describe("MemoryCacheStore", () => {
  it("returns copies, so callers cannot change stored entries", () => {
    const store = new MemoryCacheStore();
    const entry: CacheStoreEntry = {
      method: "extract",
      url: "https://example.com/",
      value: { items: [1] },
      count: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    store.set("key", entry);
    (entry.value as { items: number[] }).items.push(2);
    (store.get("key")!.value as { items: number[] }).items.push(3);
    expect(store.get("key")!.value).toEqual({ items: [1] });
  });
});

describe("FileCacheStore", () => {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  async function directory() {
    const created = await mkdtemp(path.join(tmpdir(), "stagehand-cache-"));
    directories.push(created);
    return path.join(created, "nested", "cache");
  }

  it("persists entries across store instances", async () => {
    const dir = await directory();
    await call(new FileCacheStore(dir), "cache.set", body("extract", { value: { a: 1 } }));
    const hit = await call(new FileCacheStore(dir), "cache.get", body("extract"));
    expect(hit.data).toMatchObject({ hit: true, value: { a: 1 } });
    const files = await readdir(dir);
    expect(files).toEqual([`${hit.data.cacheKey}.json`]);
  });

  it("treats an unreadable entry as a miss and overwrites it", async () => {
    const dir = await directory();
    const store = new FileCacheStore(dir);
    const miss = await call(store, "cache.get", body("extract"));
    await call(store, "cache.set", body("extract", { value: { a: 1 } }));
    await writeFile(path.join(dir, `${miss.data.cacheKey}.json`), "{not json");
    expect((await call(store, "cache.get", body("extract"))).data.hit).toBe(false);
    await call(store, "cache.set", body("extract", { value: { a: 2 } }));
    expect((await call(store, "cache.get", body("extract"))).data.value).toEqual({ a: 2 });
  });

  it("refuses keys that are not cache digests", async () => {
    const store = new FileCacheStore(await directory());
    await expect(store.get("../escape")).rejects.toThrow("Invalid cache key");
  });

  it("requires a directory", () => {
    expect(() => new FileCacheStore("")).toThrow(TypeError);
  });
});
