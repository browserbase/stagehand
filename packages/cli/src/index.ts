/**
 * Browse CLI - Browser automation for AI agents
 *
 * Usage:
 *   browse [options] <command> [args...]
 *
 * The CLI runs a daemon process that maintains browser state between commands.
 * Multiple sessions can run simultaneously using --session <name> or BROWSE_SESSION env var.
 */

import { Command, Option } from "commander";
import { Stagehand } from "@browserbasehq/stagehand";
import { V3Context } from "@browserbasehq/stagehand/lib/v3/understudy/context.js";
import { promises as fs } from "fs";
import * as path from "path";
import * as os from "os";
import * as net from "net";
import { spawn } from "child_process";
import * as readline from "readline";
import WebSocket from "ws";
import { version as VERSION } from "../package.json";
import {
  DEFAULT_LOCAL_CONFIG,
  getLocalModeHint,
  type LocalBrowserLaunchOptions,
  type LocalConfig,
  type LocalInfo,
  resolveLocalStrategy,
} from "./local-strategy";
import { discoverLocalCdp } from "./local-cdp-discovery";
import { resolveWsTarget } from "./resolve-ws";
import {
  executeCdpCommand,
  parseRef,
  type CdpExecuteEnv,
  type RefMap,
} from "./cdp-actions";
import { setBrowseCliContext } from "./cdp-context";
import type { CDPSession } from "./cdp-injected.js";
import { setNetworkSessionLabel } from "./cdp-network";

const program = new Command();

// Type aliases
type BrowseContext = Stagehand["context"];

// ==================== DAEMON INFRASTRUCTURE ====================

const SOCKET_DIR = os.tmpdir();

function getSocketPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.sock`);
}

function getLockPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.lock`);
}

/**
 * Acquire an exclusive lock for daemon operations.
 * Uses O_EXCL for atomic file creation to prevent race conditions.
 */
async function acquireLock(
  session: string,
  timeoutMs: number = 10000,
): Promise<boolean> {
  const lockPath = getLockPath(session);
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    try {
      // O_EXCL ensures atomic creation - fails if file exists
      const handle = await fs.open(lockPath, "wx");
      await handle.write(String(process.pid));
      await handle.close();
      return true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        // Lock exists - check if holder is still alive
        try {
          const holderPid = parseInt(await fs.readFile(lockPath, "utf-8"));
          process.kill(holderPid, 0); // Throws if process doesn't exist
          // Process exists, wait and retry
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          // Lock holder is dead, remove stale lock
          try {
            await fs.unlink(lockPath);
          } catch {}
        }
        continue;
      }
      throw err;
    }
  }
  return false;
}

async function releaseLock(session: string): Promise<void> {
  try {
    await fs.unlink(getLockPath(session));
  } catch {}
}

/**
 * Check if a socket is actually connectable (not just exists on disk).
 */
async function isSocketConnectable(
  socketPath: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const client = net.createConnection(socketPath);
    const timeout = setTimeout(() => {
      client.destroy();
      resolve(false);
    }, timeoutMs);

    client.on("connect", () => {
      clearTimeout(timeout);
      client.destroy();
      resolve(true);
    });

    client.on("error", () => {
      clearTimeout(timeout);
      resolve(false);
    });
  });
}

/**
 * Wait for socket to become connectable with exponential backoff.
 */
async function waitForSocketReady(
  socketPath: string,
  timeoutMs: number,
): Promise<void> {
  const startTime = Date.now();
  let delay = 50;

  while (Date.now() - startTime < timeoutMs) {
    if (await isSocketConnectable(socketPath, 500)) return;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 1.5, 500);
  }
  throw new Error(`Socket not ready after ${timeoutMs}ms`);
}

function getPidPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.pid`);
}

function getWsPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.ws`);
}

function getChromePidPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.chrome.pid`);
}

function getModePath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.mode`);
}

function getModeOverridePath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.mode-override`);
}

function getContextPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.context`);
}

function getConnectPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.connect`);
}

function getLocalConfigPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.local-config`);
}

function getLocalInfoPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.local-info`);
}

function getSessionParamsPath(session: string): string {
  return path.join(SOCKET_DIR, `browse-${session}.session-params`);
}

// ==================== LOCAL STRATEGY CONFIG ====================

async function readLocalConfig(session: string): Promise<LocalConfig> {
  try {
    const raw = await fs.readFile(getLocalConfigPath(session), "utf-8");
    return JSON.parse(raw);
  } catch {
    return { ...DEFAULT_LOCAL_CONFIG };
  }
}

async function writeLocalConfig(
  session: string,
  config: LocalConfig,
): Promise<void> {
  await fs.writeFile(getLocalConfigPath(session), JSON.stringify(config));
}

async function writeLocalInfo(session: string, info: LocalInfo): Promise<void> {
  await fs.writeFile(getLocalInfoPath(session), JSON.stringify(info));
}

async function readLocalInfo(session: string): Promise<LocalInfo | null> {
  try {
    const raw = await fs.readFile(getLocalInfoPath(session), "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function waitForLocalInfo(
  session: string,
  timeoutMs: number = 1500,
): Promise<LocalInfo | null> {
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const localInfo = await readLocalInfo(session);
    if (localInfo) {
      return localInfo;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return readLocalInfo(session);
}

function logLocalModeHint(
  localConfig: LocalConfig,
  localInfo?: LocalInfo | null,
): void {
  const hint = getLocalModeHint(localConfig, localInfo);
  if (hint) {
    console.error(hint);
  }
}

type BrowseMode = "browserbase" | "local";

function hasBrowserbaseCredentials(): boolean {
  return Boolean(process.env.BROWSERBASE_API_KEY);
}

function assertModeSupported(mode: BrowseMode): void {
  if (mode === "browserbase" && !hasBrowserbaseCredentials()) {
    throw new Error(
      "Remote mode requires BROWSERBASE_API_KEY. Set the env var or run `browse env local`.",
    );
  }
}

function toModeTarget(mode: BrowseMode): "local" | "remote" {
  return mode === "browserbase" ? "remote" : "local";
}

async function readCurrentMode(session: string): Promise<BrowseMode | null> {
  try {
    const mode = (await fs.readFile(getModePath(session), "utf-8")).trim();
    if (mode === "browserbase" || mode === "local") {
      return mode;
    }
  } catch {
    // File may not exist yet.
  }
  return null;
}

/** Determine desired mode: explicit override > env var detection */
async function getDesiredMode(session: string): Promise<BrowseMode> {
  try {
    const override = (
      await fs.readFile(getModeOverridePath(session), "utf-8")
    ).trim();
    if (override === "browserbase" || override === "local") return override;
  } catch {}
  return hasBrowserbaseCredentials() ? "browserbase" : "local";
}

async function isDaemonRunning(session: string): Promise<boolean> {
  try {
    const pidFile = getPidPath(session);
    const pid = parseInt(await fs.readFile(pidFile, "utf-8"));
    process.kill(pid, 0); // Check if process exists

    // Also verify socket exists and is actually connectable
    const socketPath = getSocketPath(session);
    await fs.access(socketPath);

    // Verify socket is actually connectable (not just exists on disk)
    return await isSocketConnectable(socketPath, 500);
  } catch {
    return false;
  }
}

/** Daemon state files — cleaned on both startup (stale) and shutdown. */
const DAEMON_STATE_FILES = (session: string) => [
  getSocketPath(session),
  getPidPath(session),
  getWsPath(session),
  getChromePidPath(session),
  getLockPath(session),
  getModePath(session),
  getLocalInfoPath(session),
];

async function cleanupStaleFiles(session: string): Promise<void> {
  const files = [
    ...DAEMON_STATE_FILES(session),
    // Client-written config, only cleaned on full shutdown
    getContextPath(session),
    getConnectPath(session),
    getLocalConfigPath(session),
    getSessionParamsPath(session),
  ];

  for (const file of files) {
    try {
      await fs.unlink(file);
    } catch {}
  }
}

/** Like cleanupStaleFiles but preserves client-written config (context). */
async function cleanupDaemonStateFiles(session: string): Promise<void> {
  for (const file of DAEMON_STATE_FILES(session)) {
    try {
      await fs.unlink(file);
    } catch {}
  }
}

/** Find and kill Chrome processes for this session */
async function killChromeProcesses(session: string): Promise<boolean> {
  try {
    const { exec } = await import("child_process");
    const { promisify } = await import("util");
    const execAsync = promisify(exec);

    if (process.platform === "darwin" || process.platform === "linux") {
      // Find Chrome processes with our user data dir pattern
      const { stdout } = await execAsync(
        `pgrep -f "browse-${session}" || true`,
      );
      const pids = stdout.trim().split("\n").filter(Boolean);
      for (const pid of pids) {
        try {
          process.kill(parseInt(pid), "SIGTERM");
        } catch {}
      }
      return pids.length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

interface DaemonRequest {
  command: string;
  args: unknown[];
}

interface DaemonResponse {
  success: boolean;
  result?: unknown;
  error?: string;
}

// ==================== DAEMON SERVER ====================

// Default viewport matching Stagehand core
const DEFAULT_VIEWPORT = { width: 1288, height: 711 };

async function runDaemon(session: string, headless: boolean): Promise<void> {
  // Only clean daemon state files (socket, pid, etc.), not client-written config (context)
  await cleanupDaemonStateFiles(session);

  // Write daemon PID file and initial mode so status is immediately available
  await fs.writeFile(getPidPath(session), String(process.pid));
  await fs.writeFile(getModePath(session), await getDesiredMode(session));

  // Browser state (initialized lazily on first command)
  let stagehand: Stagehand | null = null;
  let context: BrowseContext | null = null;
  let isInitializing = false;

  /**
   * Lazy browser initialization - called on first command (like agent-browser)
   * This allows daemon to signal "started" immediately without waiting for browser
   */
  async function ensureBrowserInitialized(): Promise<{
    stagehand: Stagehand;
    context: BrowseContext;
  }> {
    if (stagehand && context) {
      return { stagehand, context };
    }

    // Prevent concurrent initialization
    if (isInitializing) {
      // Wait for initialization to complete
      while (isInitializing) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (stagehand && context) {
        return { stagehand, context };
      }
      throw new Error("Browser initialization failed");
    }

    isInitializing = true;

    try {
      const desiredMode = await getDesiredMode(session);
      assertModeSupported(desiredMode);
      const useBrowserbase = desiredMode === "browserbase";

      // Read context config if present (written by `browse open --context-id`)
      let contextConfig: { id: string; persist?: boolean } | null = null;
      try {
        const raw = await fs.readFile(getContextPath(session), "utf-8");
        contextConfig = JSON.parse(raw);
      } catch {}

      // Read connect config if present (written by `browse --connect <id>`)
      let connectSessionId: string | null = null;
      try {
        connectSessionId = (
          await fs.readFile(getConnectPath(session), "utf-8")
        ).trim();
      } catch {}

      // Read session params if present (written by --proxies, --advanced-stealth, etc.)
      let sessionParams: Record<string, unknown> = {};
      try {
        const raw = await fs.readFile(getSessionParamsPath(session), "utf-8");
        sessionParams = JSON.parse(raw);
      } catch {
        // No session params file
      }

      // Resolve local browser launch options based on strategy
      let localLaunchOptions: LocalBrowserLaunchOptions | undefined;
      let localInfo: LocalInfo | undefined;

      if (!useBrowserbase) {
        const resolvedLocalStrategy = await resolveLocalStrategy({
          localConfig: await readLocalConfig(session),
          headless,
          defaultViewport: DEFAULT_VIEWPORT,
          discoverLocalCdp,
          resolveWsTarget,
        });
        localLaunchOptions = resolvedLocalStrategy.localLaunchOptions;
        localInfo = resolvedLocalStrategy.localInfo;
      }

      stagehand = new Stagehand({
        env: useBrowserbase ? "BROWSERBASE" : "LOCAL",
        verbose: 0,
        disablePino: true,
        ...(useBrowserbase
          ? {
              disableAPI: true,
              ...(connectSessionId
                ? {
                    browserbaseSessionID: connectSessionId,
                    keepAlive: true,
                  }
                : {}),
              ...(!connectSessionId
                ? {
                    browserbaseSessionCreateParams: (() => {
                      const sessionBrowserSettings =
                        (sessionParams.browserSettings as Record<
                          string,
                          unknown
                        >) || {};
                      const { browserSettings: _, ...sessionParamsWithoutBS } =
                        sessionParams;
                      void _;
                      return {
                        userMetadata: { browse_cli: "true" },
                        ...sessionParamsWithoutBS,
                        browserSettings: {
                          ...sessionBrowserSettings,
                          ...(contextConfig ? { context: contextConfig } : {}),
                        },
                      };
                    })(),
                  }
                : {}),
            }
          : {
              localBrowserLaunchOptions: localLaunchOptions,
            }),
      });

      // Persist mode and local info so status command can report it
      await fs.writeFile(getModePath(session), desiredMode);
      if (localInfo) {
        await writeLocalInfo(session, localInfo);
      }

      await stagehand.init();

      setBrowseCliContext({ isRemote: useBrowserbase });
      setNetworkSessionLabel(session);

      context = stagehand.context;

      // Clear cached state when the browser connection dies so the next
      // command triggers a full re-initialization instead of reusing a
      // dead Stagehand/context pair (fixes "awaitActivePage: no page
      // available" when a stale daemon outlives its browser).
      context.conn.onTransportClosed(() => {
        stagehand = null;
        context = null;
      });

      // Try to save Chrome info for reference (best effort)
      try {
        const wsUrl = stagehand.connectURL();
        await fs.writeFile(getWsPath(session), wsUrl);
      } catch {}

      return { stagehand, context };
    } finally {
      isInitializing = false;
    }
  }

  // Create Unix socket server
  const socketPath = getSocketPath(session);
  const server = net.createServer((conn) => {
    const rl = readline.createInterface({ input: conn });

    rl.on("line", async (line) => {
      let response: DaemonResponse;
      try {
        const request: DaemonRequest = JSON.parse(line);

        // Lazy browser initialization on first command (like agent-browser)
        const { context: ctx } = await ensureBrowserInitialized();

        const result = await executeCommand(ctx, request.command, request.args);
        response = { success: true, result };
      } catch (e) {
        response = {
          success: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
      conn.write(JSON.stringify(response) + "\n");
    });

    rl.on("close", () => {
      conn.destroy();
    });
  });

  server.listen(socketPath);

  // Signal daemon started immediately (before browser initialization)
  console.log(JSON.stringify({ daemon: "started", session, pid: process.pid }));

  // Graceful shutdown handler
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    server.close();

    try {
      if (stagehand) {
        await stagehand.close();
      }
    } catch {}

    // Only clean daemon state, not client-written config (local-config, context, mode-override)
    await cleanupDaemonStateFiles(session);
    process.exit(0);
  };

  // Handle all termination signals
  process.on("SIGTERM", () => shutdown());
  process.on("SIGINT", () => shutdown());
  process.on("SIGHUP", () => shutdown());
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception:", err);
    shutdown();
  });
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled rejection:", reason);
    shutdown();
  });

  // Keep daemon running (signal already sent above)
}

// ==================== REF MAP (cached from last snapshot) ====================

/** Cached ref maps from the last snapshot - allows @ref syntax in commands */
let refMap: {
  xpathMap: Record<string, string>;
  urlMap: Record<string, string>;
} = {
  xpathMap: {},
  urlMap: {},
};

// ==================== COMMAND EXECUTION (raw CDP, snapshot via Page.snapshot) ====================

function resolveSelector(selector: string): string {
  const ref = parseRef(selector);
  if (ref) {
    const xpath = refMap.xpathMap[ref];
    if (!xpath) {
      throw new Error(
        `Unknown ref "${ref}" - run snapshot first to populate refs (have ${Object.keys(refMap.xpathMap).length} refs)`,
      );
    }
    return xpath;
  }
  return selector;
}

async function executeCommand(
  context: BrowseContext,
  command: string,
  args: unknown[],
): Promise<unknown> {
  const allPages = context.pages();
  const page =
    command === "pages" || command === "newpage"
      ? context.activePage() ?? allPages[0] ?? null
      : await context.awaitActivePage();
  if (!page && command !== "pages" && command !== "newpage") {
    throw new Error("No active page");
  }

  const pageForCdp = page ?? allPages[0];
  const pageCdp =
    (pageForCdp?.mainFrame().session as CDPSession) ??
    (context.conn as CDPSession);

  const env: CdpExecuteEnv = {
    context,
    getRefMap: () => refMap,
    setRefMap: (m: RefMap) => {
      refMap = m;
    },
    resolveSelector,
  };

  return executeCdpCommand(env, page, pageCdp, command, args);
}

// ==================== CLIENT ====================

async function sendCommandOnce(
  session: string,
  command: string,
  args: unknown[],
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socketPath = getSocketPath(session);
    const client = net.createConnection(socketPath);
    let done = false;

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Command timeout"));
    }, 60000);

    const cleanup = () => {
      if (!done) {
        done = true;
        clearTimeout(timeout);
        rl.close();
        client.destroy();
      }
    };

    const rl = readline.createInterface({ input: client });

    rl.on("line", (line) => {
      const response: DaemonResponse = JSON.parse(line);
      cleanup();
      if (response.success) {
        resolve(response.result);
      } else {
        reject(new Error(response.error));
      }
    });

    rl.on("error", () => {});

    client.on("connect", () => {
      const request: DaemonRequest = { command, args };
      client.write(JSON.stringify(request) + "\n");
    });

    client.on("error", (err) => {
      cleanup();
      reject(new Error(`Connection failed: ${err.message}`));
    });
  });
}

/** Send command with automatic retry and daemon restart on connection failure */
async function sendCommand(
  session: string,
  command: string,
  args: unknown[],
  headless: boolean = false,
): Promise<unknown> {
  const maxRetries = 3;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await sendCommandOnce(session, command, args);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);

      if (command === "stop") {
        throw err;
      }

      const isConnectionError =
        errMsg.includes("ENOENT") ||
        errMsg.includes("ECONNREFUSED") ||
        errMsg.includes("Connection failed");

      if (!isConnectionError) {
        throw err;
      }

      // Attempt 0: Brief wait and retry (socket might be temporarily unavailable)
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }

      // Attempt 1: Try to restart daemon without cleanup
      if (attempt === 1) {
        await ensureDaemon(session, headless);
        continue;
      }

      // Final attempt: Full cleanup and restart
      await killChromeProcesses(session);
      await cleanupStaleFiles(session);
      await ensureDaemon(session, headless);
    }
  }

  throw new Error(
    `Max retries exceeded for command ${command} on session ${session}`,
  );
}

async function stopDaemonAndCleanup(session: string): Promise<void> {
  try {
    await sendCommandOnce(session, "stop", []);
  } catch {
    // Daemon may already be down.
  }
  await new Promise((r) => setTimeout(r, 500));
  // Only clean daemon state files, not client-written config (local-config, context, mode-override)
  await cleanupDaemonStateFiles(session);
}

async function ensureDaemon(session: string, headless: boolean): Promise<void> {
  const wantMode = await getDesiredMode(session);
  assertModeSupported(wantMode);

  if (await isDaemonRunning(session)) {
    // Missing mode file means daemon predates mode support, which was local-only.
    const currentMode = (await readCurrentMode(session)) ?? "local";
    if (currentMode === wantMode) {
      return;
    }
    await stopDaemonAndCleanup(session);
  }

  // Acquire lock before spawning to prevent race conditions
  const locked = await acquireLock(session);
  if (!locked) {
    throw new Error(`Timeout acquiring lock for session ${session}`);
  }

  try {
    // Re-check after acquiring lock (another process may have started daemon)
    if (await isDaemonRunning(session)) {
      const currentMode = (await readCurrentMode(session)) ?? "local";
      if (currentMode === wantMode) {
        return;
      }
      await stopDaemonAndCleanup(session);
    }

    const args = ["--session", session, "daemon"];
    if (headless) args.push("--headless");

    const child = spawn(process.argv[0], [process.argv[1], ...args], {
      detached: true,
      // Avoid piping stdout for detached daemon startup. Deep-locator internals
      // can log via console fallback, and writing to a broken pipe crashes daemon.
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.unref();

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.off("error", onError);
        child.off("exit", onExit);
        if (err) reject(err);
        else resolve();
      };

      const onError = (err: Error) => {
        finish(err);
      };

      const onExit = (code: number | null, signal: string | null) => {
        finish(
          new Error(
            `Daemon exited before ready (code=${code ?? "null"}, signal=${signal ?? "null"})`,
          ),
        );
      };

      const timeout = setTimeout(() => {
        finish(new Error("Timeout waiting for daemon to start"));
      }, 30000);

      child.once("error", onError);
      child.once("exit", onExit);

      // Readiness is determined by socket connectivity, not daemon stdout.
      waitForSocketReady(getSocketPath(session), 28000)
        .then(() => finish())
        .catch((err) =>
          finish(err instanceof Error ? err : new Error(String(err))),
        );
    });
  } finally {
    await releaseLock(session);
  }
}

// ==================== CLI INTERFACE ====================

interface GlobalOpts {
  ws?: string;
  headless?: boolean;
  headed?: boolean;
  json?: boolean;
  session?: string;
  connect?: string;
  // Session creation flags (remote only)
  proxies?: boolean;
  advancedStealth?: boolean;
  solveCaptchas?: boolean;
  region?: string;
  keepAlive?: boolean;
  sessionTimeout?: number;
  blockAds?: boolean;
}

function getSession(opts: GlobalOpts): string {
  return opts.session ?? process.env.BROWSE_SESSION ?? "default";
}

function isHeadless(opts: GlobalOpts): boolean {
  return opts.headless === true && opts.headed !== true;
}

function buildSessionParamsFromOpts(
  opts: GlobalOpts,
): Record<string, unknown> | null {
  const params: Record<string, unknown> = {};
  const browserSettings: Record<string, unknown> = {};

  if (opts.proxies) params.proxies = true;
  if (opts.region) params.region = opts.region;
  if (opts.keepAlive) params.keepAlive = true;
  if (opts.sessionTimeout !== undefined) params.timeout = opts.sessionTimeout;

  if (opts.advancedStealth) browserSettings.advancedStealth = true;
  if (opts.blockAds) browserSettings.blockAds = true;
  if (opts.solveCaptchas !== undefined) {
    browserSettings.solveCaptchas = opts.solveCaptchas;
  }

  if (Object.keys(browserSettings).length > 0) {
    params.browserSettings = browserSettings;
  }

  if (Object.keys(params).length === 0) return null;
  return params;
}

function output(data: unknown, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(data, null, 2));
  } else if (typeof data === "string") {
    console.log(data);
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

async function runCommand(command: string, args: unknown[]): Promise<unknown> {
  const opts = program.opts<GlobalOpts>();
  const session = getSession(opts);
  const headless = isHeadless(opts);
  // If --ws provided, bypass daemon and connect directly (raw V3Context — no Stagehand/LLM stack)
  if (opts.ws) {
    setBrowseCliContext({ isRemote: false });
    setNetworkSessionLabel(getSession(opts));
    const cdpUrl = await resolveWsTarget(opts.ws);
    const ctx = await V3Context.create(cdpUrl, { env: "LOCAL" });
    try {
      return await executeCommand(ctx, command, args);
    } finally {
      await ctx.close();
    }
  }

  // Handle --connect flag: write session ID for daemon to read
  if (opts.connect) {
    const desiredMode = await getDesiredMode(session);
    if (desiredMode === "local") {
      throw new Error(
        "--connect is only supported in remote mode. Run `browse env remote` first.",
      );
    }

    if (await isDaemonRunning(session)) {
      let currentConnect: string | null = null;
      try {
        currentConnect = (
          await fs.readFile(getConnectPath(session), "utf-8")
        ).trim();
      } catch {}
      if (currentConnect !== opts.connect) {
        await stopDaemonAndCleanup(session);
      }
    }

    await fs.writeFile(getConnectPath(session), opts.connect);
  } else {
    try {
      await fs.unlink(getConnectPath(session));
    } catch {}
  }

  // Handle session params flags (--proxies, --advanced-stealth, etc.)
  const sessionParams = buildSessionParamsFromOpts(opts);
  if (sessionParams) {
    const desiredMode = await getDesiredMode(session);
    if (desiredMode !== "browserbase") {
      console.error(
        JSON.stringify({
          error:
            "Session flags (--proxies, --advanced-stealth, etc.) are only supported in remote mode. Run 'browse env remote' first.",
        }),
      );
      process.exit(1);
    }

    const paramsPath = getSessionParamsPath(session);
    const newParamsJson = JSON.stringify(sessionParams);

    let currentParamsJson = "";
    try {
      currentParamsJson = await fs.readFile(paramsPath, "utf-8");
    } catch {}

    await fs.writeFile(paramsPath, newParamsJson);

    if (
      currentParamsJson !== newParamsJson &&
      (await isDaemonRunning(session))
    ) {
      await stopDaemonAndCleanup(session);
    }
  }

  await ensureDaemon(session, headless);
  return sendCommand(session, command, args, headless);
}

program
  .name("browse")
  .description("Browser automation CLI for AI agents")
  .version(VERSION)
  .option(
    "--ws <url|port>",
    "CDP WebSocket URL or port number (bypasses daemon, direct connection)",
  )
  .option("--headless", "Run Chrome in headless mode")
  .option("--headed", "Run Chrome with visible window (default)")
  .option("--json", "Output as JSON", false)
  .option(
    "--session <name>",
    "Session name for multiple browsers (or use BROWSE_SESSION env var)",
  )
  .option(
    "--connect <session-id>",
    "Connect to an existing Browserbase session by ID",
  )
  .option("--proxies", "Enable Browserbase proxy (remote only)")
  .option("--advanced-stealth", "Enable advanced stealth mode (remote only)")
  .option("--solve-captchas", "Enable automatic CAPTCHA solving (remote only)")
  .option(
    "--no-solve-captchas",
    "Disable automatic CAPTCHA solving (remote only)",
  )
  .option("--block-ads", "Enable ad blocking (remote only)")
  .option(
    "--region <region>",
    "Session region: us-west-2, us-east-1, eu-central-1, ap-southeast-1 (remote only)",
  )
  .option(
    "--keep-alive",
    "Keep session alive after disconnection (remote only)",
  )
  .option(
    "--session-timeout <seconds>",
    "Session timeout in seconds (remote only)",
    parseInt,
  );

// ==================== DAEMON COMMANDS ====================

program
  .command("start")
  .description("Start browser daemon (auto-started by other commands)")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    const session = getSession(opts);
    if (await isDaemonRunning(session)) {
      console.log(JSON.stringify({ status: "already running", session }));
      return;
    }
    await ensureDaemon(session, isHeadless(opts));
    console.log(JSON.stringify({ status: "started", session }));
  });

program
  .command("stop")
  .description("Stop browser daemon")
  .option("--force", "Force kill Chrome processes if daemon is unresponsive")
  .action(async (cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    const session = getSession(opts);
    // Clear any explicit env override so next start uses env var detection
    try {
      await fs.unlink(getModeOverridePath(session));
    } catch {}
    try {
      await sendCommand(session, "stop", []);
      console.log(JSON.stringify({ status: "stopped", session }));
    } catch {
      if (cmdOpts.force) {
        await killChromeProcesses(session);
        await cleanupStaleFiles(session);
        console.log(JSON.stringify({ status: "force stopped", session }));
      } else {
        console.log(JSON.stringify({ status: "not running", session }));
      }
    }
  });

program
  .command("status")
  .description("Check daemon status")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    const session = getSession(opts);
    const running = await isDaemonRunning(session);
    let wsUrl = null;
    let mode: BrowseMode | null = null;
    let browserbaseSessionId: string | null = null;
    let localDetails: Record<string, unknown> = {};
    if (running) {
      try {
        wsUrl = await fs.readFile(getWsPath(session), "utf-8");
      } catch {}
      mode = await readCurrentMode(session);
      try {
        browserbaseSessionId = (
          await fs.readFile(getConnectPath(session), "utf-8")
        ).trim();
      } catch {}
      if (mode === "local") {
        const localConfig = await readLocalConfig(session);
        const localInfo =
          (await readLocalInfo(session)) ?? (await waitForLocalInfo(session));
        logLocalModeHint(localConfig, localInfo);
        localDetails = {
          localStrategy: localConfig.strategy,
          ...(localInfo ?? {}),
        };
      }
    }
    let sessionParams: Record<string, unknown> | null = null;
    try {
      const raw = await fs.readFile(getSessionParamsPath(session), "utf-8");
      sessionParams = JSON.parse(raw);
    } catch {}
    console.log(
      JSON.stringify({
        running,
        session,
        wsUrl,
        mode,
        browserbaseSessionId,
        ...localDetails,
        ...(sessionParams ? { sessionParams } : {}),
      }),
    );
  });

const envUsage =
  "Usage: browse env [local|remote]\n" +
  "  browse env local [--auto-connect|<port|url>]";

const envCommand = program
  .command("env [target] [cdpTarget]")
  .description(
    "Show or switch browser environment (local | remote)\n\n" +
      "  browse env                    Show current environment\n" +
      "  browse env local              Use clean isolated local browser (default)\n" +
      "  browse env local --auto-connect  Auto-discover local Chrome, fallback to isolated\n" +
      "  browse env local <port|url>   Attach to specific CDP target\n" +
      "  browse env remote             Use Browserbase (requires API key)",
  )
  .option(
    "--auto-connect",
    "Auto-discover an existing local Chrome instance via CDP",
  );

envCommand.addOption(
  new Option(
    "--isolated",
    "Deprecated alias for the default isolated local browser",
  ).hideHelp(),
);

envCommand.action(
  async (
    target: string | undefined,
    cdpTarget: string | undefined,
    cmdOpts: { autoConnect?: boolean; isolated?: boolean },
  ) => {
    const opts = program.opts<GlobalOpts>();
    const session = getSession(opts);

    if (!target) {
      let mode: string | null = null;
      const desiredMode = await getDesiredMode(session);
      const localConfig = await readLocalConfig(session);
      const localInfo = await readLocalInfo(session);
      if (await isDaemonRunning(session)) {
        mode = toModeTarget((await readCurrentMode(session)) ?? desiredMode);
      }
      console.log(
        JSON.stringify({
          mode: mode ?? "not running",
          desired: toModeTarget(desiredMode),
          session,
          ...(desiredMode === "local"
            ? {
                localStrategy: localConfig.strategy,
                ...(localInfo ?? {}),
              }
            : {}),
        }),
      );
      return;
    }

    const modeMap: Record<string, BrowseMode> = {
      local: "local",
      remote: "browserbase",
    };
    const mapped = modeMap[target];
    if (!mapped) {
      console.error(envUsage);
      process.exit(1);
    }

    try {
      assertModeSupported(mapped);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    let localConfig: LocalConfig = { ...DEFAULT_LOCAL_CONFIG };
    if (mapped === "local") {
      const selectedLocalStrategies = [
        Boolean(cmdOpts.autoConnect),
        Boolean(cmdOpts.isolated),
        Boolean(cdpTarget),
      ].filter(Boolean);

      if (selectedLocalStrategies.length > 1) {
        console.error(envUsage);
        console.error(
          "Use only one of --auto-connect, --isolated, or <port|url>.",
        );
        process.exit(1);
      }

      if (cmdOpts.autoConnect) {
        localConfig = { strategy: "auto" };
      } else if (cdpTarget) {
        localConfig = { strategy: "cdp", cdpTarget };
      }

      await writeLocalConfig(session, localConfig);
    }

    await fs.writeFile(getModeOverridePath(session), mapped);

    // Always restart daemon when switching env to pick up new local config
    if (await isDaemonRunning(session)) {
      const currentMode = (await readCurrentMode(session)) ?? "local";
      const needsRestart = currentMode !== mapped || mapped === "local"; // local always restarts to pick up strategy change
      if (!needsRestart) {
        // needsRestart is false only when currentMode === mapped && mapped !== "local"
        // (local always restarts to pick up strategy changes)
        console.log(
          JSON.stringify({
            mode: toModeTarget(mapped),
            session,
            restarted: false,
          }),
        );
        return;
      }
      await stopDaemonAndCleanup(session);
    }

    await ensureDaemon(session, isHeadless(opts));

    if (mapped === "local") {
      logLocalModeHint(localConfig, await waitForLocalInfo(session));
    }

    console.log(
      JSON.stringify({
        mode: toModeTarget(mapped),
        session,
        restarted: true,
        ...(mapped === "local" ? { localStrategy: localConfig.strategy } : {}),
      }),
    );
  },
);

program
  .command("refs")
  .description("Show cached ref map from last snapshot")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("refs", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("daemon")
  .description("Run as daemon (internal use)")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    await runDaemon(getSession(opts), isHeadless(opts));
  });

// ==================== NAVIGATION ====================

program
  .command("open <url>")
  .alias("goto")
  .description("Navigate to URL")
  .option(
    "--wait <state>",
    "Wait state: load, domcontentloaded, networkidle",
    "load",
  )
  .option("-t, --timeout <ms>", "Navigation timeout in milliseconds", "30000")
  .option(
    "--context-id <id>",
    "Browserbase context ID to load browser state (remote mode only)",
  )
  .option(
    "--persist",
    "Persist context changes back after session ends (requires --context-id)",
    false,
  )
  .action(async (url: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      // Validate context flags
      if (cmdOpts.persist && !cmdOpts.contextId) {
        console.error("Error: --persist requires --context-id");
        process.exit(1);
      }

      const session = getSession(opts);

      if (cmdOpts.contextId) {
        if (opts.connect) {
          console.error(
            "Error: --context-id cannot be used with --connect (the session already exists)",
          );
          process.exit(1);
        }
        // Contexts only work with Browserbase remote sessions
        const desiredMode = await getDesiredMode(session);
        if (desiredMode === "local") {
          console.error(
            "Error: --context-id is only supported in remote mode. Run `browse env remote` first.",
          );
          process.exit(1);
        }

        const newConfig = JSON.stringify({
          id: cmdOpts.contextId,
          persist: cmdOpts.persist ?? false,
        });

        // If daemon is already running with a different context, restart it
        // (context is baked into the Browserbase session at creation time)
        if (await isDaemonRunning(session)) {
          let currentConfig: string | null = null;
          try {
            currentConfig = await fs.readFile(getContextPath(session), "utf-8");
          } catch {}
          if (currentConfig !== newConfig) {
            await stopDaemonAndCleanup(session);
          }
        }

        await fs.writeFile(getContextPath(session), newConfig);
      } else {
        // No --context-id: clear any stale context file so the daemon starts clean
        try {
          await fs.unlink(getContextPath(session));
        } catch {}
      }

      const result = await runCommand("open", [
        url,
        cmdOpts.wait,
        parseInt(cmdOpts.timeout),
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("reload")
  .description("Reload current page")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("reload", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("back")
  .description("Go back in history")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("back", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("forward")
  .description("Go forward in history")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("forward", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== CLICK ACTIONS ====================

program
  .command("click <ref>")
  .description("Click element by ref (e.g., @0-5, 0-5, or CSS/XPath selector)")
  .option("-b, --button <btn>", "Mouse button: left, right, middle", "left")
  .option("-c, --count <n>", "Click count", "1")
  .option(
    "-f, --force",
    "Force click even if element has no layout (uses synthetic event)",
  )
  .action(async (ref: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("click", [
        ref,
        {
          button: cmdOpts.button,
          clickCount: parseInt(cmdOpts.count),
          force: cmdOpts.force,
        },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("click_xy <x> <y>")
  .description("Click at exact coordinates")
  .option("-b, --button <btn>", "Mouse button: left, right, middle", "left")
  .option("-c, --count <n>", "Click count", "1")
  .option("--xpath", "Return XPath of clicked element")
  .action(async (x: string, y: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("click_xy", [
        parseFloat(x),
        parseFloat(y),
        {
          button: cmdOpts.button,
          clickCount: parseInt(cmdOpts.count),
          returnXPath: cmdOpts.xpath,
        },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== COORDINATE ACTIONS ====================

program
  .command("hover <x> <y>")
  .description("Hover at coordinates")
  .option("--xpath", "Return XPath of hovered element")
  .action(async (x: string, y: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("hover", [
        parseFloat(x),
        parseFloat(y),
        { returnXPath: cmdOpts.xpath },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("scroll <x> <y> <deltaX> <deltaY>")
  .description("Scroll at coordinates")
  .option("--xpath", "Return XPath of scrolled element")
  .action(async (x: string, y: string, dx: string, dy: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("scroll", [
        parseFloat(x),
        parseFloat(y),
        parseFloat(dx),
        parseFloat(dy),
        { returnXPath: cmdOpts.xpath },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("drag <fromX> <fromY> <toX> <toY>")
  .description("Drag from one point to another")
  .option("-b, --button <btn>", "Mouse button: left, right, middle", "left")
  .option("--steps <n>", "Number of intermediate drag steps", "10")
  .option("--delay <ms>", "Delay between drag steps in milliseconds", "0")
  .option("--xpath", "Return XPath of source and target elements")
  .action(async (fx: string, fy: string, tx: string, ty: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("drag", [
        parseFloat(fx),
        parseFloat(fy),
        parseFloat(tx),
        parseFloat(ty),
        {
          button: cmdOpts.button,
          steps: parseInt(cmdOpts.steps, 10),
          delay: parseInt(cmdOpts.delay, 10),
          returnXPath: cmdOpts.xpath,
        },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== KEYBOARD ====================

program
  .command("type <text>")
  .description("Type text")
  .option("-d, --delay <ms>", "Delay between keystrokes")
  .option("--mistakes", "Enable human-like typing with mistakes")
  .action(async (text: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("type", [
        text,
        {
          delay: cmdOpts.delay ? parseInt(cmdOpts.delay) : undefined,
          mistakes: cmdOpts.mistakes,
        },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("press <key>")
  .alias("key")
  .description("Press key (e.g., Enter, Tab, Escape, Cmd+A)")
  .action(async (key: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("press", [key]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== ELEMENT ACTIONS ====================

program
  .command("fill <selector> <value>")
  .description("Fill input element (presses Enter by default)")
  .option("--no-press-enter", "Don't press Enter after filling")
  .action(async (selector: string, value: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const pressEnter = cmdOpts.pressEnter !== false;
      const result = await runCommand("fill", [
        selector,
        value,
        { pressEnter },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("select <selector> <values...>")
  .description("Select option(s)")
  .action(async (selector: string, values: string[]) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("select", [selector, values]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("upload <selector> <files...>")
  .description('Upload file(s) to an <input type="file"> element')
  .action(async (selector: string, files: string[]) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("upload", [selector, files]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("highlight <selector>")
  .description("Highlight element")
  .option("-d, --duration <ms>", "Duration", "2000")
  .action(async (selector: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("highlight", [
        selector,
        parseInt(cmdOpts.duration),
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== PAGE INFO ====================

program
  .command("get <what> [selector]")
  .description(
    "Get page info: url, title, text, html, markdown, value, box, visible, checked",
  )
  .action(async (what: string, selector?: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("get", [what, selector]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== SCREENSHOT ====================

program
  .command("screenshot [path]")
  .description("Take screenshot")
  .option("-f, --full-page", "Full page screenshot")
  .option("-t, --type <type>", "Image type: png, jpeg", "png")
  .option("-q, --quality <n>", "JPEG quality (0-100)")
  .option("--clip <json>", "Clip region as JSON")
  .action(async (filePath: string | undefined, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("screenshot", [
        {
          path: filePath,
          fullPage: cmdOpts.fullPage,
          type: cmdOpts.type,
          quality: cmdOpts.quality ? parseInt(cmdOpts.quality) : undefined,
          clip: cmdOpts.clip ? JSON.parse(cmdOpts.clip) : undefined,
        },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== SNAPSHOT ====================

program
  .command("snapshot")
  .description("Get accessibility tree snapshot")
  .option("-c, --compact", "Output tree only (no xpath map)")
  .action(async (cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = (await runCommand("snapshot", [cmdOpts.compact])) as {
        tree: string;
        xpathMap?: Record<string, string>;
        urlMap?: Record<string, string>;
      };
      if (cmdOpts.compact && !opts.json) {
        console.log(result.tree);
      } else {
        output(result, opts.json ?? false);
      }
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== VIEWPORT ====================

program
  .command("viewport <width> <height>")
  .description("Set viewport size")
  .option("-s, --scale <n>", "Device scale factor", "1")
  .action(async (w: string, h: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("viewport", [
        parseInt(w),
        parseInt(h),
        parseFloat(cmdOpts.scale),
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== EVAL ====================

program
  .command("eval <expression>")
  .description("Evaluate JavaScript in page")
  .action(async (expr: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("eval", [expr]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== WAIT ====================

program
  .command("wait <type> [arg]")
  .description("Wait for: load, selector, timeout")
  .option("-t, --timeout <ms>", "Timeout", "30000")
  .option(
    "-s, --state <state>",
    "Element state: visible, hidden, attached, detached",
    "visible",
  )
  .action(async (type: string, arg: string | undefined, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("wait", [
        type,
        arg,
        { timeout: parseInt(cmdOpts.timeout), state: cmdOpts.state },
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== ELEMENT STATE CHECKS ====================

program
  .command("is <check> <selector>")
  .description("Check element state: visible, checked")
  .action(async (check: string, selector: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("is", [check, selector]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== CURSOR ====================

program
  .command("cursor")
  .description("Enable visual cursor overlay")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("cursor", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== MULTI-PAGE ====================

program
  .command("pages")
  .description("List all open pages")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("pages", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("newpage [url]")
  .description("Create a new page/tab")
  .action(async (url?: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("newpage", [url]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("tab_switch <index>")
  .alias("switch")
  .description("Switch to tab by index")
  .action(async (index: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("tab_switch", [parseInt(index)]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("tab_close [index]")
  .alias("close")
  .description("Close tab by index (defaults to last tab)")
  .action(async (index?: string) => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("tab_close", [
        index ? parseInt(index) : undefined,
      ]);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== NETWORK CAPTURE ====================

const networkCmd = program
  .command("network")
  .description(
    "Network capture commands (writes to filesystem for agent inspection)",
  );

networkCmd
  .command("on")
  .description("Enable network capture (creates temp directory for requests)")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("network_enable", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

networkCmd
  .command("off")
  .description("Disable network capture")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("network_disable", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

networkCmd
  .command("path")
  .description("Get network capture directory path")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("network_path", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

networkCmd
  .command("clear")
  .description("Clear all captured requests")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    try {
      const result = await runCommand("network_clear", []);
      output(result, opts.json ?? false);
    } catch (e) {
      console.error("Error:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

// ==================== CDP TAILING ====================

interface CDPMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
  sessionId?: string;
}

const CDP_DEFAULT_DOMAINS = ["Network", "Console", "Runtime", "Log", "Page"];

program
  .command("cdp <url|port>")
  .description(
    "Attach to a CDP target and stream DevTools protocol events as NDJSON.\n" +
      "Accepts a WebSocket URL (ws://...) or a bare port number (e.g. 9222).\n" +
      "Output is one JSON object per line, suitable for piping to files or jq.",
  )
  .option(
    "--domain <domains...>",
    `CDP domains to enable (repeatable). Default: ${CDP_DEFAULT_DOMAINS.join(",")}`,
  )
  .option("--pretty", "Human-readable output instead of JSON")
  .action(
    async (
      target: string,
      cmdOpts: { domain?: string[]; pretty?: boolean },
    ) => {
      const wsUrl = await resolveWsTarget(target);
      const domains = cmdOpts.domain ?? CDP_DEFAULT_DOMAINS;
      const usePretty = cmdOpts.pretty ?? process.stdout.isTTY ?? false;

      let messageId = 1;
      const pendingIds = new Set<number>();
      const targetSessionMap = new Map<string, string>();

      function sendCDP(
        ws: WebSocket,
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
      ): number {
        const id = messageId++;
        pendingIds.add(id);
        const msg: Record<string, unknown> = { id, method, params };
        if (sessionId) msg.sessionId = sessionId;
        ws.send(JSON.stringify(msg));
        return id;
      }

      function enableDomainsForSession(ws: WebSocket, sessionId: string): void {
        for (const domain of domains) {
          if (domain === "Network") {
            sendCDP(
              ws,
              "Network.enable",
              { maxTotalBufferSize: 1000000, maxResourceBufferSize: 100000 },
              sessionId,
            );
          } else {
            sendCDP(ws, `${domain}.enable`, {}, sessionId);
          }

          // Page.enable does not emit Page.lifecycleEvent on its own; it requires
          // a separate opt-in. Enable it so consumers see DOMContentLoaded, load,
          // firstPaint, networkIdle, etc.
          if (domain === "Page") {
            sendCDP(
              ws,
              "Page.setLifecycleEventsEnabled",
              { enabled: true },
              sessionId,
            );
          }
        }
      }

      function writeEvent(message: CDPMessage): void {
        try {
          process.stdout.write(JSON.stringify(message) + "\n");
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code === "EPIPE") process.exit(0);
          throw err;
        }
      }

      function writePrettyEvent(message: CDPMessage): void {
        if (!message.method) return;
        const params = message.params as Record<string, unknown> | undefined;
        let line = `[${message.method}]`;

        try {
          switch (message.method) {
            case "Network.requestWillBeSent": {
              const req = params?.request as
                | { method?: string; url?: string }
                | undefined;
              if (req) line += ` ${req.method ?? "?"} ${req.url ?? ""}`;
              break;
            }
            case "Network.responseReceived": {
              const resp = params?.response as
                | { status?: number; url?: string }
                | undefined;
              if (resp) line += ` ${resp.status ?? "?"} ${resp.url ?? ""}`;
              break;
            }
            case "Network.loadingFailed": {
              const errorText =
                (params?.errorText as string) ??
                (params?.canceled ? "Canceled" : "Unknown");
              line += ` ${errorText}`;
              break;
            }
            case "Runtime.consoleAPICalled": {
              const type = (params?.type as string) ?? "log";
              const args =
                (params?.args as Array<{
                  value?: unknown;
                  description?: string;
                }>) ?? [];
              const text = args
                .map((a) => a.description ?? a.value ?? "")
                .join(" ");
              line += ` [${type}] ${text}`;
              break;
            }
            case "Runtime.exceptionThrown": {
              const detail = params?.exceptionDetails as
                | {
                    text?: string;
                    exception?: { description?: string };
                  }
                | undefined;
              line += ` ${detail?.exception?.description ?? detail?.text ?? "Unknown exception"}`;
              break;
            }
            case "Page.frameNavigated": {
              const url = (params?.frame as { url?: string })?.url ?? "";
              if (url) line += ` ${url}`;
              break;
            }
            case "Page.lifecycleEvent": {
              const name = (params?.name as string) ?? "";
              if (name) line += ` ${name}`;
              break;
            }
            case "Target.attachedToTarget": {
              const info = params?.targetInfo as
                | { type?: string; url?: string }
                | undefined;
              if (info) line += ` [${info.type ?? "?"}] ${info.url ?? ""}`;
              break;
            }
            default:
              break;
          }
        } catch {
          // Formatting failed — use method name only
        }

        try {
          process.stdout.write(line + "\n");
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code === "EPIPE") process.exit(0);
          throw err;
        }
      }

      const emit = usePretty ? writePrettyEvent : writeEvent;

      await new Promise<void>((resolve) => {
        const ws = new WebSocket(wsUrl);
        let closed = false;

        function cleanup(): void {
          if (closed) return;
          closed = true;
          if (
            ws.readyState === WebSocket.OPEN ||
            ws.readyState === WebSocket.CONNECTING
          ) {
            ws.close();
          }
          resolve();
        }

        process.on("SIGINT", cleanup);
        process.on("SIGTERM", cleanup);

        ws.on("open", () => {
          if (usePretty) {
            process.stderr.write(`Connected to ${wsUrl}\n`);
          }

          // Auto-attach to page targets
          sendCDP(ws, "Target.setAutoAttach", {
            autoAttach: true,
            flatten: true,
            waitForDebuggerOnStart: false,
            filter: [{ type: "page" }],
          });

          sendCDP(ws, "Target.setDiscoverTargets", {
            discover: true,
            filter: [{ type: "page" }],
          });
        });

        ws.on("message", (raw: WebSocket.RawData) => {
          let data: CDPMessage;
          try {
            data = JSON.parse(raw.toString()) as CDPMessage;
          } catch {
            return;
          }

          // Filter out responses to our own commands
          if (data.id !== undefined && pendingIds.has(data.id)) {
            pendingIds.delete(data.id);
            if (data.error) {
              process.stderr.write(
                `CDP error (id=${data.id}): ${data.error.message}\n`,
              );
            }
            return;
          }

          // Track page targets and enable domains
          if (data.method === "Target.attachedToTarget" && data.params) {
            const p = data.params as {
              sessionId: string;
              targetInfo: { targetId: string; type: string };
            };
            if (p.targetInfo?.type === "page") {
              targetSessionMap.set(p.targetInfo.targetId, p.sessionId);
              enableDomainsForSession(ws, p.sessionId);
            }
          }

          if (data.method === "Target.detachedFromTarget" && data.params) {
            const p = data.params as {
              sessionId: string;
              targetId?: string;
            };
            const targetId =
              p.targetId ??
              [...targetSessionMap.entries()].find(
                ([, sid]) => sid === p.sessionId,
              )?.[0];
            if (targetId) targetSessionMap.delete(targetId);
          }

          emit(data);
        });

        ws.on("error", (err: Error) => {
          process.stderr.write(`Error: ${err.message}\n`);
        });

        ws.on("close", () => {
          if (!closed && usePretty) {
            process.stderr.write("Disconnected.\n");
          }
          cleanup();
        });
      });
    },
  );

// ==================== RUN ====================

program.parse();
