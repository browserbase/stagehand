import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildDoctorReport, renderDoctorReport } from "../src/lib/driver/doctor.js";
import { getLockPath, getPidPath, getSocketPath } from "../src/lib/driver/daemon/paths.js";
import type { ConnectionTarget } from "../src/lib/driver/types.js";
import { runCli } from "./helpers/run-cli.js";

const cleanupPaths: string[] = [];

afterEach(async () => {
  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop();
    if (path) await rm(path, { recursive: true, force: true });
  }
});

describe("doctor command", () => {
  it("prints help with the discoverable diagnostic flags", async () => {
    const result = await runCli(["doctor", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Diagnose browse driver session");
    expect(result.stdout).toContain("--auto-connect");
    expect(result.stdout).toContain("--cdp=<url|port>");
    expect(result.stdout).toContain("--json");
    expect(result.stdout).toContain("browse doctor --session research --json");
  });

  it("emits JSON and exits 0 for the default local preflight", async () => {
    const daemonDir = await tempDaemonDir();
    const result = await runCli(["doctor", "--json"], {
      env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
    });

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as {
      verdict: string;
      checks: Array<{ name: string; status: string }>;
    };
    expect(report.verdict).toBe("ok");
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "daemon", status: "ok" }),
        expect.objectContaining({ name: "target", status: "ok" }),
        expect.objectContaining({ name: "browser", status: "ok" }),
      ]),
    );
  });

  it("fails human output for remote mode without an API key", async () => {
    const daemonDir = await tempDaemonDir();
    const result = await runCli(["doctor", "--remote"], {
      env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("[fail] browserbase BROWSERBASE_API_KEY is not set");
    expect(result.stdout).toContain("Fix: export BROWSERBASE_API_KEY=...");
  });

  it("keeps --json exit 0 even when the verdict fails", async () => {
    const daemonDir = await tempDaemonDir();
    const result = await runCli(["doctor", "--remote", "--json"], {
      env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      verdict: "fail",
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "browserbase", status: "fail" }),
      ]),
    });
  });

  it("passes remote mode when the API key is present", async () => {
    const daemonDir = await tempDaemonDir();
    const result = await runCli(["doctor", "--remote", "--json"], {
      env: { BROWSERBASE_API_KEY: "test-key", BROWSE_DAEMON_DIR: daemonDir },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      verdict: "ok",
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "browserbase", status: "ok" }),
      ]),
    });
  });

  it("reports conflicting mode flags as a failed target check", async () => {
    const daemonDir = await tempDaemonDir();
    const result = await runCli(["doctor", "--local", "--remote", "--json"], {
      env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      verdict: "fail",
      checks: expect.arrayContaining([
        expect.objectContaining({
          message: "Pass either --local or --remote, not both.",
          name: "target",
          status: "fail",
        }),
      ]),
    });
  });

  it("resolves an explicit CDP HTTP endpoint", async () => {
    const daemonDir = await tempDaemonDir();
    const server = http.createServer((request, response) => {
      if (request.url === "/json/version") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test",
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end();
    });

    try {
      const port = await listen(server);
      const result = await runCli(["doctor", "--cdp", `http://127.0.0.1:${port}`, "--json"], {
        env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        verdict: "ok",
        checks: expect.arrayContaining([expect.objectContaining({ name: "cdp", status: "ok" })]),
      });
    } finally {
      await close(server);
    }
  });

  it("reports an unresponsive daemon with a force-stop fix", async () => {
    const daemonDir = await tempDaemonDir();
    const session = "stuck";
    const previousDaemonDir = process.env.BROWSE_DAEMON_DIR;

    try {
      process.env.BROWSE_DAEMON_DIR = daemonDir;
      await writeFile(getPidPath(session), String(process.pid));

      const result = await runCli(["doctor", "--session", session], {
        env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain("[fail] daemon");
      expect(result.stdout).toContain("Fix: browse stop --session stuck --force");
    } finally {
      restoreEnv("BROWSE_DAEMON_DIR", previousDaemonDir);
    }
  });

  it("warns about a stale daemon lock", async () => {
    const daemonDir = await tempDaemonDir();
    const session = "locked";
    const previousDaemonDir = process.env.BROWSE_DAEMON_DIR;

    try {
      process.env.BROWSE_DAEMON_DIR = daemonDir;
      await writeFile(getLockPath(session), "999999");

      const result = await runCli(["doctor", "--session", session], {
        env: { BROWSERBASE_API_KEY: "", BROWSE_DAEMON_DIR: daemonDir },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Status: warn");
      expect(result.stdout).toContain("Fix: browse stop --session locked --force");
    } finally {
      restoreEnv("BROWSE_DAEMON_DIR", previousDaemonDir);
    }
  });

  it("fails when requested target conflicts with the running daemon target", async () => {
    const daemonDir = await tempDaemonDir();
    const session = "target-conflict";
    const previousDaemonDir = process.env.BROWSE_DAEMON_DIR;
    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        const request = JSON.parse(buffer.slice(0, newline)) as { id: string };
        socket.end(
          JSON.stringify({
            data: {
              browserConnected: true,
              initialized: true,
              mode: "managed-local",
              pages: [],
              pid: process.pid,
              session,
              target: { headless: true, kind: "managed-local" },
            },
            id: request.id,
            type: "success",
          }) + "\n",
        );
      });
    });

    try {
      process.env.BROWSE_DAEMON_DIR = daemonDir;
      await listenSocket(server, getSocketPath(session));
      const result = await runCli(["doctor", "--session", session, "--remote", "--json"], {
        env: {
          BROWSERBASE_API_KEY: "test-key",
          BROWSE_DAEMON_DIR: daemonDir,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        verdict: "fail",
        checks: expect.arrayContaining([
          expect.objectContaining({
            name: "target",
            status: "fail",
          }),
        ]),
      });
    } finally {
      restoreEnv("BROWSE_DAEMON_DIR", previousDaemonDir);
      await close(server);
    }
  });
});

describe("doctor report builder", () => {
  it.each([
    {
      fix: undefined,
      name: "browser",
      target: { headless: true, kind: "managed-local" },
    },
    {
      fix: undefined,
      name: "browserbase",
      target: { kind: "remote" },
    },
    {
      fix: "check that a browser is listening at ws://127.0.0.1:9222/devtools/browser/x, or pass the right --cdp <url|port>",
      name: "cdp",
      target: { endpoint: "ws://127.0.0.1:9222/devtools/browser/x", kind: "cdp" },
    },
    {
      fix: "start Chrome with --remote-debugging-port=9222, or pass --cdp <url|port>",
      name: "cdp",
      target: { kind: "auto-connect" },
    },
  ] as const)(
    "reports a failed $target.kind start in its $name row",
    async ({ fix, name, target }) => {
      const report = await buildDoctorReport(
        {
          flags: {},
          session: "default",
        },
        {
          env: { BROWSERBASE_API_KEY: "" },
          getDriverStatus: async () => ({
            browserConnected: false,
            initError: "connect ECONNREFUSED 127.0.0.1:9222\nChrome stderr details",
            initialized: false,
            mode: target.kind,
            pages: [],
            pid: process.pid,
            session: "default",
            target,
          }),
          readPackageVersion: async () => "0.0.0-test",
        },
      );

      expect(report.verdict).toBe("fail");
      expect(report.next).toBeUndefined();
      expect(
        report.checks.filter((check) => ["browser", "browserbase", "cdp"].includes(check.name)),
      ).toEqual([
        {
          details: { error: "connect ECONNREFUSED 127.0.0.1:9222\nChrome stderr details" },
          ...(fix === undefined ? {} : { fix }),
          message: "last start failed: connect ECONNREFUSED 127.0.0.1:9222",
          name,
          status: "fail",
        },
      ]);
      const rendered = renderDoctorReport(report);
      expect(rendered).toContain(
        `[fail] ${name.padEnd(7)} last start failed: connect ECONNREFUSED 127.0.0.1:9222`,
      );
      if (fix === undefined) {
        expect(rendered).not.toContain("\nFix:");
      } else {
        expect(rendered).toContain(`Fix: ${fix}`);
      }
    },
  );

  it("adds no component row for a running daemon without a failed start", async () => {
    const report = await buildDoctorReport(
      {
        flags: {},
        session: "default",
      },
      {
        env: { BROWSERBASE_API_KEY: "" },
        getDriverStatus: async () => ({
          browserConnected: false,
          initialized: false,
          mode: "managed-local",
          pages: [],
          pid: process.pid,
          session: "default",
          target: { headless: true, kind: "managed-local" },
        }),
        readPackageVersion: async () => "0.0.0-test",
      },
    );

    expect(report.verdict).toBe("ok");
    expect(report.checks.map((check) => check.name)).toEqual([
      "runtime",
      "session",
      "daemon",
      "target",
    ]);
  });

  it.each([
    {
      code: "remote_auth_401",
      initError:
        "Browserbase rejected your BROWSERBASE_API_KEY (401 Unauthorized). A set key makes browse default to remote mode. Check the key at https://browserbase.com/settings, run without one using --local (browse open <url> --local), or diagnose with browse doctor.",
      row: "Browserbase rejected your BROWSERBASE_API_KEY (401 Unauthorized).",
    },
    {
      code: "remote_auth_403",
      initError:
        "Browserbase refused this request (403 Forbidden). Your BROWSERBASE_API_KEY may lack access to this project, or your plan may not allow this session type. Check the key at https://browserbase.com/settings, run without one using --local (browse open <url> --local), or diagnose with browse doctor.",
      row: "Browserbase refused this request (403 Forbidden).",
    },
  ])("suggests a new key after a $code, with no daemon stop", async ({ code, initError, row }) => {
    const report = await failedStartReport({
      initError,
      initErrorCode: code,
      target: { kind: "remote" },
    });

    const fix =
      "export BROWSERBASE_API_KEY=<key from https://browserbase.com/settings>, or use --local";
    expect(report.checks).toContainEqual({
      details: { code, error: initError },
      fix,
      message: `last start failed: ${row}`,
      name: "browserbase",
      status: "fail",
    });
    const rendered = renderDoctorReport(report);
    expect(rendered).toContain(`\nStatus: fail\nFix: ${fix}`);
    expect(rendered).not.toContain("browse stop");
    expect(rendered).not.toContain("diagnose with browse doctor");
  });

  it("gives no API-key hint for other remote failures, whatever their message says", async () => {
    const initError =
      "Failed to start a remote (Browserbase) session: upstream returned 403 Forbidden. Run browse doctor to diagnose remote connectivity.";
    const report = await failedStartReport({
      initError,
      initErrorCode: "remote_session_create_failed",
      target: { kind: "remote", verified: true },
    });

    expect(report.checks).toContainEqual({
      details: { code: "remote_session_create_failed", error: initError },
      message: `last start failed: ${initError}`,
      name: "browserbase",
      status: "fail",
    });
    expect(renderDoctorReport(report)).not.toContain("\nFix:");
  });

  it.each([
    { code: "no_chrome_found", daemon: "the daemon sends the code" },
    { code: undefined, daemon: "an older daemon sends only the message" },
  ])(
    "tells the user to stop the daemon after setting CHROME_PATH when $daemon",
    async ({ code }) => {
      const report = await failedStartReport({
        initError:
          "No Chrome or Chromium found on this machine. Install one or attach to a running browser with --cdp <port>.\nChrome stderr details",
        ...(code === undefined ? {} : { initErrorCode: code }),
        session: "research",
        target: { headless: true, kind: "managed-local" },
      });

      const fix =
        "install Chrome or export CHROME_PATH=<path to Chrome or Chromium>, then run browse stop --session research and retry";
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          fix,
          message: "last start failed: No Chrome or Chromium found on this machine.",
          name: "browser",
        }),
      );
      expect(renderDoctorReport(report)).toContain(`Fix: ${fix}`);
    },
  );

  it("names the endpoint when an explicit --cdp connection failed", async () => {
    const report = await failedStartReport({
      initError: "Failed to open CDP WebSocket",
      target: { endpoint: "ws://127.0.0.1:9555/devtools/browser/x", kind: "cdp" },
    });

    const fix =
      "check that a browser is listening at ws://127.0.0.1:9555/devtools/browser/x, or pass the right --cdp <url|port>";
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        fix,
        message: "last start failed: Failed to open CDP WebSocket",
        name: "cdp",
      }),
    );
    const rendered = renderDoctorReport(report);
    expect(rendered).toContain(`Fix: ${fix}`);
    expect(rendered).not.toContain("9222");
  });

  it("suggests remote debugging only when --auto-connect found no browser", async () => {
    const report = await failedStartReport({
      initError:
        "No debuggable local browser found. Start Chrome with --remote-debugging-port=9222 or pass --cdp <url|port>.",
      target: { kind: "auto-connect" },
    });

    expect(report.checks).toContainEqual(
      expect.objectContaining({
        fix: "start Chrome with --remote-debugging-port=9222, or pass --cdp <url|port>",
        message: "last start failed: No debuggable local browser found.",
        name: "cdp",
      }),
    );
  });

  it.each([
    {
      initError: "Chrome exited before its debugging port was ready with code 0",
      name: "browser",
      target: { headless: true, kind: "managed-local" },
    },
    {
      initError: "Protocol error (Target.attachToTarget): No target with given id found",
      name: "cdp",
      target: { endpoint: "ws://127.0.0.1:9222/devtools/browser/x", kind: "cdp", targetId: "abc" },
    },
  ] as const)(
    "attaches no fix when the cause is unknown ($name)",
    async ({ initError, name, target }) => {
      const report = await failedStartReport({ initError, session: "research", target });

      expect(report.verdict).toBe("fail");
      expect(report.checks).toContainEqual({
        details: { error: initError },
        message: `last start failed: ${initError}`,
        name,
        status: "fail",
      });
      const rendered = renderDoctorReport(report);
      expect(rendered).not.toContain("\nFix:");
      expect(rendered).not.toContain("\nNext:");
    },
  );

  it("keeps the default session out of status suggestions", async () => {
    const report = await buildDoctorReport(
      {
        flags: {},
        session: "default",
      },
      {
        env: { BROWSERBASE_API_KEY: "" },
        getDriverStatus: async () => ({
          browserConnected: true,
          initialized: true,
          mode: "managed-local",
          pages: [],
          pid: process.pid,
          session: "default",
          target: { headless: true, kind: "managed-local" },
        }),
        readPackageVersion: async () => "0.0.0-test",
      },
    );

    expect(report.next).toBe("browse status");
  });

  it("checks auto-connect discovery through injectable dependencies", async () => {
    const daemonDir = await tempDaemonDir();
    const previousDaemonDir = process.env.BROWSE_DAEMON_DIR;

    try {
      process.env.BROWSE_DAEMON_DIR = daemonDir;
      const report = await buildDoctorReport(
        {
          flags: { "auto-connect": true },
          session: "default",
        },
        {
          discoverLocalCdp: async () => ({
            source: "DevToolsActivePort:/tmp/profile",
            wsUrl: "ws://127.0.0.1:9222/devtools/browser/test",
          }),
          env: { BROWSERBASE_API_KEY: "" },
          getDriverStatus: async () => null,
          readPackageVersion: async () => "0.0.0-test",
        },
      );

      expect(report).toMatchObject({
        verdict: "ok",
        checks: expect.arrayContaining([expect.objectContaining({ name: "cdp", status: "ok" })]),
      });
    } finally {
      restoreEnv("BROWSE_DAEMON_DIR", previousDaemonDir);
    }
  });

  it("surfaces the live Browserbase session identity and settings", async () => {
    const report = await buildDoctorReport(
      { flags: {}, session: "default" },
      {
        env: { BROWSERBASE_API_KEY: "test-key" },
        getDriverStatus: async () => ({
          browserbaseDebugUrl: "https://www.browserbase.com/live/sess-123",
          browserbaseSessionId: "sess-123",
          browserbaseSessionUrl: "https://www.browserbase.com/sessions/sess-123",
          browserConnected: true,
          initialized: true,
          mode: "remote",
          pages: [],
          pid: process.pid,
          session: "default",
          target: { kind: "remote", proxies: true, verified: true },
        }),
        readPackageVersion: async () => "0.0.0-test",
      },
    );

    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          details: expect.objectContaining({
            liveViewUrl: "https://www.browserbase.com/live/sess-123",
            sessionId: "sess-123",
          }),
          message: "session sess-123 — https://www.browserbase.com/sessions/sess-123",
          name: "browserbase",
          status: "ok",
        }),
        expect.objectContaining({
          message: "reusing remote (verified, proxies)",
          name: "target",
        }),
      ]),
    );
  });

  it("includes --verified/--proxies in the suggested remote open command", async () => {
    const daemonDir = await tempDaemonDir();
    const previousDaemonDir = process.env.BROWSE_DAEMON_DIR;

    try {
      process.env.BROWSE_DAEMON_DIR = daemonDir;
      const report = await buildDoctorReport(
        {
          flags: { proxies: true, remote: true, verified: true },
          session: "default",
        },
        {
          env: { BROWSERBASE_API_KEY: "test-key" },
          getDriverStatus: async () => null,
          readPackageVersion: async () => "0.0.0-test",
        },
      );

      expect(report.verdict).toBe("ok");
      expect(report.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: "remote (verified, proxies)",
            name: "target",
          }),
        ]),
      );
      expect(report.next).toBe("browse open https://example.com --remote --verified --proxies");
    } finally {
      restoreEnv("BROWSE_DAEMON_DIR", previousDaemonDir);
    }
  });
});

async function tempDaemonDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "browse-doctor-test-"));
  cleanupPaths.push(dir);
  return dir;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected TCP address."));
        return;
      }
      resolve(address.port);
    });
  });
}

function listenSocket(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
}

/** A report for a running daemon whose last browser start failed. */
function failedStartReport(input: {
  initError: string;
  initErrorCode?: string;
  session?: string;
  target: ConnectionTarget;
}) {
  const session = input.session ?? "default";
  return buildDoctorReport(
    { flags: {}, session },
    {
      env: { BROWSERBASE_API_KEY: "" },
      getDriverStatus: async () => ({
        browserConnected: false,
        initError: input.initError,
        ...(input.initErrorCode === undefined ? {} : { initErrorCode: input.initErrorCode }),
        initialized: false,
        mode: input.target.kind,
        pages: [],
        pid: process.pid,
        session,
        target: input.target,
      }),
      readPackageVersion: async () => "0.0.0-test",
    },
  );
}

function close(server: http.Server | net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}
