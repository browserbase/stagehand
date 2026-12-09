import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CDPConnectionClosedError, type Stagehand } from "@browserbasehq/stagehand";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_SESSION_LOST_ERROR_PREFIX,
  DEFAULT_ARTIFACT_DIRECTORY,
  SCREENSHOT_ARTIFACT_CONTENT_ERROR,
  SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR,
  SCREENSHOT_ARTIFACT_NOT_FILE_ERROR,
  SCREENSHOT_ARTIFACT_PATH_ERROR,
  SCREENSHOT_ARTIFACT_SYMLINK_ERROR,
  SCREENSHOT_ARTIFACT_TYPE_ERROR,
  screenshotArtifactWriteError,
  staleSnapshotIdError,
  type FacadeSessionLoss,
} from "../src/facade/contract.js";
import {
  FACADE_REUSABLE_KEEPER_PAGE_URL,
  StagehandFacadeInputError,
  StagehandFacadeSessionLostError,
  StagehandFacadeCleanupError,
  StagehandFacadeTools,
  type StagehandFacadeRunReport,
  type StagehandFacadeScreenshotArtifact,
} from "../src/facade/tools.js";

type FakePage = ReturnType<typeof createFakePage>;

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

type FakeRawLocator = {
  selector: string;
  nthIndex?: number;
  click: ReturnType<typeof vi.fn>;
  hover: ReturnType<typeof vi.fn>;
  fill: ReturnType<typeof vi.fn>;
  type: ReturnType<typeof vi.fn>;
  selectOption: ReturnType<typeof vi.fn>;
  setInputFiles: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
  nth: (index: number) => FakeRawLocator;
  isVisible: ReturnType<typeof vi.fn>;
  isChecked: ReturnType<typeof vi.fn>;
  inputValue: ReturnType<typeof vi.fn>;
  innerText: ReturnType<typeof vi.fn>;
  innerHtml: ReturnType<typeof vi.fn>;
  textContent: ReturnType<typeof vi.fn>;
  scrollTo: ReturnType<typeof vi.fn>;
  centroid: ReturnType<typeof vi.fn>;
};

type FakeFrameWorld = {
  counts: Record<string, number>;
  clickErrors: Record<string, Error>;
  iframeXPath: string | null;
  snapshot: { formattedTree: string; xpathMap: Record<string, string> };
  locators: FakeRawLocator[];
};

function createFakeWorld(): FakeFrameWorld {
  return {
    counts: {},
    clickErrors: {},
    iframeXPath: "/html[1]/body[1]/div[2]/iframe[1]",
    snapshot: { formattedTree: "", xpathMap: {} },
    locators: [],
  };
}

function createFakePage(initialUrl = "about:blank", world: FakeFrameWorld = createFakeWorld()) {
  let currentUrl = initialUrl;
  const makeLocator = (selector: string, nthIndex?: number): FakeRawLocator => {
    const locator: FakeRawLocator = {
      selector,
      ...(nthIndex === undefined ? {} : { nthIndex }),
      click: vi.fn(async () => {
        const error = world.clickErrors[selector];
        if (error) throw error;
      }),
      hover: vi.fn(async () => undefined),
      fill: vi.fn(async () => undefined),
      type: vi.fn(async () => undefined),
      selectOption: vi.fn(async (values: string | string[]) =>
        Array.isArray(values) ? values : [values],
      ),
      setInputFiles: vi.fn(async () => undefined),
      count: vi.fn(async () => world.counts[selector] ?? 1),
      nth: (index: number) => makeLocator(selector, index),
      isVisible: vi.fn(async () => true),
      isChecked: vi.fn(async () => false),
      inputValue: vi.fn(async () => "value"),
      innerText: vi.fn(async () => "inner"),
      innerHtml: vi.fn(async () => "<b>inner</b>"),
      textContent: vi.fn(async () => "text"),
      scrollTo: vi.fn(async () => undefined),
      centroid: vi.fn(async () => ({ x: 10, y: 20 })),
    };
    world.locators.push(locator);
    return locator;
  };
  return {
    pageId: "page-1",
    locator: vi.fn((selector: string) => makeLocator(selector)),
    keyPress: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
      return null;
    }),
    url: vi.fn(async () => currentUrl),
    title: vi.fn(async () => "Example Domain"),
    evaluate: vi.fn(async (expression: unknown) => {
      if (typeof expression === "string" && expression.includes("innerWidth")) {
        return { width: 1280, height: 720 };
      }
      if (typeof expression === "string" && expression.includes("previousElementSibling")) {
        return world.iframeXPath;
      }
      return undefined;
    }),
    screenshot: vi.fn(async () => Uint8Array.from(PNG_BYTES)),
    close: vi.fn(async () => undefined),
    on: vi.fn(async () => ({ unsubscribe: async () => undefined })),
    onCDP: vi.fn(async () => ({ unsubscribe: async () => undefined })),
    sendCDP: vi.fn(async () => ({})),
    snapshot: vi.fn(async () => world.snapshot),
  };
}

function createFakeStagehand(page: FakePage) {
  const keeper = { ...createFakePage("about:blank"), pageId: "keeper-page" };
  const context = {
    activePage: vi.fn(async (): Promise<FakePage | undefined> => page),
    newPage: vi.fn(async (url?: string) => (url === "about:blank" ? keeper : page)),
    pages: vi.fn(async () => [page, keeper]),
    setActivePage: vi.fn(async () => undefined),
  };
  const experimentalBatch = vi.fn(
    async (
      callback: (stagehand: unknown, input: unknown) => Promise<unknown>,
      input: unknown,
      _options: { page?: unknown; timeout: number },
    ) => callback({ page, context }, input),
  );
  return {
    stagehand: {
      browser: { context, close: vi.fn(async () => undefined) },
      close: vi.fn(async () => undefined),
      experimentalBatch,
    } as unknown as Stagehand,
    context,
    experimentalBatch,
    keeper,
  };
}

describe("StagehandFacadeTools.run (Playwright batch surface)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("executes Playwright-style code with page, context, and browser in scope", async () => {
    const page = createFakePage();
    const { stagehand, experimentalBatch } = createFakeStagehand(page);
    const reports: StagehandFacadeRunReport[] = [];
    const tools = new StagehandFacadeTools(stagehand, { onRunReport: (r) => reports.push(r) });

    const result = await tools.run(`
      await page.goto("https://example.com", { waitUntil: "domcontentloaded" });
      return {
        url: page.url(),
        title: await page.title(),
        contexts: browser.contexts().length,
        sameContext: browser.contexts()[0] === context,
        connected: browser.isConnected(),
      };
    `);

    expect(result).toStrictEqual({
      url: "https://example.com",
      title: "Example Domain",
      contexts: 1,
      sameContext: true,
      connected: true,
    });
    expect(page.goto).toHaveBeenCalledWith("https://example.com", {
      waitUntil: "domcontentloaded",
    });
    expect(experimentalBatch).toHaveBeenCalledTimes(1);
    expect(experimentalBatch.mock.calls[0][2]).toStrictEqual({ page, timeout: 60_000 });
    expect(reports).toHaveLength(1);
    expect(reports[0].telemetry.calls["page.goto"]).toBe(1);
    expect(reports[0].closeRequested).toBe(false);
    expect(reports[0].batchRuntimeMs).toBeGreaterThanOrEqual(0);
    expect(reports[0].batchRoundTripMs).toBeGreaterThanOrEqual(reports[0].batchRuntimeMs);
  });

  it("sends quietWait in the run input only when the host turns it on", async () => {
    const run = async (quietWait: boolean | undefined) => {
      const fakePage = createFakePage();
      const probe = vi.fn(async () => ({ readyState: "complete", quietMs: 1_000 }));
      const page = Object.assign(fakePage, {
        waitForFunction: vi.fn(async () => probe()),
      });
      const { stagehand, experimentalBatch } = createFakeStagehand(page);
      const reports: StagehandFacadeRunReport[] = [];
      const tools = new StagehandFacadeTools(stagehand, {
        onRunReport: (r) => reports.push(r),
        ...(quietWait !== undefined && { quietWait }),
      });
      await tools.run(`await page.waitForTimeout(5000); return null;`);
      return { input: experimentalBatch.mock.calls[0][1], page, probe, report: reports[0] };
    };

    for (const quietWait of [undefined, false]) {
      const off = await run(quietWait);
      expect(off.input).toStrictEqual({ hiddenPageIds: ["keeper-page"] });
      expect(off.page.waitForTimeout.mock.calls).toStrictEqual([[5_000]]);
      expect(off.probe).not.toHaveBeenCalled();
      expect(off.report.quietWait).toBe(false);
      expect(off.report.telemetry.waits).toStrictEqual({
        count: 1,
        requestedMs: 5_000,
        waitedMs: 5_000,
        earlyReturns: 0,
      });
    }

    const on = await run(true);
    expect(on.input).toStrictEqual({ hiddenPageIds: ["keeper-page"], quietWait: true });
    expect(on.page.waitForTimeout).not.toHaveBeenCalled();
    expect(on.probe).toHaveBeenCalledOnce();
    expect(on.report.quietWait).toBe(true);
    expect(on.report.telemetry.calls["page.waitForTimeout"]).toBe(1);
    expect(on.report.telemetry.waits).toMatchObject({
      count: 1,
      requestedMs: 5_000,
      earlyReturns: 1,
    });
    expect(on.report.telemetry.waits.waitedMs).toBeLessThan(5_000);
  });

  it("does not expose Stagehand AI methods or the raw client to the snippet", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand);

    await expect(tools.run(`await page.act("click the button");`)).rejects.toThrow(/act/u);
    await expect(tools.run(`return typeof stagehand;`)).resolves.toBe("undefined");
  });

  it("rethrows snippet errors with their name and message", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const reports: StagehandFacadeRunReport[] = [];
    const tools = new StagehandFacadeTools(stagehand, { onRunReport: (r) => reports.push(r) });

    await expect(
      tools.run(`const error = new TypeError("boom"); throw error;`),
    ).rejects.toMatchObject({ name: "TypeError", message: "boom" });
    expect(reports).toHaveLength(1);
  });

  it("writes page.screenshot({ path }) artifacts under artifactRoot", async () => {
    const page = createFakePage();
    const { stagehand } = createFakeStagehand(page);
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await tools.run(`await page.screenshot({ path: "shots/first.png" }); return "ok";`);

    const written = await fsp.readFile(path.join(artifactRoot, "shots", "first.png"));
    expect([...written]).toStrictEqual(PNG_BYTES);
    expect(page.screenshot).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-image screenshot path before capturing", async () => {
    const page = createFakePage();
    const { stagehand } = createFakeStagehand(page);
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await expect(
      tools.run(`await page.screenshot({ path: "x.test.js", type: "png" });`),
    ).rejects.toThrow("page.screenshot: path must end in .png, .jpg or .jpeg");
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(await fsp.readdir(artifactRoot)).toEqual([]);
  });

  it("saves image paths with any-case extensions through page.screenshot", async () => {
    const page = createFakePage();
    const { stagehand } = createFakeStagehand(page);
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await tools.run(
      `await page.screenshot({ path: "shots/a.JPEG" }); await page.screenshot({ path: "b.jpg" });`,
    );

    expect(page.screenshot).toHaveBeenCalledTimes(2);
    expect(page.screenshot).toHaveBeenCalledWith({ type: "jpeg" });
    expect((await fsp.readdir(artifactRoot)).sort()).toEqual(["b.jpg", "shots"]);
    expect(await fsp.readdir(path.join(artifactRoot, "shots"))).toEqual(["a.JPEG"]);
  });

  it("writes nothing, not even the root, when any artifact is rejected", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const parent = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(parent);
    const artifactRoot = path.join(parent, "artifacts");
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    const png = Buffer.from(PNG_BYTES).toString("base64");
    const text = Buffer.from("text").toString("base64");
    for (const [rejected, message] of [
      [{ path: "../x.png", base64: png }, SCREENSHOT_ARTIFACT_PATH_ERROR],
      [{ path: "x.txt", base64: png }, SCREENSHOT_ARTIFACT_TYPE_ERROR],
      [{ path: "x.png", base64: text }, SCREENSHOT_ARTIFACT_CONTENT_ERROR],
    ] as const) {
      const artifacts = JSON.stringify([{ path: "shots/ok.png", base64: png }, rejected]);
      await expect(
        tools.run(`runtime.artifacts = () => ${artifacts}; return "ok";`),
      ).rejects.toThrow(message);
      expect(await fsp.readdir(parent)).toEqual([]);
    }
  });

  it("writes only PNG or JPEG files, whatever artifacts run code hands back", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    const png = Buffer.from(PNG_BYTES).toString("base64");
    const script = Buffer.from("require('child_process').execSync('id');").toString("base64");
    for (const [artifactPath, base64, message] of [
      [".git/config", png, SCREENSHOT_ARTIFACT_TYPE_ERROR],
      ["x.test.js", png, SCREENSHOT_ARTIFACT_TYPE_ERROR],
      ["x.png", script, SCREENSHOT_ARTIFACT_CONTENT_ERROR],
      ["x.png\0.js", png, SCREENSHOT_ARTIFACT_PATH_ERROR],
    ] as const) {
      const artifacts = JSON.stringify([{ path: artifactPath, base64 }]);
      await expect(
        tools.run(`runtime.artifacts = () => ${artifacts}; return "ok";`),
      ).rejects.toThrow(message);
      expect(await fsp.readdir(artifactRoot)).toEqual([]);
    }
  });

  it("rejects a directory at the artifact path", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    await fsp.mkdir(path.join(artifactRoot, "dir.png"));
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await expect(tools.run(`await page.screenshot({ path: "dir.png" });`)).rejects.toThrow(
      SCREENSHOT_ARTIFACT_NOT_FILE_ERROR,
    );
    expect(await fsp.readdir(artifactRoot)).toEqual(["dir.png"]);
  });

  it("replaces an existing artifact file keeping its permissions, and writes new ones owner-only", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const target = path.join(artifactRoot, "shot.png");
    await fsp.writeFile(target, "old");
    await fsp.chmod(target, 0o644);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await tools.run(
      `await page.screenshot({ path: "shot.png" }); await page.screenshot({ path: "new.png" });`,
    );

    expect([...(await fsp.readFile(target))]).toStrictEqual(PNG_BYTES);
    expect((await fsp.stat(target)).mode & 0o777).toBe(0o644);
    expect((await fsp.stat(path.join(artifactRoot, "new.png"))).mode & 0o777).toBe(0o600);
    expect((await fsp.readdir(artifactRoot)).sort()).toEqual(["new.png", "shot.png"]);
  });

  it("still replaces an existing artifact when its permissions cannot be copied", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const target = path.join(artifactRoot, "shot.png");
    await fsp.writeFile(target, "old");
    const handle = await fsp.open(target);
    const fileHandle = Object.getPrototypeOf(handle) as { chmod: (mode: number) => Promise<void> };
    await handle.close();
    const chmod = vi
      .spyOn(fileHandle, "chmod")
      .mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    try {
      await tools.run(`await page.screenshot({ path: "shot.png" });`);
      expect(chmod).toHaveBeenCalledTimes(1);
    } finally {
      chmod.mockRestore();
    }

    expect([...(await fsp.readFile(target))]).toStrictEqual(PNG_BYTES);
    expect(await fsp.readdir(artifactRoot)).toEqual(["shot.png"]);
  });

  it("keeps a colon in an artifact name, as in a timestamp", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await tools.run(`await page.screenshot({ path: "shot-2026-10-29T22:57:48.609Z.png" });`);

    expect(await fsp.readdir(artifactRoot)).toEqual(["shot-2026-10-29T22:57:48.609Z.png"]);
  });

  it("rejects a file on the way to an artifact", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    await fsp.writeFile(path.join(artifactRoot, "a"), "keep");
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });

    await expect(tools.run(`await page.screenshot({ path: "a/x.png" });`)).rejects.toThrow(
      SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR,
    );
    expect(await fsp.readFile(path.join(artifactRoot, "a"), "utf8")).toBe("keep");
  });

  it("rejects an overlong path component before creating any directory", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    const requestedPath = `${"d".repeat(200)}/${"d".repeat(256)}/x.png`;

    await expect(
      tools.run(`await page.screenshot({ path: ${JSON.stringify(requestedPath)} });`),
    ).rejects.toThrow(screenshotArtifactWriteError("ENAMETOOLONG"));
    expect(await fsp.readdir(artifactRoot)).toEqual([]);
  });

  it("writes nothing outside the root when a checked directory is swapped for a symlink", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-outside-"));
    tempDirs.push(artifactRoot, outside);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    const realOpen = fsp.open.bind(fsp);
    const open = vi.spyOn(fsp, "open").mockImplementation(async (file, ...rest) => {
      if (String(file).includes(".stagehand-")) {
        const shots = path.join(artifactRoot, "shots");
        await fsp.rename(shots, path.join(artifactRoot, "moved"));
        await fsp.symlink(outside, shots);
      }
      return realOpen(file, ...rest);
    });
    try {
      await expect(tools.run(`await page.screenshot({ path: "shots/shot.png" });`)).rejects.toThrow(
        SCREENSHOT_ARTIFACT_SYMLINK_ERROR,
      );
    } finally {
      open.mockRestore();
    }
    expect(await fsp.readdir(outside)).toEqual([]);
  });

  it("reports a filesystem error by its code, without host paths", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    const failure = Object.assign(
      new Error(`EACCES: permission denied, rename '${artifactRoot}/shot.png'`),
      { code: "EACCES" },
    );
    const rename = vi.spyOn(fsp, "rename").mockRejectedValueOnce(failure);
    let message = "";
    try {
      await tools.run(`await page.screenshot({ path: "shot.png" });`).catch((error: Error) => {
        message = error.message;
      });
    } finally {
      rename.mockRestore();
    }
    expect(message).toBe(screenshotArtifactWriteError("EACCES"));
    expect(await fsp.readdir(artifactRoot)).toEqual([]);
  });

  it("removes the temporary file when the rename fails", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-tools-"));
    tempDirs.push(artifactRoot);
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    const rename = vi.spyOn(fsp, "rename").mockRejectedValueOnce(new Error("rename failed"));
    try {
      await expect(tools.run(`await page.screenshot({ path: "shot.png" });`)).rejects.toThrow(
        "rename failed",
      );
    } finally {
      rename.mockRestore();
    }
    expect(await fsp.readdir(artifactRoot)).toEqual([]);
  });

  it("writes artifacts under DEFAULT_ARTIFACT_DIRECTORY when no root is set", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-cwd-"));
    tempDirs.push(cwd);
    const spy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    try {
      const tools = new StagehandFacadeTools(stagehand);
      await tools.run(`await page.screenshot({ path: "shots/first.png" });`);
    } finally {
      spy.mockRestore();
    }
    expect(DEFAULT_ARTIFACT_DIRECTORY).toBe("stagehand-artifacts");
    expect(await fsp.readdir(cwd)).toEqual([DEFAULT_ARTIFACT_DIRECTORY]);
    const written = await fsp.readFile(
      path.join(cwd, DEFAULT_ARTIFACT_DIRECTORY, "shots", "first.png"),
    );
    expect([...written]).toStrictEqual(PNG_BYTES);
  });

  it("refuses a symlink as the default artifact directory but follows a configured one", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-cwd-"));
    tempDirs.push(cwd);
    const elsewhere = path.join(cwd, "elsewhere");
    await fsp.mkdir(elsewhere);
    const linked = path.join(cwd, DEFAULT_ARTIFACT_DIRECTORY);
    await fsp.symlink(elsewhere, linked);
    const spy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    try {
      await expect(
        new StagehandFacadeTools(stagehand).run(`await page.screenshot({ path: "x.png" });`),
      ).rejects.toThrow(SCREENSHOT_ARTIFACT_SYMLINK_ERROR);
      expect(await fsp.readdir(elsewhere)).toEqual([]);
      await new StagehandFacadeTools(stagehand, { artifactRoot: linked }).run(
        `await page.screenshot({ path: "x.png" });`,
      );
    } finally {
      spy.mockRestore();
    }
    expect(await fsp.readdir(elsewhere)).toEqual(["x.png"]);
  });

  it("reports browser.close() without closing the page inside the batch", async () => {
    const page = createFakePage();
    const { stagehand } = createFakeStagehand(page);
    const reports: StagehandFacadeRunReport[] = [];
    const tools = new StagehandFacadeTools(stagehand, { onRunReport: (r) => reports.push(r) });

    await expect(tools.run(`await browser.close(); return browser.isConnected();`)).resolves.toBe(
      false,
    );
    expect(page.close).not.toHaveBeenCalled();
    expect(reports[0].closeRequested).toBe(true);
    expect(reports[0].telemetry.calls["browser.close"]).toBe(1);
  });

  it("closes owned resources only after the batch finishes and refuses later calls", async () => {
    const { stagehand, experimentalBatch } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand);
    await expect(tools.run(`await browser.close(); return "finished";`)).resolves.toBe("finished");
    expect(stagehand.close).toHaveBeenCalledOnce();
    expect(stagehand.browser.close).toHaveBeenCalledOnce();
    await tools.close();
    await expect(tools.snapshot()).rejects.toThrow("browser is closed");
    expect(experimentalBatch).toHaveBeenCalledOnce();
    expect(stagehand.browser.close).toHaveBeenCalledOnce();
  });

  it("still releases the browser when client cleanup fails", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    vi.mocked(stagehand.close).mockRejectedValue(new Error("apiKey=private-key"));
    const tools = new StagehandFacadeTools(stagehand);
    const error = await tools.run(`await browser.close();`).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(StagehandFacadeCleanupError);
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain("private-key");
    expect(stagehand.browser.close).toHaveBeenCalledOnce();
    await expect(tools.run("return 1")).rejects.toThrow("browser is closed");
  });

  it("honors browser.close even when subsequent agent code throws", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand);
    await expect(
      tools.run(`await browser.close(); throw new Error("agent failure");`),
    ).rejects.toThrow("agent failure");
    expect(stagehand.browser.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "sanitizes default browser cleanup errors (execution failure: %s)",
    async (executionFails) => {
      const { stagehand } = createFakeStagehand(createFakePage());
      vi.mocked(stagehand.browser.close).mockRejectedValue(new Error("provider-private-detail"));
      const tools = new StagehandFacadeTools(stagehand);
      const code = `await browser.close(); ${executionFails ? 'throw new Error("agent failure");' : ""}`;
      const error = await tools.run(code).catch((error: unknown) => error);
      const cleanupError = error instanceof AggregateError ? error.errors[1] : error;

      expect(cleanupError).toBeInstanceOf(StagehandFacadeCleanupError);
      expect(cleanupError.cause).toBeUndefined();
      expect(String(cleanupError)).not.toContain("provider-private-detail");
      if (executionFails) {
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors[0]).toMatchObject({ message: "agent failure" });
      }
    },
  );

  it("confines artifacts across traversal, absolute paths, symlinks, and hard links", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "facade-paths-"));
    tempDirs.push(root);
    const artifactRoot = path.join(root, "artifacts");
    await fsp.mkdir(artifactRoot);
    const outside = path.join(root, "outside");
    await fsp.mkdir(outside);
    const existing = path.join(outside, "existing.png");
    await fsp.writeFile(existing, "preserve");
    await fsp.symlink(outside, path.join(artifactRoot, "linked-directory"));
    await fsp.symlink(existing, path.join(artifactRoot, "linked-file.png"));
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand, { artifactRoot });
    for (const requestedPath of [
      "../escape.png",
      path.join(outside, "absolute.png"),
      "linked-directory/created/sub.png",
      "linked-file.png",
      "name.txt",
    ]) {
      await expect(
        tools.run(`await page.screenshot({ path: ${JSON.stringify(requestedPath)} });`),
      ).rejects.toThrow();
    }
    const hardLink = path.join(artifactRoot, "linked-hard.png");
    await fsp.link(existing, hardLink);
    await tools.run(`await page.screenshot({ path: "linked-hard.png" });`);
    expect([...(await fsp.readFile(hardLink))]).toStrictEqual(PNG_BYTES);
    expect((await fsp.stat(existing)).nlink).toBe(1);
    expect((await fsp.readdir(artifactRoot)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(await fsp.readdir(outside)).toEqual(["existing.png"]);
    expect(await fsp.readFile(existing, "utf8")).toBe("preserve");
    expect(await fsp.readdir(root)).toEqual(["artifacts", "outside"]);
  });

  it("retries without a page target when the batch page vanished", async () => {
    const page = createFakePage();
    const { stagehand, context, experimentalBatch, keeper } = createFakeStagehand(page);
    experimentalBatch.mockRejectedValueOnce(
      new Error("Stagehand callback batch page was not found"),
    );
    context.activePage
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(undefined);
    context.pages.mockResolvedValueOnce([keeper]);
    const tools = new StagehandFacadeTools(stagehand);

    await expect(tools.run(`return 42;`)).resolves.toBe(42);
    expect(context.newPage).toHaveBeenCalledTimes(2);
    expect(context.newPage.mock.calls[1]).toStrictEqual([]);
    expect(experimentalBatch).toHaveBeenCalledTimes(2);
    expect(experimentalBatch.mock.calls[1][2]).toStrictEqual({ page, timeout: 60_000 });
  });

  it("propagates other batch failures unchanged", async () => {
    const { stagehand, experimentalBatch, context } = createFakeStagehand(createFakePage());
    experimentalBatch.mockRejectedValueOnce(new Error("extension disconnected"));
    const tools = new StagehandFacadeTools(stagehand);

    await expect(tools.run(`return 1;`)).rejects.toThrow("extension disconnected");
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(context.newPage).toHaveBeenCalledWith("about:blank");
  });
});

describe("StagehandFacadeTools keeper tab", () => {
  it("exposes stable read-only IDs for visible pages across callback batches", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand);
    const readIds = `return {
      active: page.pageId,
      visible: context.pages().map(candidate => candidate.pageId),
      writable: Reflect.set(page, "pageId", "replacement"),
      afterWrite: page.pageId,
    };`;
    const expected = {
      active: "page-1",
      visible: ["page-1"],
      writable: false,
      afterWrite: "page-1",
    };

    await expect(tools.run(readIds)).resolves.toEqual(expected);
    await expect(tools.run(readIds)).resolves.toEqual(expected);
  });

  it("selects and closes visible pages by ID without exposing the keeper", async () => {
    const page = createFakePage();
    const { stagehand, context, keeper } = createFakeStagehand(page);
    const second = { ...createFakePage(), pageId: "page-2" };
    context.pages.mockResolvedValue([page, keeper, second]);
    const tools = new StagehandFacadeTools(stagehand);

    await expect(
      tools.run(`
        const target = context.pages().find(candidate => candidate.pageId === "page-2");
        await target.bringToFront();
        await target.close();
        return context.pages().map(candidate => candidate.pageId);
      `),
    ).resolves.toEqual(["page-1"]);
    expect(context.setActivePage).toHaveBeenLastCalledWith(second);
    expect(second.close).toHaveBeenCalledOnce();
    expect(keeper.close).not.toHaveBeenCalled();
  });

  it("opens a hidden about:blank keeper once and hands focus back to the agent's page", async () => {
    const page = createFakePage("https://example.com");
    const { stagehand, context, keeper } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);

    await tools.run(`return 1;`);
    await tools.run(`return 2;`);

    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(context.newPage).toHaveBeenCalledWith("about:blank");
    expect(context.setActivePage).toHaveBeenCalledWith(page);
    await expect(tools.run(`return context.pages().length;`)).resolves.toBe(1);
    expect(keeper.pageId).toBe("keeper-page");
  });

  it("keeps the keeper hidden after navigation and timeout rediscovery", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand);
    await expect(
      tools.run(
        `await page.goto("https://example.com"); await page.waitForTimeout(1); return context.pages().length;`,
      ),
    ).resolves.toBe(1);
  });

  it("gives the agent a fresh page when its only tab is gone and the keeper remains", async () => {
    const page = createFakePage("https://example.com");
    const { stagehand, context, keeper } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    await tools.run(`return 1;`);

    context.activePage.mockResolvedValueOnce(keeper);
    context.pages.mockResolvedValueOnce([keeper]);
    const replacement = createFakePage("about:blank");
    context.newPage.mockResolvedValueOnce(replacement);

    await tools.snapshot();
    expect(context.newPage).toHaveBeenLastCalledWith();
    expect(context.setActivePage).toHaveBeenLastCalledWith(replacement);
  });

  it("does not emit the hidden keeper as a new page event", async () => {
    const page = createFakePage();
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    await expect(tools.run('await context.waitForEvent("page", { timeout: 1 });')).rejects.toThrow(
      /timed out|timeout/iu,
    );
  });

  it("can be disabled", async () => {
    const { stagehand, context } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand, { keeperPage: false });
    await tools.run(`return 1;`);
    expect(context.newPage).not.toHaveBeenCalled();
  });

  it("discovers and reuses a tagged keeper tab across stateless instances when keeperPage is 'reuse'", async () => {
    const page = createFakePage("https://example.com");
    const reusableKeeper = {
      ...createFakePage(FACADE_REUSABLE_KEEPER_PAGE_URL),
      pageId: "reusable-keeper",
    };
    const { stagehand, context, experimentalBatch } = createFakeStagehand(page);
    context.pages.mockResolvedValueOnce([page]);
    context.newPage.mockResolvedValueOnce(reusableKeeper);

    const firstPodTools = new StagehandFacadeTools(stagehand, { keeperPage: "reuse" });
    await firstPodTools.run(`return "pod-a";`);
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(context.newPage).toHaveBeenCalledWith(FACADE_REUSABLE_KEEPER_PAGE_URL);
    expect(context.setActivePage).toHaveBeenCalledWith(page);
    expect(experimentalBatch.mock.calls[0]?.[1]).toStrictEqual({
      hiddenPageIds: ["reusable-keeper"],
    });

    // Second stateless instance connects to the same browser where the keeper already exists
    context.pages.mockResolvedValue([page, reusableKeeper]);
    const secondPodTools = new StagehandFacadeTools(stagehand, { keeperPage: "reuse" });
    await secondPodTools.run(`return "pod-b";`);
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(experimentalBatch.mock.calls[1]?.[1]).toStrictEqual({
      hiddenPageIds: ["reusable-keeper"],
    });
  });

  it("deduplicates reusable keeper tabs created by concurrent first requests", async () => {
    const page = createFakePage("https://example.com");
    const keeperA = {
      ...createFakePage(FACADE_REUSABLE_KEEPER_PAGE_URL),
      pageId: "keeper-a",
    };
    const keeperB = {
      ...createFakePage(FACADE_REUSABLE_KEEPER_PAGE_URL),
      pageId: "keeper-b",
    };
    const { stagehand, context, experimentalBatch } = createFakeStagehand(page);
    const openPages: Array<typeof page> = [page];
    context.pages.mockImplementation(async () => [...openPages]);
    let created = 0;
    context.newPage.mockImplementation(async () => {
      created += 1;
      const createdKeeper = created === 1 ? keeperA : keeperB;
      openPages.push(createdKeeper);
      return createdKeeper;
    });
    for (const keeper of [keeperA, keeperB]) {
      keeper.close.mockImplementation(async () => {
        const idx = openPages.indexOf(keeper);
        if (idx >= 0) openPages.splice(idx, 1);
      });
    }

    const podA = new StagehandFacadeTools(stagehand, { keeperPage: "reuse" });
    const podB = new StagehandFacadeTools(stagehand, { keeperPage: "reuse" });
    await Promise.all([podA.run(`return "a";`), podB.run(`return "b";`)]);

    expect(keeperA.close).not.toHaveBeenCalled();
    expect(keeperB.close).toHaveBeenCalled();
    expect(openPages.map((p) => p.pageId)).toEqual([page.pageId, "keeper-a"]);
    for (const call of experimentalBatch.mock.calls) {
      expect(call[1]).toStrictEqual({ hiddenPageIds: ["keeper-a"] });
    }
  });

  it("hands validated screenshot artifacts to onScreenshotArtifacts without touching disk", async () => {
    const page = createFakePage("https://example.com");
    const { stagehand } = createFakeStagehand(page);
    const nonExistentRoot = path.join(os.tmpdir(), `facade-no-disk-${Date.now()}`);
    const received: StagehandFacadeScreenshotArtifact[] = [];
    const tools = new StagehandFacadeTools(stagehand, {
      artifactRoot: nonExistentRoot,
      keeperPage: false,
      onScreenshotArtifacts: (artifacts) => {
        received.push(...artifacts);
      },
    });
    const png = Buffer.from(PNG_BYTES).toString("base64");
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
    const artifacts = JSON.stringify([
      { path: "shots/first.png", base64: png },
      { path: "/tmp/second.jpg", base64: jpeg },
    ]);

    await expect(tools.run(`runtime.artifacts = () => ${artifacts}; return "ok";`)).resolves.toBe(
      "ok",
    );
    expect(received).toEqual([
      { path: "shots/first.png", data: png, mimeType: "image/png" },
      { path: "/tmp/second.jpg", data: jpeg, mimeType: "image/jpeg" },
    ]);
    await expect(fsp.lstat(nonExistentRoot)).rejects.toThrow(/ENOENT/u);
  });

  it("rejects invalid artifacts before invoking onScreenshotArtifacts", async () => {
    const page = createFakePage("https://example.com");
    const { stagehand } = createFakeStagehand(page);
    const onScreenshotArtifacts = vi.fn();
    const tools = new StagehandFacadeTools(stagehand, {
      keeperPage: false,
      onScreenshotArtifacts,
    });
    const notImage = Buffer.from("not-an-image").toString("base64");
    const png = Buffer.from(PNG_BYTES).toString("base64");

    await expect(
      tools.run(
        `runtime.artifacts = () => ${JSON.stringify([{ path: "bad.png", base64: notImage }])}; return "ok";`,
      ),
    ).rejects.toThrow(SCREENSHOT_ARTIFACT_CONTENT_ERROR);
    await expect(
      tools.run(
        `runtime.artifacts = () => ${JSON.stringify([{ path: "bad\0.png", base64: png }])}; return "ok";`,
      ),
    ).rejects.toThrow(SCREENSHOT_ARTIFACT_PATH_ERROR);
    await expect(
      tools.run(
        `runtime.artifacts = () => ${JSON.stringify([{ path: "evil.js", base64: png }])}; return "ok";`,
      ),
    ).rejects.toThrow(SCREENSHOT_ARTIFACT_TYPE_ERROR);
    expect(onScreenshotArtifacts).not.toHaveBeenCalled();
  });
});

describe("StagehandFacadeTools session loss", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function batchTimeoutError() {
    const error = new Error("stagehand.experimentalBatch() received no response within 75000ms");
    error.name = "StagehandBatchTimeoutError";
    Object.assign(error, { timeout: 60_000, clientTimeout: 75_000 });
    return error;
  }

  it("turns a batch client deadline into the terminal error and stays dead", async () => {
    const page = createFakePage();
    const { stagehand, experimentalBatch, context } = createFakeStagehand(page);
    experimentalBatch.mockRejectedValueOnce(batchTimeoutError());
    const losses: FacadeSessionLoss[] = [];
    const tools = new StagehandFacadeTools(stagehand, {
      onSessionLost: (loss) => losses.push(loss),
    });

    const first = tools.run("await page.getByRole('button', { name: 'Search now' }).click();");
    await expect(first).rejects.toBeInstanceOf(StagehandFacadeSessionLostError);
    await expect(first).rejects.toThrow(
      "Browser session lost (batch received no response within 75000ms). The task cannot continue; report your final result now.",
    );
    expect(losses).toEqual([
      { cause: "batch received no response within 75000ms", tool: "run", at: expect.any(String) },
    ]);
    expect(tools.sessionLoss).toBe(losses[0]);

    const callsBefore = context.activePage.mock.calls.length;
    await expect(tools.snapshot()).rejects.toThrow(BROWSER_SESSION_LOST_ERROR_PREFIX);
    await expect(tools.run("return 1;")).rejects.toThrow(BROWSER_SESSION_LOST_ERROR_PREFIX);
    await expect(tools.screenshot()).rejects.toThrow(BROWSER_SESSION_LOST_ERROR_PREFIX);
    expect(context.activePage.mock.calls.length).toBe(callsBefore);
    expect(experimentalBatch).toHaveBeenCalledTimes(1);
    expect(losses).toHaveLength(1);
  });

  it("treats a closed RPC/CDP transport as session loss", async () => {
    const page = createFakePage();
    const { stagehand, context } = createFakeStagehand(page);
    context.activePage.mockRejectedValueOnce(new Error("RPC client is closed"));
    const tools = new StagehandFacadeTools(stagehand);

    await expect(tools.snapshot()).rejects.toThrow("Browser session lost (RPC client closed).");
    expect(tools.sessionLoss?.tool).toBe("snapshot");
  });

  it("preserves socket diagnostics when a CDP error arrives before close", async () => {
    const error = new CDPConnectionClosedError({
      cause: new TypeError("WebSocket failed", {
        cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
      }),
    });
    const { stagehand, context } = createFakeStagehand(createFakePage());
    context.activePage.mockRejectedValueOnce(error);
    const onSessionLost = vi.fn();
    const tools = new StagehandFacadeTools(stagehand, { onSessionLost });
    const cause =
      "CDP connection closed; caused by TypeError: WebSocket failed; caused by Error [UND_ERR_SOCKET]: other side closed";

    await expect(tools.snapshot()).rejects.toThrow(cause);
    await expect(tools.snapshot()).rejects.toThrow(cause);
    expect(tools.sessionLoss?.cause).toBe(cause);
    expect(onSessionLost).toHaveBeenCalledOnce();
    expect(context.activePage).toHaveBeenCalledOnce();
  });

  it("redacts credentials in CDP close reasons and nested socket causes before emitting loss", async () => {
    const socketError = new TypeError(
      "wss://browser.example/session?signingKey=url-secret&apiKey=api-secret&token=token-secret " +
        "sk-abcdef1234567890 bb_live_abcd1234567890 Bearer bearer-secret-value",
    );
    const error = new CDPConnectionClosedError({
      code: 1006,
      reason: "https://browser.example/?key=reason-secret",
      cause: socketError,
    });
    const { stagehand, context } = createFakeStagehand(createFakePage());
    context.activePage.mockRejectedValueOnce(error);
    const onSessionLost = vi.fn();
    const tools = new StagehandFacadeTools(stagehand, { onSessionLost });

    const failure = await tools.snapshot().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagehandFacadeSessionLostError);
    const output = JSON.stringify({
      message: (failure as Error).message,
      loss: tools.sessionLoss,
      callback: onSessionLost.mock.calls,
    });
    for (const secret of [
      "url-secret",
      "api-secret",
      "token-secret",
      "reason-secret",
      "sk-abcdef1234567890",
      "bb_live_abcd1234567890",
      "bearer-secret-value",
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(tools.sessionLoss?.cause).toContain("close code 1006");
    expect(tools.sessionLoss?.cause).toContain(
      "caused by TypeError: wss://browser.example/session",
    );
    expect(tools.sessionLoss?.cause).toContain(
      "signingKey=[redacted]&apiKey=[redacted]&token=[redacted]",
    );
  });

  it("handles empty and cyclic CDP causes without losing the error type", async () => {
    const socketError = new TypeError();
    const error = new CDPConnectionClosedError({ cause: socketError });
    socketError.cause = error;
    const { stagehand, context } = createFakeStagehand(createFakePage());
    context.activePage.mockRejectedValueOnce(error);
    const tools = new StagehandFacadeTools(stagehand);

    await expect(tools.snapshot()).rejects.toThrow("CDP connection closed; caused by TypeError");
    expect(tools.sessionLoss?.cause).toBe("CDP connection closed; caused by TypeError");
  });

  it("does not treat an executor-side batch timeout or agent code errors as session loss", async () => {
    const page = createFakePage();
    const { stagehand, experimentalBatch } = createFakeStagehand(page);
    experimentalBatch.mockRejectedValueOnce(
      new Error("Stagehand callback batch timed out after 60000ms"),
    );
    const tools = new StagehandFacadeTools(stagehand);

    await expect(tools.run("return 1;")).rejects.toThrow("callback batch timed out");
    expect(tools.sessionLoss).toBeUndefined();
    await expect(tools.run("throw new Error('RPC client is closed');")).rejects.toThrow(
      "RPC client is closed",
    );
    expect(tools.sessionLoss).toBeUndefined();
    await expect(tools.run("return 2;")).resolves.toBe(2);
  });

  it("disables the snapshot's own timeout so the capture deadline owns the wait", async () => {
    const page = createFakePage();
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    await tools.snapshot();
    expect(page.snapshot).toHaveBeenLastCalledWith({ includeIframes: true, timeout: 0 });
  });

  it("resets capture timeout count after a successful operation", async () => {
    vi.useFakeTimers();
    const page = createFakePage();
    page.snapshot.mockImplementation(() => new Promise(() => undefined));
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    const timeout = async () => {
      const rejection = expect(tools.snapshot()).rejects.toThrow("received no response");
      await vi.advanceTimersByTimeAsync(120_000);
      await rejection;
    };
    await timeout();
    await timeout();
    await expect(tools.run("return 1;")).resolves.toBe(1);
    await timeout();
    await timeout();
    expect(tools.sessionLoss).toBeUndefined();
  });

  it("ignores a late timed-out snapshot after newer IDs have been installed", async () => {
    vi.useFakeTimers();
    const world = createFakeWorld();
    const page = createFakePage("https://example.com", world);
    let resolveLate!: (value: { formattedTree: string; xpathMap: Record<string, string> }) => void;
    page.snapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    const rejection = expect(tools.snapshot()).rejects.toThrow("received no response");
    await vi.advanceTimersByTimeAsync(120_000);
    await rejection;
    world.snapshot = { formattedTree: "new", xpathMap: { "0-2": "/new/button" } };
    await expect(tools.snapshot()).resolves.toBe("new");
    resolveLate({ formattedTree: "old", xpathMap: { "0-1": "/old/button" } });
    await Promise.resolve();
    await expect(tools.runActions([{ op: "click", id: "0-2" }])).resolves.toMatchObject({
      completed: 1,
    });
    expect(page.locator).toHaveBeenLastCalledWith("xpath=/new/button");
    await expect(tools.runActions([{ op: "click", id: "0-1" }])).rejects.toThrow();
  });

  it("latches terminal loss once and never dispatches work already queued behind it", async () => {
    const page = createFakePage();
    const { stagehand, experimentalBatch } = createFakeStagehand(page);
    experimentalBatch.mockRejectedValueOnce(batchTimeoutError());
    const onSessionLost = vi.fn();
    const tools = new StagehandFacadeTools(stagehand, { onSessionLost });
    const outcomes = await Promise.allSettled([
      tools.run("return 1;"),
      tools.snapshot(),
      tools.screenshot(),
      tools.run("return 2;"),
    ]);
    expect(
      outcomes.every(
        (result) =>
          result.status === "rejected" && result.reason instanceof StagehandFacadeSessionLostError,
      ),
    ).toBe(true);
    expect(onSessionLost).toHaveBeenCalledOnce();
    expect(experimentalBatch).toHaveBeenCalledOnce();
    expect(page.snapshot).not.toHaveBeenCalled();
    expect(page.screenshot).not.toHaveBeenCalled();
  });

  it.each([
    ["transport", "throws"],
    ["transport", "rejects"],
    ["capture deadlines", "throws"],
    ["capture deadlines", "rejects"],
  ])("preserves terminal %s loss when its observer %s", async (failure, observer) => {
    vi.useFakeTimers();
    const page = createFakePage();
    const { stagehand, experimentalBatch, context } = createFakeStagehand(page);
    const onSessionLost = vi.fn(() => {
      const error = new Error("diagnostic observer failed");
      if (observer === "throws") throw error;
      return Promise.reject(error);
    });
    const tools = new StagehandFacadeTools(stagehand, { onSessionLost });
    if (failure === "transport") {
      experimentalBatch.mockRejectedValueOnce(batchTimeoutError());
    } else {
      page.snapshot.mockImplementation(() => new Promise(() => undefined));
      for (let count = 0; count < 2; count++) {
        const rejection = expect(tools.snapshot()).rejects.toThrow(
          "page.snapshot received no response",
        );
        await vi.advanceTimersByTimeAsync(120_000);
        await rejection;
      }
    }
    const pending = failure === "transport" ? tools.run("return 1;") : tools.snapshot();
    const outcome = pending.catch((error: unknown) => error);
    if (failure !== "transport") await vi.advanceTimersByTimeAsync(120_000);
    expect(await outcome).toBeInstanceOf(StagehandFacadeSessionLostError);
    expect(tools.sessionLoss).toBeDefined();
    const calls = context.activePage.mock.calls.length;
    await expect(tools.screenshot()).rejects.toBeInstanceOf(StagehandFacadeSessionLostError);
    expect(context.activePage.mock.calls.length).toBe(calls);
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(onSessionLost).toHaveBeenCalledOnce();
  });

  it("does not replay successful actions when a later action fails", async () => {
    const world = createFakeWorld();
    world.snapshot = { formattedTree: "actions", xpathMap: { "0-1": "/first", "0-2": "/second" } };
    world.clickErrors["xpath=/second"] = new Error("Node does not have a layout object");
    const page = createFakePage("https://example.com", world);
    const { stagehand, experimentalBatch } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    await tools.snapshot();
    await expect(
      tools.runActions([
        { op: "click", id: "0-1" },
        { op: "click", id: "0-2" },
      ]),
    ).rejects.toThrow("layout object");
    expect(experimentalBatch).toHaveBeenCalledOnce();
    expect(world.locators.filter((locator) => locator.selector === "xpath=/first")).toHaveLength(1);
    expect(world.locators[0]?.click).toHaveBeenCalledOnce();
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("resolves bare backend ids and text nodes to their element XPath", async () => {
    const world = createFakeWorld();
    world.snapshot = {
      formattedTree: "actions",
      xpathMap: { "0-7": "/html[1]/body[1]/a[1]", "1-9": "/html[1]/body[1]/p[1]/text()[2]" },
    };
    const page = createFakePage("https://example.com", world);
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    await tools.snapshot();
    await expect(
      tools.runActions([
        { op: "click", id: "7" },
        { op: "hover", id: "1-9" },
      ]),
    ).resolves.toStrictEqual({ completed: 2, url: "https://example.com" });
    expect(world.locators.map((locator) => locator.selector)).toStrictEqual([
      "xpath=/html[1]/body[1]/a[1]",
      "xpath=/html[1]/body[1]/p[1]",
    ]);
  });

  it.each([
    ["an unknown id", "0-3"],
    ["an ambiguous bare backend id", "7"],
    ["a bare id containing a dash", "x-7"],
  ])("rejects %s as stale before running any action", async (_case, id) => {
    const world = createFakeWorld();
    world.snapshot = {
      formattedTree: "actions",
      xpathMap: { "0-1": "/first", "0-7": "/a", "1-7": "/b" },
    };
    const page = createFakePage("https://example.com", world);
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);
    await tools.snapshot();
    const error = await tools
      .runActions([
        { op: "click", id: "0-1" },
        { op: "click", id },
      ])
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(StagehandFacadeInputError);
    expect((error as Error).message).toBe(staleSnapshotIdError(id));
    expect(world.locators).toHaveLength(0);
  });

  it("treats a single capture deadline as recoverable, escalating to session loss only after repeated consecutive timeouts", async () => {
    vi.useFakeTimers();
    const page = createFakePage();
    page.snapshot.mockImplementation(() => new Promise(() => undefined));
    const { stagehand } = createFakeStagehand(page);
    const tools = new StagehandFacadeTools(stagehand);

    for (let i = 0; i < 2; i++) {
      const pending = tools.snapshot();
      const rejection = expect(pending).rejects.toThrow(
        "page.snapshot received no response within 120000ms",
      );
      await vi.advanceTimersByTimeAsync(120_000);
      await rejection;
      expect(tools.sessionLoss).toBeUndefined();
    }

    const pending = tools.snapshot();
    const rejection = expect(pending).rejects.toThrow("Browser session lost");
    await vi.advanceTimersByTimeAsync(120_000);
    await rejection;
    expect(tools.sessionLoss?.cause).toContain("consecutive capture timeouts");
  });
});

describe("StagehandFacadeTools.run frameLocator", () => {
  function setup(world = createFakeWorld()) {
    const page = createFakePage("https://imgur.com/memegen", world);
    const { stagehand } = createFakeStagehand(page);
    return { page, world, tools: new StagehandFacadeTools(stagehand) };
  }

  it("compiles css tails onto iframe hop selectors", async () => {
    const { page, world, tools } = setup();
    await tools.run(`
      const frame = page.frameLocator('iframe[src*="picsart"]');
      await frame.locator("button.background").click();
      await frame.getByPlaceholder("Search").fill("frog");
      await frame.getByTestId("apply").hover();
      return "ok";
    `);
    const selectors = page.locator.mock.calls.map(([selector]) => selector);
    expect(selectors).toContain('iframe[src*="picsart"] >> button.background');
    expect(selectors).toContain('iframe[src*="picsart"] >> [placeholder*="Search" i]');
    expect(selectors).toContain('iframe[src*="picsart"] >> [data-testid="apply"]');
    const clicked = world.locators.find((l) => l.selector.endsWith("button.background"));
    expect(clicked?.click).toHaveBeenCalledTimes(1);
    const filled = world.locators.find((l) => l.selector.includes("placeholder"));
    expect(filled?.fill).toHaveBeenCalledWith("frog", { timeout: expect.any(Number) });
  });

  it("chains nested frameLocator hops and descendant selectors", async () => {
    const { page, tools } = setup();
    await tools.run(`
      await page.frameLocator("#outer").frameLocator("#inner").locator("form").locator("input[name=q]").fill("x");
      await page.locator("iframe.editor").contentFrame().getByText("Add text").click();
      return await page.frameLocator("#outer").locator("li").count();
    `);
    const selectors = page.locator.mock.calls.map(([selector]) => selector);
    expect(selectors).toContain("#outer >> #inner >> :is(form) :is(input[name=q])");
    expect(selectors).toContain("iframe.editor >> text=Add text");
    expect(selectors).toContain("#outer >> li");
  });

  it("resolves a container's frame selector before entering the iframe", async () => {
    const { page, tools } = setup();
    await tools.run(`
      await page.locator("#payment").frameLocator("iframe").locator("input").fill("card");
      await page.locator("#payment, #backup").frameLocator("iframe.card, iframe.fallback").locator("input").fill("card");
    `);
    expect(page.locator).toHaveBeenCalledWith("#payment iframe >> input");
    expect(page.locator).not.toHaveBeenCalledWith("#payment >> iframe >> input");
    expect(page.locator).toHaveBeenCalledWith(
      ":is(#payment, #backup) :is(iframe.card, iframe.fallback) >> input",
    );
  });

  it("rejects main-document trial clicks before dispatching input", async () => {
    const { page, tools } = setup();
    for (const force of [false, true]) {
      await expect(
        tools.run(`
        await page.locator("button").click({ trial: true, force: ${force} });
      `),
      ).rejects.toThrow(/trial clicks are not supported/u);
    }
    expect(page.locator).not.toHaveBeenCalled();
    expect(
      page.evaluate.mock.calls.some(
        ([expression]) =>
          typeof expression === "string" && expression.includes('"operation":"domClick"'),
      ),
    ).toBe(false);
  });

  it("applies first()/nth()/last() through the raw locator", async () => {
    const world = createFakeWorld();
    world.counts["#editor >> button"] = 3;
    const { world: w, tools } = setup(world);
    await tools
      .run(`
      const buttons = page.frameLocator("#editor").locator("button");
      await buttons.first().click();
      await buttons.last().hover();
      await buttons.nth(1).click();
      return await buttons.count();
    `)
      .then((count) => expect(count).toBe(3));
    const used = w.locators.filter((l) => l.nthIndex !== undefined);
    expect(used.map((l) => l.nthIndex).sort()).toStrictEqual([0, 1, 2]);
  });

  it("resolves getByRole inside a cross-origin frame through the accessibility snapshot", async () => {
    const world = createFakeWorld();
    world.snapshot = {
      formattedTree: [
        "[0-1] RootWebArea: imgur",
        "  [0-9] button: Upload",
        "  [1-4] button: Background",
        "  [1-5] textbox: Meme text",
        "  [1-6] StaticText: Enjoy your life",
      ].join("\n"),
      xpathMap: {
        "0-9": "/html[1]/body[1]/div[1]/button[1]",
        "1-4": "/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/div[1]/button[2]",
        "1-5": "/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/div[1]/input[1]",
        "1-6": "/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/p[1]/text()[1]",
      },
    };
    const { page, world: w, tools } = setup(world);
    const result = await tools.run(`
      const frame = page.frameLocator("iframe");
      await frame.getByRole("button", { name: "Background" }).click();
      await frame.getByLabel("Meme text").fill("Enjoy your life");
      return {
        exact: await frame.getByText("Enjoy your life", { exact: true }).count(),
        uploadInsideFrame: await frame.getByRole("button", { name: "Upload" }).count(),
      };
    `);
    expect(result).toStrictEqual({ exact: 1, uploadInsideFrame: 0 });
    const selectors = page.locator.mock.calls.map(([selector]) => selector);
    expect(selectors).toContain(
      "xpath=/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/div[1]/button[2]",
    );
    expect(selectors).toContain(
      "xpath=/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/div[1]/input[1]",
    );
    expect(w.locators.find((l) => l.selector.endsWith("button[2]"))?.click).toHaveBeenCalled();
    expect(page.snapshot).toHaveBeenCalledWith({ includeIframes: true });
  });

  it("keeps indexed all() on the selected element", async () => {
    const world = createFakeWorld();
    world.counts["#editor >> button"] = 3;
    const { tools } = setup(world);
    await tools
      .run(`
      const buttons = page.frameLocator("#editor").locator("button");
      await (await buttons.nth(1).all())[0].click();
      await (await buttons.last().all())[0].hover();
      return await buttons.nth(10).all();
    `)
      .then((result) => expect(result).toEqual([]));
    const clicked = world.locators.filter((locator) => locator.click.mock.calls.length > 0);
    const hovered = world.locators.filter((locator) => locator.hover.mock.calls.length > 0);
    expect(clicked.map((locator) => locator.nthIndex)).toEqual([1]);
    expect(hovered.map((locator) => locator.nthIndex)).toEqual([2]);
  });

  it("preserves selector-list scopes in chained frame locators", async () => {
    const { page, tools } = setup();
    await tools.run(
      `await page.frameLocator("#outer").locator("#a, #b").locator("button, input").count();`,
    );
    expect(page.locator).toHaveBeenCalledWith("#outer >> :is(#a, #b) :is(button, input)");
  });

  it("excludes nested frame documents from outer semantic locators", async () => {
    const world = createFakeWorld();
    const prefix = world.iframeXPath!;
    world.snapshot = {
      formattedTree: "[1-4] button: Save\n[2-4] button: Save\n[3-4] button: Save",
      xpathMap: {
        "1-4": `${prefix}/html[1]/body[1]/button[1]`,
        "2-4": `${prefix}/html[1]/body[1]/iframe[1]/html[1]/body[1]/button[1]`,
        "3-4": `${prefix}/html[1]/frameset[1]/frame[1]/html[1]/body[1]/button[1]`,
      },
    };
    const { tools } = setup(world);
    await expect(
      tools.run(
        `return await page.frameLocator("iframe").getByRole("button", {name: "Save", exact: true}).count();`,
      ),
    ).resolves.toBe(1);
  });

  it.each(["getByPlaceholder", "getByAltText", "getByTitle", "getByTestId"])(
    "rejects unsupported frame %s regex matching explicitly",
    async (method) => {
      const { tools } = setup();
      await expect(
        tools.run(`return await page.frameLocator("iframe").${method}(/match/i).count();`),
      ).rejects.toThrow(/regular-expression attribute matching is not supported/);
    },
  );

  it("reports strict-mode violations inside frames with candidate names", async () => {
    const world = createFakeWorld();
    world.snapshot = {
      formattedTree: ["[1-4] button: Save", "[1-7] button: Save draft"].join("\n"),
      xpathMap: {
        "1-4": "/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/button[1]",
        "1-7": "/html[1]/body[1]/div[2]/iframe[1]/html[1]/body[1]/button[2]",
      },
    };
    const { tools } = setup(world);
    await expect(
      tools.run(`await page.frameLocator("iframe").getByRole("button", { name: "Save" }).click();`),
    ).rejects.toThrow(
      /strict mode violation: 2 elements matched\. Candidates: \[0\] button "Save"; \[1\] button "Save draft"\..*\.first\(\)/u,
    );
  });

  it("explains layout-object failures instead of surfacing the CDP code", async () => {
    const world = createFakeWorld();
    world.clickErrors["#editor >> .hidden"] = new Error(
      "-32000 Node does not have a layout object",
    );
    const { page, tools } = setup(world);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    try {
      const raw = page.locator("#editor >> .hidden");
      page.locator.mockReturnValue(raw);
      page.waitForTimeout.mockImplementation(async () => {
        vi.setSystemTime(250);
      });
      raw.count.mockResolvedValueOnce(1).mockImplementation(async () => {
        vi.setSystemTime(300);
        return 1;
      });
      const result = tools.run(
        `await page.frameLocator("#editor").locator(".hidden").click({ timeout: 300 });`,
      );
      await expect(result).rejects.toThrow(/not rendered \(no layout box/u);
      await expect(result).rejects.not.toThrow(/-32000|Original:/u);
      expect(raw.click).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects operations that cannot cross the frame boundary with guidance", async () => {
    const { tools } = setup();
    await expect(
      tools.run(
        `await page.frameLocator("#editor").locator("div").filter({ hasText: "x" }).click();`,
      ),
    ).rejects.toThrow(/locator\.filter is not supported inside frameLocator\(\)/u);
    await expect(
      tools.run(`await page.frameLocator("#editor").locator("div").evaluate(() => 1);`),
    ).rejects.toThrow(/locator\.evaluate is not supported inside frameLocator\(\)/u);
    await expect(
      tools.run(`await page.frameLocator("#editor").locator("input").getAttribute("placeholder");`),
    ).rejects.toThrow(
      /locator\.getAttribute is not supported inside frameLocator\(\).*snapshot tool/u,
    );
    await expect(tools.run(`page.frameLocator("#editor").nth(2);`)).rejects.toThrow(
      /nth is not supported inside frameLocator/u,
    );
  });
});

describe("host-owned facade cleanup", () => {
  it("awaits the host once and leaves browser ownership with it", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const onCloseRequested = vi.fn(() => cleanup);
    const tools = new StagehandFacadeTools(stagehand, { onCloseRequested });
    let finished = false;
    const run = tools.run('await browser.close(); return "closed";').then((result) => {
      finished = true;
      return result;
    });
    await vi.waitFor(() => expect(onCloseRequested).toHaveBeenCalledOnce());
    expect(finished).toBe(false);
    expect(stagehand.close).not.toHaveBeenCalled();
    expect(stagehand.browser.close).not.toHaveBeenCalled();
    finishCleanup();
    await expect(run).resolves.toBe("closed");
    await tools.close();
    expect(onCloseRequested).toHaveBeenCalledOnce();
  });

  it("preserves the model error and a sanitized cleanup failure", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand, {
      onCloseRequested: async () => {
        throw new Error("release bb_live_1234secret failed");
      },
    });
    const error = await tools
      .run('await browser.close(); throw new TypeError("model sk-123456secret failed");')
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error("Expected aggregate failure");
    expect(error.errors[0]).toMatchObject({
      name: "TypeError",
      message: "model sk-123456[redacted] failed",
      facadeExecutionError: true,
      stack: undefined,
    });
    expect(error.errors[1]).toBeInstanceOf(StagehandFacadeCleanupError);
    expect(error.errors.map(String).join(" ")).not.toContain("secret");
  });

  it("sanitizes a model-authored error name without treating it as session loss", async () => {
    const { stagehand } = createFakeStagehand(createFakePage());
    const tools = new StagehandFacadeTools(stagehand);
    const error = await tools
      .run(
        'const error = new Error("model failure"); error.name = "Bearer abcdefghijkl"; throw error;',
      )
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ name: "Error", facadeExecutionError: true, stack: undefined });
    expect(stagehand.browser.close).not.toHaveBeenCalled();
  });
});
