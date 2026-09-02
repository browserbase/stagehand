import {
  browserbase,
  localBrowser,
  Stagehand,
  type ExperimentalBatchCallback,
  type Page,
  type StagehandBrowser,
} from "@browserbasehq/stagehand";
import type { StagehandBrowserConfig } from "./config.js";
import { createPlaywrightCompatRuntime } from "./runtime.js";
import {
  NAVIGATED_SNAPSHOT_ERROR,
  NO_HYDRATED_SNAPSHOT_ERROR,
  RefActionSchema,
  staleSnapshotIdError,
  type RefAction,
  type ScreenshotOptions,
  type StagehandScreenshot,
  type StagehandServiceOperations,
} from "./tools.js";

/* -------------------------------------------------------------------------- */
/* Playwright-facade tools                                                    */
/* -------------------------------------------------------------------------- */

type SnapshotState = { url: string; xpathById: Record<string, string> };
type HydratedAction = RefAction & { selector: string };
type ActionResult = { completed: number };
type RunEnvelope = {
  __stagehandPlaywrightCompat: true;
  value: unknown;
  executionError?: { name: string; message: string; stack?: string };
};

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const ACTION_RUNNER_SOURCE = `"use strict";
let completed = 0;
for (const action of input.actions) {
  const locator = stagehand.page.locator(action.selector);
  switch (action.op) {
    case "click": await locator.click(); break;
    case "hover": await locator.hover(); break;
    case "fill": await locator.fill(action.value); break;
    case "type": await locator.type(action.text, action.delay === undefined ? undefined : { delay: action.delay }); break;
    case "press": await locator.click(); await stagehand.page.keyPress(action.key); break;
    case "select": await locator.selectOption(action.values); break;
    default: throw new Error("Unsupported ref action: " + String(action.op));
  }
  completed += 1;
}
return { completed };`;

const actionRunner = new AsyncFunction(
  "stagehand",
  "input",
  ACTION_RUNNER_SOURCE,
) as ExperimentalBatchCallback<{ actions: HydratedAction[] }, ActionResult>;

const FACADE_PRELUDE = `"use strict";
const __stagehandCompatIdentity = (target) => target;
for (let index = 0; index <= 32; index += 1) {
  globalThis[index === 0 ? "__name" : "__name" + index] = __stagehandCompatIdentity;
}
const createRuntime = ${createPlaywrightCompatRuntime.toString()};
const runtime = await createRuntime(batchStagehand);
const page = runtime.page;
const context = runtime.context;
const browser = runtime.browser;
const console = globalThis.console;
let value;
let executionError;
try {
  value = await (async () => { `;

const FACADE_EPILOGUE = `
  })();
} catch (error) {
  executionError = {
    name: typeof error?.name === "string" ? error.name : "Error",
    message: typeof error?.message === "string" ? error.message : String(error),
    ...(typeof error?.stack === "string" ? { stack: error.stack } : {}),
  };
}
return {
  __stagehandPlaywrightCompat: true,
  value,
  executionError,
};`;

/**
 * Serves `run`, `snapshot`, and `screenshot` against one Stagehand instance.
 * Calls are serialized because snapshot IDs are only valid until the next
 * navigation, so an interleaved run would act on a stale ID map.
 */
export class StagehandFacadeTools {
  private readonly snapshotsByPage = new Map<string, SnapshotState>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly stagehand: Stagehand) {}

  snapshot(options: { includeIframes?: boolean } = {}): Promise<string> {
    return this.enqueue(() => this.snapshotNow(options));
  }

  screenshot(options: ScreenshotOptions = {}): Promise<StagehandScreenshot> {
    return this.enqueue(() => this.screenshotNow(options));
  }

  runActions(actions: RefAction[]): Promise<{ completed: number; url: string }> {
    return this.enqueue(() => this.runActionsNow(actions));
  }

  run(code: string): Promise<unknown> {
    return this.enqueue(() => this.runNow(code));
  }

  private async snapshotNow(options: { includeIframes?: boolean }): Promise<string> {
    const page = await this.activePage();
    const snapshot = await page.snapshot({ includeIframes: options.includeIframes ?? true });
    this.snapshotsByPage.set(page.pageId, {
      url: await page.url(),
      xpathById: { ...snapshot.xpathMap },
    });
    return snapshot.formattedTree;
  }

  private async screenshotNow(options: ScreenshotOptions): Promise<StagehandScreenshot> {
    const page = await this.activePage();
    const type = options.type ?? "png";
    // CDP only accepts quality for jpeg, and only as an integer.
    const quality =
      type === "jpeg" && options.quality !== undefined ? Math.round(options.quality) : undefined;
    const bytes = await page.screenshot({
      type,
      ...(options.fullPage === undefined ? {} : { fullPage: options.fullPage }),
      ...(quality === undefined ? {} : { quality }),
    });
    return {
      data: Buffer.from(bytes).toString("base64"),
      mimeType: type === "jpeg" ? "image/jpeg" : "image/png",
    };
  }

  private async runActionsNow(actions: RefAction[]): Promise<{ completed: number; url: string }> {
    const parsed = RefActionSchema.array().min(1).parse(actions);
    const page = await this.activePage();
    const snapshot = this.snapshotsByPage.get(page.pageId);
    if (!snapshot) throw new Error(NO_HYDRATED_SNAPSHOT_ERROR);

    if ((await page.url()) !== snapshot.url) {
      this.snapshotsByPage.delete(page.pageId);
      throw new Error(NAVIGATED_SNAPSHOT_ERROR);
    }

    const hydrated = parsed.map((action) => {
      const xpath = trimTrailingTextNode(snapshot.xpathById[action.id]);
      if (!xpath) throw new Error(staleSnapshotIdError(action.id));
      return { ...action, selector: `xpath=${xpath}` };
    });
    const result = await this.stagehand.experimentalBatch(
      actionRunner,
      { actions: hydrated },
      { page, timeout: 60_000 },
    );
    return { completed: result?.completed ?? hydrated.length, url: await page.url() };
  }

  private async runNow(code: string): Promise<unknown> {
    const page = await this.activePage();
    const callback = new AsyncFunction(
      "batchStagehand",
      "input",
      FACADE_PRELUDE + code + FACADE_EPILOGUE,
    ) as ExperimentalBatchCallback<Record<string, never>, RunEnvelope>;
    const envelope = await this.stagehand.experimentalBatch(
      callback,
      {},
      { page, timeout: 60_000 },
    );
    if (envelope.executionError) {
      const error = new Error(envelope.executionError.message);
      error.name = envelope.executionError.name;
      if (envelope.executionError.stack) error.stack = envelope.executionError.stack;
      throw error;
    }
    return envelope.value;
  }

  private async activePage(): Promise<Page> {
    const page = await this.stagehand.browser.context.activePage();
    if (!page) throw new Error("Stagehand has no active page.");
    return page;
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function trimTrailingTextNode(path: string | undefined): string | undefined {
  return path?.replace(/\/text\(\)(\[\d+\])?$/iu, "");
}

/* -------------------------------------------------------------------------- */
/* Browserbase search and fetch                                               */
/* -------------------------------------------------------------------------- */

/**
 * Binds the `search` and `fetch` tools to one Browserbase API key. Both are
 * served by the SDK's own `browserbase` facade, so this package never models
 * the Browserbase HTTP API itself.
 */
export function browserbaseServices(apiKey: string, baseUrl?: string): StagehandServiceOperations {
  const credentials = { apiKey, ...(baseUrl === undefined ? {} : { baseUrl }) };
  return {
    search: (params) => browserbase.search({ ...credentials, ...params }),
    fetch: (params) => browserbase.fetch({ ...credentials, ...params }),
  };
}

/* -------------------------------------------------------------------------- */
/* Session lifecycle                                                          */
/* -------------------------------------------------------------------------- */

export const SHUTDOWN_GRACE_MS = 5_000;

export type AsyncCloser = { close(): Promise<unknown> };

/**
 * Closes every resource, reporting whether they all settled inside the grace
 * window. A wedged browser must not hold the process open forever.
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

type Resources = {
  browser: StagehandBrowser;
  stagehand: Stagehand;
  tools: StagehandFacadeTools;
};

/**
 * One browser, launched on first tool call and reused for the rest of the
 * session. Launching lazily keeps `initialize` and `tools/list` free, so a
 * client can connect and inspect the surface without paying for a browser it
 * may never drive.
 */
export class StagehandBrowserSession {
  private resources: Promise<Resources> | undefined;
  private closed = false;
  private usedAt = Date.now();

  constructor(private readonly config: StagehandBrowserConfig) {}

  /** Timestamp of the most recent tool call, for idle reaping. */
  get lastUsedAt(): number {
    return this.usedAt;
  }

  /** True once {@link close} has been called; the session is not reusable. */
  get isClosed(): boolean {
    return this.closed;
  }

  readonly provider = async (): Promise<StagehandFacadeTools> => {
    this.usedAt = Date.now();
    if (this.closed) throw new Error("This Stagehand MCP session has been closed.");
    // A failed launch must not be cached, otherwise a transient credential or
    // Chrome error would poison every later call in the session.
    this.resources ??= this.launch().catch((error: unknown) => {
      this.resources = undefined;
      throw error;
    });
    return (await this.resources).tools;
  };

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const resources = await this.resources?.catch(() => undefined);
    if (!resources) return;
    await closeAll([
      {
        close: async () => {
          await resources.stagehand.close().catch(() => undefined);
          await resources.browser.close();
        },
      },
    ]);
  }

  private async launch(): Promise<Resources> {
    const { browser: browserConfig, stagehand: stagehandConfig } = this.config;
    const browser =
      browserConfig.type === "browserbase"
        ? await browserbase.launch(browserConfig.launchOptions)
        : await localBrowser.launch(browserConfig.launchOptions);
    try {
      const stagehand = await Stagehand.create({ browser, ...stagehandConfig });
      return { browser, stagehand, tools: new StagehandFacadeTools(stagehand) };
    } catch (error) {
      await browser.close().catch(() => undefined);
      throw error;
    }
  }
}
