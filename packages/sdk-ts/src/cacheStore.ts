import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod/v4";
import { BrowserbaseRequestParamsSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type {
  BrowserbaseRequestParams,
  BrowserbaseRequestResult,
} from "@browserbasehq/stagehand-protocol/types";

export type CacheStoreMethod = "act" | "observe" | "extract";

/** One cached act/observe/extract result, as a {@link CacheStore} saves it. */
export interface CacheStoreEntry {
  method: CacheStoreMethod;
  url: string;
  value: unknown;
  /** Times this same value was written for the key. A cache threshold is compared with it. */
  count: number;
  /** When this value was first written, in milliseconds since the epoch. */
  createdAt: number;
  /** When this value was last written, in milliseconds since the epoch. */
  updatedAt: number;
  /** LLM tokens the uncached call used; reported as tokens saved on a hit. */
  tokens?: { input: number; output: number };
}

/**
 * Storage for act/observe/extract cache entries that the Stagehand client keeps itself, in place
 * of the Browserbase server-side cache. Keys are hex digests, so a store can use them as file
 * names or Redis keys as they are.
 */
export interface CacheStore {
  get(key: string): CacheStoreEntry | undefined | Promise<CacheStoreEntry | undefined>;
  set(key: string, entry: CacheStoreEntry): void | Promise<void>;
}

const CacheStoreEntrySchema = z.object({
  method: z.enum(["act", "observe", "extract"]),
  url: z.string(),
  value: z.unknown(),
  count: z.number().int().positive(),
  createdAt: z.number(),
  updatedAt: z.number(),
  tokens: z.object({ input: z.number(), output: z.number() }).optional(),
});

/** Keeps cache entries in memory for the life of the process. */
export class MemoryCacheStore implements CacheStore {
  readonly #entries = new Map<string, CacheStoreEntry>();

  get(key: string): CacheStoreEntry | undefined {
    const entry = this.#entries.get(key);
    return entry === undefined ? undefined : structuredClone(entry);
  }

  set(key: string, entry: CacheStoreEntry): void {
    this.#entries.set(key, structuredClone(entry));
  }
}

/** Keeps each cache entry as a JSON file in one directory, so entries survive across runs. */
export class FileCacheStore implements CacheStore {
  readonly directory: string;

  constructor(directory: string) {
    if (typeof directory !== "string" || directory.length === 0) {
      throw new TypeError("FileCacheStore requires a directory path");
    }
    this.directory = path.resolve(directory);
  }

  async get(key: string): Promise<CacheStoreEntry | undefined> {
    let text: string;
    try {
      text = await readFile(this.#file(key), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return undefined;
    }
    const parsed = CacheStoreEntrySchema.safeParse(json);
    return parsed.success ? parsed.data : undefined;
  }

  async set(key: string, entry: CacheStoreEntry): Promise<void> {
    const file = this.#file(key);
    await mkdir(this.directory, { recursive: true });
    // Write a sibling file and rename it, so a reader never sees a partial entry.
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(entry), "utf8");
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  #file(key: string): string {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid cache key");
    return path.join(this.directory, `${key}.json`);
  }
}

const AXValueSchema = z.object({ value: z.unknown().optional() }).optional();

const CacheRequestSchema = z.object({
  method: z.enum(["act", "observe", "extract"]),
  url: z.string().min(1),
  cdpTree: z.object({
    frames: z.array(
      z.object({
        axNodes: z.array(
          z.object({
            ignored: z.boolean().optional(),
            role: AXValueSchema,
            name: AXValueSchema,
            value: AXValueSchema,
          }),
        ),
      }),
    ),
  }),
  data: z.record(z.string(), z.unknown()),
  value: z.unknown().optional(),
  llmUsage: z
    .object({ inputTokens: z.number().optional(), outputTokens: z.number().optional() })
    .optional(),
});

type CacheRequest = z.infer<typeof CacheRequestSchema>;

/**
 * Answers a `cache.get` or `cache.set` operation from the extension with `store`, in the same
 * response envelope that the Browserbase cache API uses.
 */
export async function serveCacheRequest(
  store: CacheStore,
  input: BrowserbaseRequestParams,
  now: () => number = Date.now,
): Promise<BrowserbaseRequestResult> {
  const params = BrowserbaseRequestParamsSchema.parse(input);
  let envelope: { success: true; data: unknown } | { success: false; message: string };
  try {
    if (params.operation === "gateway.responses") {
      throw new Error("A cache store cannot serve gateway.responses");
    }
    const request = CacheRequestSchema.parse(JSON.parse(params.body));
    const data =
      params.operation === "cache.get"
        ? await readEntry(store, request, now())
        : await writeEntry(store, request, now());
    envelope = { success: true, data };
  } catch (error) {
    envelope = {
      success: false,
      message: `Cache store failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return {
    type: "response",
    status: 200,
    statusText: "OK",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
  };
}

async function readEntry(store: CacheStore, request: CacheRequest, now: number) {
  const cacheKey = cacheKeyFor(request);
  const threshold = cacheThreshold(request);
  const entry = await store.get(cacheKey);
  if (!entry || entry.method !== request.method) {
    return { cacheKey, hit: false, missReason: "not_found", threshold };
  }
  if (entry.count < threshold) {
    return { cacheKey, hit: false, missReason: "threshold", hitCount: entry.count, threshold };
  }
  return {
    cacheKey,
    hit: true,
    value: entry.value,
    hitCount: entry.count,
    threshold,
    ageMs: Math.max(0, now - entry.createdAt),
    ...(entry.tokens && {
      tokensSaved: {
        input: entry.tokens.input,
        output: entry.tokens.output,
        total: entry.tokens.input + entry.tokens.output,
      },
    }),
  };
}

async function writeEntry(store: CacheStore, request: CacheRequest, now: number) {
  const cacheKey = cacheKeyFor(request);
  const { value } = request;
  if (value === undefined || value === null) {
    return { cacheKey, written: false, skippedReason: "empty_value" };
  }
  if (Array.isArray(value) && value.length === 0) {
    return { cacheKey, written: false, skippedReason: "empty_array" };
  }
  const existing = await store.get(cacheKey);
  const repeated =
    existing !== undefined &&
    existing.method === request.method &&
    stableStringify(existing.value) === stableStringify(value);
  const usage = request.llmUsage;
  await store.set(cacheKey, {
    method: request.method,
    url: request.url,
    value,
    count: repeated ? existing.count + 1 : 1,
    createdAt: repeated ? existing.createdAt : now,
    updatedAt: now,
    ...(usage && {
      tokens: { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 },
    }),
  });
  return { cacheKey, written: true };
}

function cacheThreshold(request: CacheRequest): number {
  const options = request.data.options as Record<string, unknown> | undefined;
  const threshold = options?.cacheThreshold;
  return typeof threshold === "number" && Number.isInteger(threshold) && threshold > 0
    ? threshold
    : 1;
}

/**
 * The key covers the method, the page URL and the request fields that the extension marks as part
 * of the cache key. The threshold is left out, so changing it keeps the entry. observe and extract
 * also cover the text of the page's accessibility tree, because their cached value is returned as
 * is. act leaves the tree out: a cached action is replayed on the live page, and a replay that
 * fails falls back to a fresh act.
 */
export function cacheKeyFor(request: CacheRequest): string {
  const { options, ...data } = request.data;
  const { cacheThreshold: _threshold, ...keyOptions } =
    (options as Record<string, unknown> | undefined) ?? {};
  const material = {
    version: 1,
    method: request.method,
    url: request.url,
    data: { ...data, options: keyOptions },
    page: request.method === "act" ? undefined : pageFingerprint(request.cdpTree),
  };
  return sha256(stableStringify(material));
}

function pageFingerprint(tree: CacheRequest["cdpTree"]): string {
  // Frame and node IDs change between sessions, so only the visible role, name and value count.
  const hash = createHash("sha256");
  for (const frame of tree.frames) {
    hash.update("\u0000frame");
    for (const node of frame.axNodes) {
      if (node.ignored) continue;
      hash.update(
        stableStringify([
          node.role?.value ?? null,
          node.name?.value ?? null,
          node.value?.value ?? null,
        ]),
      );
    }
  }
  return hash.digest("hex");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? "null";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
  );
}
