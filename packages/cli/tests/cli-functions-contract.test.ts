import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { prependPath, writeNodeExecutable } from "./helpers/node-executable.js";

import {
  jsonResponse,
  startFakeBrowserbaseServer,
  type CapturedRequest,
} from "./helpers/fake-browserbase-server.js";
import { runCli } from "./helpers/run-cli.js";
import { terminateChild } from "../src/lib/child-process.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cleanupPaths: string[] = [];
const cleanupProcesses: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  while (cleanupProcesses.length > 0) {
    const child = cleanupProcesses.pop();
    if (!child || child.killed) {
      continue;
    }
    terminateChild(child);
    await waitForExit(child);
  }

  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop();
    if (path) {
      await rm(path, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }
});

describe("functions API contracts", () => {
  const functionId = "7b6e1c42-8d93-4a15-b2f0-9c6d3e8a5041";

  it("deletes a Function and prints an acknowledgement", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(204);
        response.end();
      },
      async ({ baseUrl, requests }) => {
        const result = await runCli([
          "functions",
          "delete",
          functionId,
          "--api-key",
          "override-key",
          "--base-url",
          baseUrl,
        ]);

        expect(result.exitCode, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ deleted: true });
        expectRequest(requests[0], "DELETE", `/v1/functions/${functionId}`, "override-key");
      },
    );
  });

  it("recovers a Function and prints the restored resource", async () => {
    const recovered = {
      id: functionId,
      projectId: "73a9f6a6-c42d-4ba7-a4e4-35c7b9e8ef15",
      name: "recovered-function",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    };
    await withServer(
      (_request, response) => {
        jsonResponse(response, 200, recovered);
      },
      async ({ baseUrl, requests }) => {
        const result = await runCli([
          "functions",
          "recover",
          functionId,
          "--api-key",
          "override-key",
          "--base-url",
          baseUrl,
        ]);

        expect(result.exitCode, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(recovered);
        expectRequest(requests[0], "POST", `/v1/functions/${functionId}/recover`, "override-key");
      },
    );
  });

  it.each([
    ["delete", 404, "Function not found"],
    ["recover", 404, "Function not found"],
    ["recover", 409, "An active Function with this name already exists"],
  ])("exits nonzero when functions %s returns %i", async (action, status, message) => {
    await withServer(
      (_request, response) => {
        jsonResponse(response, status, { message });
      },
      async ({ baseUrl, requests }) => {
        const result = await runCli([
          "functions",
          action,
          functionId,
          "--api-key",
          "override-key",
          "--base-url",
          baseUrl,
        ]);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(message);
        expect(requests).toHaveLength(1);
      },
    );
  });

  it.each([".", "..", "not-a-uuid"])(
    "rejects invalid Function ID %s before making a request",
    async (invalidId) => {
      await withServer(
        (_request, response) => {
          jsonResponse(response, 500, { message: "request should not be sent" });
        },
        async ({ baseUrl, requests }) => {
          const result = await runCli([
            "functions",
            "delete",
            invalidId,
            "--api-key",
            "override-key",
            "--base-url",
            baseUrl,
          ]);

          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("Function ID must be a UUID");
          expect(requests).toHaveLength(0);
        },
      );
    },
  );

  it("publishes a Functions archive and polls build status", async () => {
    const cwd = await createFunctionFixture("functions-publish-");
    await writeFile(join(cwd, "package-lock.json"), '{"lockfileVersion":3}\n');

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/functions/builds") {
          jsonResponse(response, 200, { id: "build_123" });
          return;
        }

        if (request.method === "GET" && request.path === "/v1/functions/builds/build_123") {
          jsonResponse(response, 200, {
            builtFunctions: [{ id: "fn_123", name: "my-function" }],
            id: "build_123",
            status: "COMPLETED",
          });
          return;
        }

        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl, requests }) => {
        const result = await runCli(
          ["functions", "publish", "index.ts", "--api-key", "test-key", "--base-url", baseUrl],
          { cwd },
        );

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          id: "build_123",
          status: "COMPLETED",
        });
        expectRequest(requests[0], "POST", "/v1/functions/builds", "test-key");
        expect(requests[0]?.headers["content-type"]).toContain("multipart/form-data");
        expect(requests[0]?.bodyText).toContain('"entrypoint":"index.ts"');
        expectRequest(requests[1], "GET", "/v1/functions/builds/build_123", "test-key");
      },
    );
  });

  it("prints publish dry-run archive metadata", async () => {
    const cwd = await createFunctionFixture("functions-dry-run-");
    const fakeBin = await createFakePackageManagerBin(
      "npm",
      'process.stderr.write("npm should not run during dry-run\\n"); process.exit(99);',
    );
    await mkdir(join(cwd, ".browserbase", "functions", "manifests"), {
      recursive: true,
    });
    await writeFile(join(cwd, ".browserbase", "functions", "manifests", "local.json"), "{}");

    const result = await runCli(
      ["functions", "publish", "index.ts", "--dry-run", "--api-key", "test-key"],
      {
        cwd,
        env: {
          PATH: prependPath(fakeBin),
        },
      },
    );

    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout) as {
      dryRun: boolean;
      entrypoint: string;
      files: string[];
    };
    expect(output.dryRun).toBe(true);
    expect(output.entrypoint).toBe("index.ts");
    expect(output.files).toContain("index.ts");
    expect(output.files).toContain("package.json");
    expect(output.files.some((file) => file.startsWith(".browserbase/"))).toBe(false);
  });

  it("generates package-lock.json without registry resolved URLs", async () => {
    const cwd = await createFunctionFixture("functions-publish-lockgen-");
    const argsLog = join(cwd, "npm-args.log");
    const fakeBin = await createFakePackageManagerBin(
      "npm",
      [
        'const { writeFileSync } = require("node:fs");',
        `writeFileSync(${JSON.stringify(argsLog)}, process.argv.slice(2).join(" "));`,
        'writeFileSync("package-lock.json", JSON.stringify({ lockfileVersion: 3 }));',
      ].join("\n"),
    );

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/functions/builds") {
          jsonResponse(response, 200, { id: "build_lockgen" });
          return;
        }

        jsonResponse(response, 200, {
          id: "build_lockgen",
          status: "COMPLETED",
        });
      },
      async ({ baseUrl }) => {
        const result = await runCli(
          ["functions", "publish", "index.ts", "--api-key", "test-key", "--base-url", baseUrl],
          {
            cwd,
            env: {
              PATH: prependPath(fakeBin),
            },
          },
        );

        expect(result.exitCode).toBe(0);
        expect(await readFile(argsLog, "utf8")).toContain("--omit-lockfile-registry-resolved");
      },
    );
  });

  it("prints npm output when lockfile generation fails", async () => {
    const cwd = await createFunctionFixture("functions-publish-lockgen-fail-");
    const fakeBin = await createFakePackageManagerBin(
      "npm",
      'process.stderr.write("npm error code EBADDEVENGINES\\n"); process.exit(1);',
    );

    const result = await runCli(
      [
        "functions",
        "publish",
        "index.ts",
        "--api-key",
        "test-key",
        "--base-url",
        "http://127.0.0.1:9",
      ],
      {
        cwd,
        env: {
          PATH: prependPath(fakeBin),
        },
      },
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Failed to generate package-lock.json");
    expect(result.stderr).toContain("EBADDEVENGINES");
  });

  it("resolves local file dependencies when it generates package-lock.json", async () => {
    const cwd = await createFunctionFixture("functions-publish-local-dep-");
    await writeFile(join(cwd, "local-sdk.tgz"), "fake tarball");
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "functions-fixture",
        private: true,
        type: "module",
        dependencies: { "local-sdk": "file:local-sdk.tgz" },
      }),
    );
    const argsLog = join(await createTempDir("functions-local-dep-log-"), "npm-args.log");
    const fakeBin = await createFakePackageManagerBin(
      "npm",
      [
        'const { existsSync, writeFileSync } = require("node:fs");',
        `writeFileSync(${JSON.stringify(argsLog)}, process.argv.slice(2).join(" "));`,
        'if (!existsSync("local-sdk.tgz")) { process.stderr.write("npm error ENOENT local-sdk.tgz"); process.exit(254); }',
        'writeFileSync("package-lock.json", JSON.stringify({ lockfileVersion: 3 }));',
      ].join("\n"),
    );

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/functions/builds") {
          jsonResponse(response, 200, { id: "build_local_dep" });
          return;
        }

        jsonResponse(response, 200, {
          id: "build_local_dep",
          status: "COMPLETED",
        });
      },
      async ({ baseUrl }) => {
        const result = await runCli(
          ["functions", "publish", "index.ts", "--api-key", "test-key", "--base-url", baseUrl],
          {
            cwd,
            env: {
              PATH: prependPath(fakeBin),
            },
          },
        );

        expect(result.stderr).not.toContain("ENOENT");
        expect(result.exitCode).toBe(0);
        expect(await readFile(argsLog, "utf8")).toContain("--package-lock-only");
      },
    );
  });

  it("exits nonzero when a build fails", async () => {
    const cwd = await createFunctionFixture("functions-publish-fail-");
    await writeFile(join(cwd, "package-lock.json"), '{"lockfileVersion":3}\n');

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/functions/builds") {
          jsonResponse(response, 200, { id: "build_failed" });
          return;
        }

        jsonResponse(response, 200, {
          id: "build_failed",
          status: "FAILED",
        });
      },
      async ({ baseUrl }) => {
        const result = await runCli(
          ["functions", "publish", "index.ts", "--api-key", "test-key", "--base-url", baseUrl],
          { cwd },
        );

        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          id: "build_failed",
          status: "FAILED",
        });
      },
    );
  });

  it("invokes a deployed Function and polls invocation status", async () => {
    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/functions/fn_123/invoke") {
          jsonResponse(response, 200, {
            functionId: "fn_123",
            id: "inv_123",
            status: "RUNNING",
          });
          return;
        }

        if (request.method === "GET" && request.path === "/v1/functions/invocations/inv_123") {
          jsonResponse(response, 200, {
            functionId: "fn_123",
            id: "inv_123",
            results: { ok: true },
            status: "COMPLETED",
          });
          return;
        }

        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl, requests }) => {
        const result = await runCli([
          "functions",
          "invoke",
          "fn_123",
          "--params",
          '{"url":"https://example.com"}',
          "--api-key",
          "test-key",
          "--base-url",
          baseUrl,
        ]);

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          id: "inv_123",
          results: { ok: true },
          status: "COMPLETED",
        });
        expectRequest(requests[0], "POST", "/v1/functions/fn_123/invoke", "test-key");
        expect(requests[0]?.jsonBody).toMatchObject({
          params: { url: "https://example.com" },
        });
        expectRequest(requests[1], "GET", "/v1/functions/invocations/inv_123", "test-key");
      },
    );
  });

  it("exits nonzero when an invocation fails", async () => {
    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/functions/fn_123/invoke") {
          jsonResponse(response, 200, {
            functionId: "fn_123",
            id: "inv_failed",
            status: "RUNNING",
          });
          return;
        }

        jsonResponse(response, 200, {
          functionId: "fn_123",
          id: "inv_failed",
          status: "FAILED",
        });
      },
      async ({ baseUrl }) => {
        const result = await runCli([
          "functions",
          "invoke",
          "fn_123",
          "--api-key",
          "test-key",
          "--base-url",
          baseUrl,
        ]);

        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          id: "inv_failed",
          status: "FAILED",
        });
      },
    );
  });
});

describe("functions scaffolding and local dev", () => {
  it("scaffolds a Functions project", async () => {
    const cwd = await createTempDir("functions-init-");
    const fakeBin = await createFakePackageManagerBin();

    const result = await runCli(
      ["functions", "init", "demo-function", "--package-manager", "pnpm"],
      {
        cwd,
        env: {
          PATH: prependPath(fakeBin),
        },
      },
    );

    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout) as {
      ok: boolean;
      projectRoot: string;
    };
    expect(output.ok).toBe(true);
    expect(output.projectRoot.endsWith("demo-function")).toBe(true);

    const entrypoint = await readFile(join(cwd, "demo-function", "index.ts"), "utf8");
    expect(entrypoint).toContain('import { defineFn } from "@browserbasehq/sdk-functions";');
    expect(await readFile(join(cwd, "demo-function", ".env"), "utf8")).toContain(
      "BROWSERBASE_API_KEY=",
    );
    expect(await readFile(join(cwd, "demo-function", "pnpm-workspace.yaml"), "utf8")).toContain(
      "allowBuilds:\n  esbuild: true",
    );
  });

  it("scaffolds a Stagehand project with zod matched to Stagehand", async () => {
    const cwd = await createTempDir("functions-init-stagehand-");
    const argsLog = join(cwd, "pnpm-args.log");
    const fakeBin = await createFakePackageManagerBin(
      "pnpm",
      [
        'const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");',
        'const { join } = require("node:path");',
        "const args = process.argv.slice(2);",
        `appendFileSync(${JSON.stringify(argsLog)}, args.join(" ") + "\\n");`,
        'if (args.includes("@browserbasehq/stagehand")) {',
        '  const directory = join("node_modules", "@browserbasehq", "stagehand");',
        "  mkdirSync(directory, { recursive: true });",
        '  writeFileSync(join(directory, "package.json"), JSON.stringify({ dependencies: { zod: "4.4.3" } }));',
        "}",
      ].join("\n"),
    );

    const result = await runCli(
      ["functions", "init", "demo-function", "--package-manager", "pnpm"],
      {
        cwd,
        env: {
          PATH: prependPath(fakeBin),
        },
      },
    );

    expect(result.exitCode).toBe(0);
    const calls = (await readFile(argsLog, "utf8")).trim().split("\n");
    expect(calls).toContain("add @browserbasehq/sdk-functions @browserbasehq/stagehand");
    expect(calls).toContain("add zod@4.4.3");
    expect(calls).toContain("add -D typescript @types/node");
    expect(calls.some((call) => call.includes("playwright-core"))).toBe(false);

    const projectRoot = join(cwd, "demo-function");
    const starter = await readFile(join(projectRoot, "index.ts"), "utf8");
    expect(starter).toContain("browserbase.connect(");
    expect(starter).not.toContain("await browser.close()");
    expect(starter).toContain("Stagehand.create({ browser })");
  });

  it("runs a local dev server and invokes a function", async () => {
    const cwd = await createTempDir("functions-dev-");
    const port = await getFreePort();
    await writeRuntimeEntrypoint(cwd);

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/sessions") {
          jsonResponse(response, 200, {
            connectUrl: "ws://example.test/devtools",
            id: "sess_123",
          });
          return;
        }

        if (request.method === "POST" && request.path === "/v1/sessions/sess_123") {
          jsonResponse(response, 200, {
            id: "sess_123",
            status: "REQUEST_RELEASE",
          });
          return;
        }

        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl, requests }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        await waitForStdout(child, '"ok": true');

        const allowedOrigin = `http://localhost:${port}`;
        const optionsResponse = await fetch(
          `http://127.0.0.1:${port}/v1/functions/test-function/invoke`,
          {
            headers: {
              origin: allowedOrigin,
            },
            method: "OPTIONS",
          },
        );
        expect(optionsResponse.status).toBe(204);
        expect(optionsResponse.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
        expect(optionsResponse.headers.get("vary")).toBe("Origin");
        await expect(optionsResponse.text()).resolves.toBe("");

        const invokeResponse = await fetch(
          `http://127.0.0.1:${port}/v1/functions/test-function/invoke`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: allowedOrigin,
            },
            body: JSON.stringify({ params: { answer: 42 } }),
          },
        );
        expect(invokeResponse.status).toBe(200);
        expect(invokeResponse.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
        await expect(invokeResponse.json()).resolves.toMatchObject({
          ok: true,
          params: { answer: 42 },
          sessionId: "sess_123",
          secrets: {},
        });

        await waitForRequests(requests, 2);
        expectRequest(requests[0], "POST", "/v1/sessions", "test-key");
        expectRequest(requests[1], "POST", "/v1/sessions/sess_123", "test-key");
      },
    );
  }, 30_000);

  it.each([false, true])(
    "authenticates runtime polls and completion without changing invocation access (runtime error: %s)",
    async (runtimeError) => {
      const cwd = await createTempDir("functions-dev-runtime-auth-");
      const port = await getFreePort();
      const controlDir = await createTempDir("functions-dev-runtime-control-");
      const invocationFile = join(controlDir, "invocation.json");
      const releaseFile = join(controlDir, "release");
      await writeRuntimeEntrypoint(cwd, {
        runtimeControl: { invocationFile, releaseFile, runtimeError },
      });

      await withServer(
        async (request, response) => {
          if (request.method === "POST" && request.path === "/v1/sessions") {
            jsonResponse(response, 200, {
              connectUrl: "ws://example.test/devtools",
              id: "sess_auth",
            });
            return;
          }
          if (request.method === "POST" && request.path === "/v1/sessions/sess_auth") {
            jsonResponse(response, 200, { status: "REQUEST_RELEASE" });
            return;
          }
          jsonResponse(response, 404, { error: "not found" });
        },
        async ({ baseUrl, requests }) => {
          const child = spawn(
            process.execPath,
            [
              join(repoRoot, "bin/run.js"),
              "functions",
              "dev",
              "runtime-entry.mjs",
              "--port",
              String(port),
              "--api-key",
              "test-key",
              "--base-url",
              baseUrl,
            ],
            { cwd, env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] },
          );
          cleanupProcesses.push(child);
          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += chunk.toString();
          });
          const stdout = await waitForStdout(child, '"ok": true');
          const publicUrl = `http://127.0.0.1:${port}`;
          expect(JSON.parse(stdout)).toEqual({ ok: true, runtimeConnected: true, url: publicUrl });

          const headers: Record<string, string> = runtimeError
            ? { origin: `http://localhost:${port}` }
            : {};
          const rejectRuntimeRequest = async (path: string, method = "GET") => {
            const response = await fetch(`${publicUrl}${path}`, {
              method,
              headers,
              ...(method === "POST" ? { body: JSON.stringify({ handledBy: "other caller" }) } : {}),
              signal: AbortSignal.timeout(2_000),
            });
            expect(response.status).toBe(404);
            await expect(response.json()).resolves.toEqual({ error: "Not found." });
          };
          const wrongPrefix = `/${"0".repeat(64)}`;
          for (const prefix of ["", wrongPrefix]) {
            await rejectRuntimeRequest(`${prefix}/2018-06-01/runtime/invocation/next`);
          }
          expect(requests).toHaveLength(0);

          const invocation = fetch(`${publicUrl}/v1/functions/test-function/invoke`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ params: { answer: 42 } }),
            signal: AbortSignal.timeout(15_000),
          });
          void invocation.catch(() => {});
          try {
            const { requestId, runtimeApi } = JSON.parse(
              await waitForFileText(invocationFile, "requestId"),
            );
            const token = new URL(`http://${runtimeApi}`).pathname.slice(1);
            expect(token).toMatch(/^[a-f0-9]{64}$/);
            expect(stdout).not.toContain(token);
            expect(stderr).not.toContain(token);
            for (const prefix of ["", wrongPrefix, `/${token}extra`]) {
              await rejectRuntimeRequest(`${prefix}/2018-06-01/runtime/invocation/next`);
              for (const endpoint of ["response", "error"]) {
                await rejectRuntimeRequest(
                  `${prefix}/2018-06-01/runtime/invocation/${requestId}/${endpoint}`,
                  "POST",
                );
              }
            }
            expect(requests).toHaveLength(1);
          } finally {
            await writeFile(releaseFile, "ready");
          }

          const response = await invocation;
          expect(response.status).toBe(runtimeError ? 500 : 200);
          await expect(response.json()).resolves.toEqual(
            runtimeError
              ? {
                  error: {
                    errorMessage: "Expected runtime error",
                    errorType: "Error",
                    stackTrace: [],
                  },
                }
              : { ok: true, params: { answer: 42 }, sessionId: "sess_auth", secrets: {} },
          );
          await waitForRequests(requests, 2);
          expectRequest(requests[1], "POST", "/v1/sessions/sess_auth", "test-key");
        },
      );
    },
    30_000,
  );

  it("supports the real Functions SDK through results, errors, and hot reload", async () => {
    const cwd = await createTempDir("functions-dev-sdk-");
    const port = await getFreePort();
    const markerFile = join(await createTempDir("functions-dev-sdk-marker-"), "loaded.json");
    await writeSdkEntrypoint(cwd, markerFile, 1);
    let sessionCount = 0;

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/sessions") {
          sessionCount += 1;
          jsonResponse(response, 200, {
            connectUrl: "ws://example.test/devtools",
            id: `sess_sdk_${sessionCount}`,
          });
          return;
        }
        if (request.method === "POST" && request.path.startsWith("/v1/sessions/sess_sdk_")) {
          jsonResponse(response, 200, { status: "REQUEST_RELEASE" });
          return;
        }
        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl, requests }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
              BROWSE_DISABLE_UPDATE_CHECK: "1",
              DO_NOT_TRACK: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);
        await waitForStdout(child, '"ok": true');
        const firstWorker = JSON.parse(await waitForFileText(markerFile, '"version":1'));

        // The SDK re-polls asynchronously after posting each result. Retry only the
        // server's explicit not-ready response, without masking failures or hung invocations.
        const invokeWhenReady = async (params: Record<string, unknown>) => {
          const deadline = Date.now() + 10_000;
          while (true) {
            const response = await fetch(
              `http://127.0.0.1:${port}/v1/functions/test-function/invoke`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ params }),
                signal: AbortSignal.timeout(10_000),
              },
            );
            if (response.status !== 503 || Date.now() >= deadline) return response;
            await response.text();
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
          }
        };

        const first = await invokeWhenReady({ answer: 42 });
        expect(first.status).toBe(200);
        await expect(first.json()).resolves.toEqual({
          version: 1,
          params: { answer: 42 },
          sessionId: "sess_sdk_1",
          secrets: {},
        });

        const failed = await invokeWhenReady({ fail: true });
        expect(failed.status).toBe(500);
        await expect(failed.json()).resolves.toMatchObject({
          error: { errorMessage: "Expected SDK handler error", errorType: "Error" },
        });

        const recovered = await invokeWhenReady({ afterError: true });
        expect(recovered.status).toBe(200);
        await expect(recovered.json()).resolves.toMatchObject({
          version: 1,
          params: { afterError: true },
        });
        await waitForRequests(requests, sessionCount * 2);

        await writeSdkEntrypoint(cwd, markerFile, 2);
        const secondWorker = JSON.parse(await waitForFileText(markerFile, '"version":2'));
        expect(secondWorker.pid).not.toBe(firstWorker.pid);
        const reloaded = await invokeWhenReady({ afterReload: true });
        expect(reloaded.status).toBe(200);
        await expect(reloaded.json()).resolves.toMatchObject({
          version: 2,
          params: { afterReload: true },
        });

        await waitForRequests(requests, sessionCount * 2);
        const created = requests.filter((request) => request.path === "/v1/sessions");
        const released = requests.filter((request) =>
          request.path.startsWith("/v1/sessions/sess_sdk_"),
        );
        expect(created.length).toBeGreaterThanOrEqual(4);
        expect(released).toHaveLength(created.length);
        for (const request of created) {
          expectRequest(request, "POST", "/v1/sessions", "test-key");
          expect(request.jsonBody).toEqual({ keepAlive: true });
        }
        for (let index = 0; index < released.length; index += 1) {
          expectRequest(released[index], "POST", `/v1/sessions/sess_sdk_${index + 1}`, "test-key");
          expect(released[index]?.jsonBody).toMatchObject({ status: "REQUEST_RELEASE" });
        }
      },
    );
  }, 30_000);

  it("blocks browser origins outside loopback before creating a session", async () => {
    const cwd = await createTempDir("functions-dev-cors-");
    const port = await getFreePort();
    await writeRuntimeEntrypoint(cwd);

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/sessions") {
          jsonResponse(response, 200, {
            connectUrl: "ws://example.test/devtools",
            id: "sess_123",
          });
          return;
        }

        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl, requests }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        await waitForStdout(child, '"ok": true');

        const blockedOrigin = "https://evil.example";
        const optionsResponse = await fetch(
          `http://127.0.0.1:${port}/v1/functions/test-function/invoke`,
          {
            headers: {
              origin: blockedOrigin,
            },
            method: "OPTIONS",
          },
        );
        expect(optionsResponse.status).toBe(403);
        expect(optionsResponse.headers.get("access-control-allow-origin")).toBeNull();

        const invokeResponse = await fetch(
          `http://127.0.0.1:${port}/v1/functions/test-function/invoke`,
          {
            body: JSON.stringify({ params: { answer: 42 } }),
            headers: {
              "content-type": "application/json",
              origin: blockedOrigin,
            },
            method: "POST",
          },
        );
        expect(invokeResponse.status).toBe(403);
        expect(invokeResponse.headers.get("access-control-allow-origin")).toBeNull();
        await expect(invokeResponse.json()).resolves.toMatchObject({
          error: "Origin is not allowed.",
        });

        await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
        expect(requests).toHaveLength(0);
      },
    );
  }, 30_000);

  it("reports not ready if the local runtime never connects", async () => {
    const cwd = await createTempDir("functions-dev-runtime-not-ready-");
    const port = await getFreePort();
    await writeIdleRuntimeEntrypoint(cwd);

    await withServer(
      async (_request, response) => {
        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              BROWSERBASE_FUNCTIONS_DEV_STARTUP_TIMEOUT_MS: "0",
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        const stdout = await waitForStdout(child, '"ok": false');
        expect(stdout).toContain('"ok": false');
        expect(stdout).toContain('"runtimeConnected": false');
        expect(stdout).toContain(`"url": "http://127.0.0.1:${port}"`);
        expect(stdout).toContain("runtime has not connected");

        const healthResponse = await fetch(`http://127.0.0.1:${port}/`);
        expect(healthResponse.status).toBe(200);
      },
    );
  }, 30_000);

  it("returns a JSON error if local session creation fails", async () => {
    const cwd = await createTempDir("functions-dev-session-fail-");
    const port = await getFreePort();
    await writeRuntimeEntrypoint(cwd);

    await withServer(
      async (_request, response) => {
        jsonResponse(response, 500, { message: "session create failed" });
      },
      async ({ baseUrl }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        await waitForStdout(child, '"ok": true');

        const invokeResponse = await fetch(
          `http://127.0.0.1:${port}/v1/functions/test-function/invoke`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({ params: {} }),
          },
        );
        expect(invokeResponse.status).toBe(500);
        await expect(invokeResponse.json()).resolves.toMatchObject({
          error: "session create failed",
        });
        expect(child.exitCode).toBe(null);
      },
    );
  }, 30_000);

  it("continues accepting local invokes if session cleanup fails", async () => {
    const cwd = await createTempDir("functions-dev-cleanup-fail-");
    const port = await getFreePort();
    const runtimeStatusLog = join(cwd, "runtime-response-status.log");
    await writeRuntimeEntrypoint(cwd, { runtimeStatusLog });
    let sessionCount = 0;

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/sessions") {
          sessionCount += 1;
          jsonResponse(response, 200, {
            connectUrl: "ws://example.test/devtools",
            id: `sess_${sessionCount}`,
          });
          return;
        }

        if (request.method === "POST" && request.path.startsWith("/v1/sessions/sess_")) {
          jsonResponse(response, 500, { message: "cleanup failed" });
          return;
        }

        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        await waitForStdout(child, '"ok": true');

        const first = await invokeLocalFunction(port, { attempt: 1 });
        expect(first.status).toBe(200);
        await expect(first.json()).resolves.toMatchObject({
          ok: true,
          sessionId: "sess_1",
        });
        await waitForFileText(runtimeStatusLog, "202\n");

        const second = await invokeLocalFunction(port, { attempt: 2 });
        expect(second.status).toBe(200);
        await expect(second.json()).resolves.toMatchObject({
          ok: true,
          sessionId: "sess_2",
        });
        await waitForFileText(runtimeStatusLog, "202\n202\n");
      },
    );
  }, 30_000);

  it("fails the active invoke if the runtime response payload is malformed", async () => {
    const cwd = await createTempDir("functions-dev-malformed-response-");
    const port = await getFreePort();
    const runtimeStatusLog = join(cwd, "runtime-response-status.log");
    await writeRuntimeEntrypoint(cwd, {
      malformedResponse: true,
      runtimeStatusLog,
    });
    let sessionCount = 0;

    await withServer(
      async (request, response) => {
        if (request.method === "POST" && request.path === "/v1/sessions") {
          sessionCount += 1;
          jsonResponse(response, 200, {
            connectUrl: "ws://example.test/devtools",
            id: `sess_${sessionCount}`,
          });
          return;
        }

        if (request.method === "POST" && request.path.startsWith("/v1/sessions/sess_")) {
          jsonResponse(response, 200, { status: "REQUEST_RELEASE" });
          return;
        }

        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        await waitForStdout(child, '"ok": true');

        const first = await invokeLocalFunction(port, { attempt: 1 });
        expect(first.status).toBe(500);
        expect(first.headers.get("access-control-allow-origin")).toBeNull();
        await expect(first.json()).resolves.toMatchObject({
          error: {
            errorMessage: expect.stringContaining("Invalid runtime response payload"),
          },
        });
        await waitForFileText(runtimeStatusLog, "400\n");

        const second = await invokeLocalFunction(port, { attempt: 2 });
        expect(second.status).toBe(500);
        await expect(second.json()).resolves.toMatchObject({
          error: {
            errorMessage: expect.stringContaining("Invalid runtime response payload"),
          },
        });
        await waitForFileText(runtimeStatusLog, "400\n400\n");
      },
    );
  }, 30_000);

  it("shuts down if the runtime process already exited", async () => {
    const cwd = await createTempDir("functions-dev-runtime-exit-");
    const port = await getFreePort();
    await writeExitingRuntimeEntrypoint(cwd);

    await withServer(
      async (_request, response) => {
        jsonResponse(response, 404, { error: "not found" });
      },
      async ({ baseUrl }) => {
        const child = spawn(
          process.execPath,
          [
            join(repoRoot, "bin/run.js"),
            "functions",
            "dev",
            "runtime-entry.mjs",
            "--port",
            String(port),
            "--api-key",
            "test-key",
            "--base-url",
            baseUrl,
          ],
          {
            cwd,
            env: {
              ...process.env,
              NODE_ENV: "test",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanupProcesses.push(child);

        await waitForStdout(child, '"ok": true', 15_000);
        terminateChild(child);
        await waitForExit(child, 5_000);
        expect(child.exitCode ?? child.signalCode).not.toBe(null);
      },
    );
  }, 30_000);

  it("keeps runtime log lines intact when output arrives in pieces", async () => {
    const cwd = await createTempDir("functions-dev-split-logs-");
    const port = await getFreePort();
    await writeSplitLogRuntimeEntrypoint(cwd);

    const child = spawn(
      process.execPath,
      [
        join(repoRoot, "bin/run.js"),
        "functions",
        "dev",
        "runtime-entry.mjs",
        "--port",
        String(port),
        "--api-key",
        "test-key",
      ],
      {
        cwd,
        env: { ...process.env, NODE_ENV: "test" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    cleanupProcesses.push(child);

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    await expect.poll(() => stderr, { timeout: 15_000 }).toContain("stderr done");
    await expect.poll(() => stderr, { timeout: 15_000 }).toContain("stdout done");
    expect(stderr.split("\n")).toEqual(
      expect.arrayContaining(["stdout: 日本語 ✓", "stderr: 日本語 ✓"]),
    );
  }, 30_000);
});

async function createFunctionFixture(prefix: string): Promise<string> {
  const cwd = await createTempDir(prefix);
  await writeFile(join(cwd, "index.ts"), "export const value = 1;\n");
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify(
      {
        name: "functions-fixture",
        private: true,
        type: "module",
      },
      null,
      2,
    ),
  );
  return cwd;
}

async function createTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  cleanupPaths.push(directory);
  return directory;
}

async function createFakePackageManagerBin(
  name = "pnpm",
  contents = "process.exit(0);",
): Promise<string> {
  const directory = await createTempDir("functions fake bin-");
  await writeNodeExecutable(directory, name, contents);
  return directory;
}

async function writeSdkEntrypoint(cwd: string, markerFile: string, version: number): Promise<void> {
  // Resolve without importing: importing the SDK starts its runtime loop.
  const sdkUrl = import.meta.resolve("@browserbasehq/sdk-functions");
  await writeFile(
    join(cwd, "runtime-entry.mjs"),
    `
import { writeFileSync } from "node:fs";
import { defineFn } from ${JSON.stringify(sdkUrl)};

defineFn("test-function", async (context, params) => {
  if (params.fail) throw new Error("Expected SDK handler error");
  return { version: ${version}, params, sessionId: context.session.id, secrets: context.secrets };
}, { sessionConfig: { keepAlive: true } });
writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ version: ${version}, pid: process.pid }));
`,
  );
}

async function writeRuntimeEntrypoint(
  cwd: string,
  options: {
    malformedResponse?: boolean;
    runtimeStatusLog?: string;
    runtimeControl?: { invocationFile: string; releaseFile: string; runtimeError: boolean };
  } = {},
): Promise<void> {
  await writeFile(
    join(cwd, "runtime-entry.mjs"),
    `
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const manifestsDir = join(process.cwd(), ".browserbase", "functions", "manifests");
mkdirSync(manifestsDir, { recursive: true });
writeFileSync(join(manifestsDir, "test-function.json"), JSON.stringify({
  name: "test-function",
  config: {},
}, null, 2));

const runtimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
const runtimeStatusLog = ${options.runtimeStatusLog ? JSON.stringify(options.runtimeStatusLog) : "null"};
const runtimeControl = ${JSON.stringify(options.runtimeControl ?? null)};

while (true) {
  const next = await fetch(\`http://\${runtimeApi}/2018-06-01/runtime/invocation/next\`);
  const requestId = next.headers.get("Lambda-Runtime-Aws-Request-Id");
  const event = await next.json();
  if (runtimeControl) {
    writeFileSync(runtimeControl.invocationFile, JSON.stringify({ requestId, runtimeApi }), { mode: 0o600 });
    while (!existsSync(runtimeControl.releaseFile)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (runtimeControl.runtimeError) {
      await fetch(\`http://\${runtimeApi}/2018-06-01/runtime/invocation/\${requestId}/error\`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ errorMessage: "Expected runtime error", errorType: "Error", stackTrace: [] }),
      });
      continue;
    }
  }
  ${
    options.malformedResponse
      ? `
  const malformedResponse = await fetch(\`http://\${runtimeApi}/2018-06-01/runtime/invocation/\${requestId}/response\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  if (runtimeStatusLog) {
    appendFileSync(runtimeStatusLog, \`\${malformedResponse.status}\\n\`);
  }
  continue;
`
      : ""
  }
  const response = await fetch(\`http://\${runtimeApi}/2018-06-01/runtime/invocation/\${requestId}/response\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ok: true,
      params: event.params,
      sessionId: event.context.session.id,
      secrets: event.context.secrets,
    }),
  });
  if (runtimeStatusLog) {
    appendFileSync(runtimeStatusLog, \`\${response.status}\\n\`);
  }
}
`,
  );
}

async function writeExitingRuntimeEntrypoint(cwd: string): Promise<void> {
  await writeFile(
    join(cwd, "runtime-entry.mjs"),
    `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const manifestsDir = join(process.cwd(), ".browserbase", "functions", "manifests");
mkdirSync(manifestsDir, { recursive: true });
writeFileSync(join(manifestsDir, "test-function.json"), JSON.stringify({
  name: "test-function",
  config: {},
}, null, 2));

const runtimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
const controller = new AbortController();
setTimeout(() => controller.abort(), 50);
try {
  await fetch(\`http://\${runtimeApi}/2018-06-01/runtime/invocation/next\`, {
    signal: controller.signal,
  });
} catch {
}
`,
  );
}

async function writeIdleRuntimeEntrypoint(cwd: string): Promise<void> {
  await writeFile(
    join(cwd, "runtime-entry.mjs"),
    `
setInterval(() => {}, 1_000);
`,
  );
}

// Splits a line inside a multi-byte character, as a full pipe buffer does.
async function writeSplitLogRuntimeEntrypoint(cwd: string): Promise<void> {
  await writeFile(
    join(cwd, "runtime-entry.mjs"),
    `
import { setTimeout as sleep } from "node:timers/promises";

for (const name of ["stdout", "stderr"]) {
  const line = Buffer.from(name + ": 日本語 ✓\\n");
  const splitAt = line.indexOf(Buffer.from("日")) + 1;
  process[name].write(line.subarray(0, splitAt));
  await sleep(200);
  process[name].write(line.subarray(splitAt));
  process[name].write(name + " done\\n");
}

setInterval(() => {}, 1_000);
`,
  );
}

async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not allocate test port.");
  }
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  return address.port;
}

async function invokeLocalFunction(
  port: number,
  params: Record<string, unknown>,
): Promise<Response> {
  return await fetch(`http://127.0.0.1:${port}/v1/functions/test-function/invoke`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({ params }),
  });
}

async function waitForFileText(filePath: string, expectedText: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  let lastText = "";
  while (Date.now() < deadline) {
    try {
      lastText = await readFile(filePath, "utf8");
      if (lastText.includes(expectedText)) {
        return lastText;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Timed out waiting for ${filePath} to include ${expectedText}. Saw: ${lastText}`);
}

async function withServer(
  handler: (
    request: CapturedRequest,
    response: Parameters<typeof jsonResponse>[0],
  ) => Promise<void> | void,
  callback: (server: Awaited<ReturnType<typeof startFakeBrowserbaseServer>>) => Promise<void>,
): Promise<void> {
  const server = await startFakeBrowserbaseServer(handler);
  try {
    await callback(server);
  } finally {
    await server.close();
  }
}

function expectRequest(
  request: CapturedRequest | undefined,
  method: string,
  path: string,
  apiKey: string,
): void {
  expect(request).toBeDefined();
  expect(request?.method).toBe(method);
  expect(request?.path).toBe(path);
  expect(request?.headers["x-bb-api-key"]).toBe(apiKey);
}

async function waitForStdout(
  child: ChildProcessWithoutNullStreams,
  text: string,
  timeoutMs = 10_000,
): Promise<string> {
  return await new Promise<string>((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for stdout to include ${text}. Saw stdout: ${stdout}. Saw stderr: ${stderr}`,
        ),
      );
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes(text)) {
        clearTimeout(timer);
        resolvePromise(stdout);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Dev server exited early with code ${code}. Saw stdout: ${stdout}. Saw stderr: ${stderr}`,
        ),
      );
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function waitForRequests(requests: CapturedRequest[], count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (requests.length >= count) {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Timed out waiting for ${count} requests. Saw ${requests.length}.`);
}

async function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 10_000,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for child process to exit."));
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}
