const DEFAULT_MAX_HANDLES = 10_000;

export type HandleTableOptions = {
  maxHandles?: number;
  createHandle?: () => string;
};

type HandleEntry<T> = {
  pageId: string;
  value: T;
};

/**
 * Maps opaque, page-scoped handles to live runtime objects. The table is
 * bounded: registering past capacity evicts the oldest handle first.
 */
export abstract class HandleTable<T extends object> {
  private readonly handlesByValue = new WeakMap<T, string>();
  private readonly entries = new Map<string, HandleEntry<T>>();
  private readonly maxHandles: number;
  private readonly createHandle: () => string;

  constructor(
    private readonly kind: string,
    options: HandleTableOptions = {},
  ) {
    this.maxHandles = options.maxHandles ?? DEFAULT_MAX_HANDLES;
    this.createHandle = options.createHandle ?? (() => globalThis.crypto.randomUUID());

    if (!Number.isInteger(this.maxHandles) || this.maxHandles <= 0) {
      throw new RangeError(`${this.kind} handle capacity must be a positive integer`);
    }
  }

  protected abstract notFound(handle: string): Error;

  protected evicted(_value: T, _handle: string): void {}

  get size(): number {
    return this.entries.size;
  }

  register(pageId: string, value: T): string {
    const existing = this.handlesByValue.get(value);
    if (existing && this.entries.get(existing)?.pageId === pageId) return existing;
    const handle = this.nextHandle();
    while (this.entries.size >= this.maxHandles) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.entries.set(handle, { pageId, value });
    this.handlesByValue.set(value, handle);
    return handle;
  }

  resolve(handle: string): T {
    return this.resolveEntry(handle).value;
  }

  resolveEntry(handle: string): { pageId: string; value: T } {
    const entry = this.entries.get(handle);
    if (!entry) throw this.notFound(handle);
    return { pageId: entry.pageId, value: entry.value };
  }

  deleteForPage(pageId: string): void {
    for (const [handle, entry] of this.entries) {
      if (entry.pageId === pageId) this.delete(handle);
    }
  }

  clear(): void {
    for (const handle of this.entries.keys()) this.delete(handle);
  }

  private delete(handle: string): void {
    const entry = this.entries.get(handle);
    if (!entry) return;
    this.entries.delete(handle);
    this.handlesByValue.delete(entry.value);
    this.evicted(entry.value, handle);
  }

  private nextHandle(): string {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const handle = this.createHandle();
      if (handle && !this.entries.has(handle)) return handle;
    }
    throw new Error(`Could not allocate a unique ${this.kind.toLowerCase()} handle`);
  }
}
