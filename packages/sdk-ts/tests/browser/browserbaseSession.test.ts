import { describe, expect, it, vi } from "vitest";
import Browserbase from "@browserbasehq/sdk";
import { STAGEHAND_PROTOCOL_VERSION } from "@browserbasehq/stagehand-protocol/schemas";
import {
  BrowserbaseSessionError,
  createBrowserbaseApiClient,
  createBrowserbaseSessionClient,
  type BrowserbaseApiClient,
} from "../../src/browser/browserbaseSession.js";
import type { BrowserbaseClientOptions } from "../../src/clientSchemas.js";
import { STAGEHAND_SDK_CLIENT_INFO } from "../../src/sdkIdentity.js";
import { STAGEHAND_SDK_VERSION } from "../../src/version.js";

const FINGERPRINT = "a".repeat(64);

describe("Browserbase session creation", () => {
  it("maps session creation and release to the official SDK surface", async () => {
    const create = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
    }));
    const update = vi.fn(async () => ({}));
    const retrieve = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      region: "us-west-2" as const,
    }));
    const createSdk = vi.fn(() => ({
      extensions: {
        create: vi.fn(async () => ({ id: "ext_stagehand" })),
        delete: vi.fn(async () => {}),
      },
      sessions: { create, retrieve, update },
    }));
    const clientOptions = { timeout: 5_000, maxRetries: 0 };
    const client = createBrowserbaseApiClient(
      "bb_key",
      "https://api.dev.browserbase.com",
      clientOptions,
      createSdk,
    );

    await expect(client.createSession({ region: "us-west-2" })).resolves.toStrictEqual({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
    });
    await client.releaseSession("session_123");
    await expect(client.retrieveSession("session_123")).resolves.toStrictEqual({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      region: "us-west-2",
    });

    expect(createSdk).toHaveBeenCalledWith(
      "bb_key",
      "https://api.dev.browserbase.com",
      clientOptions,
    );
    expect(create).toHaveBeenCalledWith({ region: "us-west-2" });
    expect(update).toHaveBeenCalledWith("session_123", { status: "REQUEST_RELEASE" });
    expect(retrieve).toHaveBeenCalledWith("session_123");
  });

  it("builds the Browserbase SDK client from the supplied client options", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            id: "session_123",
            connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const client = createBrowserbaseApiClient("bb_key", "https://api.dev.browserbase.com", {
      defaultHeaders: { "X-Caller": "app" },
      defaultQuery: { trace: "1" },
      maxRetries: 0,
      fetch: fetch as unknown as BrowserbaseClientOptions["fetch"],
    });

    await client.createSession({ region: "us-west-2" });

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.dev.browserbase.com/v1/sessions?trace=1");
    const headers = new Headers(init?.headers as HeadersInit);
    expect(headers.get("X-Caller")).toBe("app");
    expect(headers.get("X-BB-API-Key")).toBe("bb_key");
  });

  it("validates session data returned by the Browserbase SDK", async () => {
    const client = createBrowserbaseApiClient("bb_key", "https://api.browserbase.com", {}, () => ({
      extensions: {
        create: vi.fn(async () => ({ id: "ext_stagehand" })),
        delete: vi.fn(async () => {}),
      },
      sessions: {
        create: vi.fn(async () => ({ id: "session_123", connectUrl: 42 })),
        retrieve: vi.fn(async () => ({
          id: "session_123",
          connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
          region: "moon-1",
        })),
        update: vi.fn(async () => ({})),
      },
    }));

    await expect(client.createSession({})).rejects.toThrow();
    await expect(client.retrieveSession("session_123")).rejects.toThrow();
  });

  it("connects to and explicitly releases an existing running session", async () => {
    const retrieveSession = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      region: "eu-central-1" as const,
    }));
    const releaseSession = vi.fn(async () => {});
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ retrieveSession, releaseSession }),
        provisionExtension: vi.fn(),
      },
    );

    const connection = await client.connectSession?.("session_123");
    expect(connection).toMatchObject({
      sessionId: "session_123",
      cdpUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      region: "eu-central-1",
    });
    expect(retrieveSession).toHaveBeenCalledWith("session_123");
    expect(releaseSession).not.toHaveBeenCalled();

    await connection?.close?.();
    await connection?.close?.();
    expect(releaseSession).toHaveBeenCalledOnce();
    expect(releaseSession).toHaveBeenCalledWith("session_123");
  });

  it("rejects a Browserbase session without a connection URL", async () => {
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({
          retrieveSession: async () => ({ id: "session_123" }),
        }),
        provisionExtension: vi.fn(),
      },
    );

    await expect(client.connectSession?.("session_123")).rejects.toThrow(
      "not available for connection",
    );
  });

  it("sanitizes Browserbase session retrieval failures", async () => {
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({
          retrieveSession: async () => {
            throw new Error("request failed for bb_secret at wss://private.example");
          },
        }),
        provisionExtension: vi.fn(),
      },
    );

    const error = await client.connectSession?.("session_123").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BrowserbaseSessionError);
    expect((error as Error).message).toBe("Failed to retrieve the Browserbase session");
    expect((error as Error).cause).toBeUndefined();
  });

  it("creates a session with the provisioned extension and maps its connection URL", async () => {
    const cleanupExtension = vi.fn(async () => {});
    const createSession = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
    }));
    const releaseSession = vi.fn(async () => {});
    const browserbase = fakeBrowserbaseApiClient({ createSession, releaseSession });
    const provisionExtension = vi.fn(async () => ({
      extensionId: "ext_stagehand",
      cleanup: cleanupExtension,
    }));
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase,
        provisionExtension,
      },
    );

    const session = await client.createSession({
      keepAlive: false,
      region: "eu-central-1",
      userMetadata: {
        stagehand: "false",
        stagehand_sdk_language: "python",
        stagehand_sdk_version: "0.0.0-spoofed",
        suite: "unit",
      },
    });

    expect(provisionExtension).toHaveBeenCalledWith(browserbase);
    expect(createSession).toHaveBeenCalledWith({
      extensionId: "ext_stagehand",
      keepAlive: false,
      region: "eu-central-1",
      userMetadata: {
        stagehand: "true",
        stagehand_sdk_language: "typescript",
        stagehand_sdk_version: STAGEHAND_SDK_VERSION,
        suite: "unit",
      },
    });
    expect(session.cdpUrl).toBe("wss://connect.browserbase.com/devtools/browser/session_123");
    expect(session.sessionId).toBe("session_123");

    await session.close?.();
    await session.close?.();
    expect(releaseSession).toHaveBeenCalledOnce();
    expect(releaseSession).toHaveBeenCalledWith("session_123");
    expect(cleanupExtension).toHaveBeenCalledOnce();
  });

  it.each([{ extensionId: "ext_caller" }, { browserSettings: { extensionId: "ext_caller" } }])(
    "reuses a caller-owned extension without provisioning or deleting it",
    async (params) => {
      const createSession = vi.fn(async () => ({
        id: "session_123",
        connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      }));
      const releaseSession = vi.fn(async () => {});
      const provisionExtension = vi.fn();
      const client = createBrowserbaseSessionClient(
        "bb_key",
        "https://api.browserbase.com",
        {},
        {
          browserbase: fakeBrowserbaseApiClient({ createSession, releaseSession }),
          provisionExtension,
        },
      );

      const session = await client.createSession(params);

      expect(provisionExtension).not.toHaveBeenCalled();
      expect(createSession).toHaveBeenCalledWith({
        ...params,
        userMetadata: {
          stagehand: "true",
          stagehand_sdk_language: "typescript",
          stagehand_sdk_version: STAGEHAND_SDK_VERSION,
        },
      });

      await session.close?.();
      expect(releaseSession).toHaveBeenCalledWith("session_123");
    },
  );

  it.each([{}, { extensionId: "ext_caller" }, { browserSettings: { extensionId: "ext_caller" } }])(
    "loads the built-in extension without uploading one when stagehand is true",
    async (params) => {
      const createSession = vi.fn(async () => ({
        id: "session_123",
        connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      }));
      const releaseSession = vi.fn(async () => {});
      const provisionExtension = vi.fn();
      const client = createBrowserbaseSessionClient(
        "bb_key",
        "https://api.browserbase.com",
        {},
        {
          browserbase: fakeBrowserbaseApiClient({ createSession, releaseSession }),
          provisionExtension,
          readExtensionFingerprint: async () => FINGERPRINT,
        },
      );

      const session = await client.createSession({ ...params, stagehand: true });
      await session.close?.();

      expect(provisionExtension).not.toHaveBeenCalled();
      expect(createSession).toHaveBeenCalledWith({
        ...params,
        stagehand: {
          protocolVersion: STAGEHAND_PROTOCOL_VERSION,
          clientInfo: { ...STAGEHAND_SDK_CLIENT_INFO },
          extensionFingerprint: FINGERPRINT,
        },
        userMetadata: {
          stagehand: "true",
          stagehand_sdk_language: "typescript",
          stagehand_sdk_version: STAGEHAND_SDK_VERSION,
        },
      });
      expect(releaseSession).toHaveBeenCalledWith("session_123");
    },
  );

  it("keeps the caller's metadata next to the SDK tags when stagehand is true", async () => {
    const createSession = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
    }));
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ createSession }),
        readExtensionFingerprint: async () => FINGERPRINT,
      },
    );

    await client.createSession({ stagehand: true, userMetadata: { suite: "unit" } });

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userMetadata: {
          suite: "unit",
          stagehand: "true",
          stagehand_sdk_language: "typescript",
          stagehand_sdk_version: STAGEHAND_SDK_VERSION,
        },
      }),
    );
  });

  it("omits an unreadable extension fingerprint from the built-in extension request", async () => {
    const createSession = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
    }));
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ createSession }),
        provisionExtension: vi.fn(),
        readExtensionFingerprint: async () => {
          throw new Error("missing build file");
        },
      },
    );

    await client.createSession({ stagehand: true });

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        stagehand: {
          protocolVersion: STAGEHAND_PROTOCOL_VERSION,
          clientInfo: { ...STAGEHAND_SDK_CLIENT_INFO },
        },
      }),
    );
  });

  it("uploads the bundled extension and sends no stagehand key when stagehand is false", async () => {
    const cleanupExtension = vi.fn(async () => {});
    const createSession = vi.fn(async () => ({
      id: "session_123",
      connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
    }));
    const provisionExtension = vi.fn(async () => ({
      extensionId: "ext_stagehand",
      cleanup: cleanupExtension,
    }));
    const readExtensionFingerprint = vi.fn(async () => FINGERPRINT);
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ createSession }),
        provisionExtension,
        readExtensionFingerprint,
      },
    );

    const session = await client.createSession({ stagehand: false });
    await session.close?.();

    expect(provisionExtension).toHaveBeenCalledOnce();
    expect(readExtensionFingerprint).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledWith({
      extensionId: "ext_stagehand",
      userMetadata: {
        stagehand: "true",
        stagehand_sdk_language: "typescript",
        stagehand_sdk_version: STAGEHAND_SDK_VERSION,
      },
    });
    expect(cleanupExtension).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "an unavailable built-in extension with a caller extension",
      params: { stagehand: true, extensionId: "ext_caller" },
      error: unavailableError,
      hinted: true,
    },
    {
      name: "a plain 400 with stagehand",
      params: { stagehand: true },
      error: () => apiError(400, "stagehand rejected for bb_secret"),
      hinted: false,
    },
    {
      name: "a 401 with stagehand",
      params: { stagehand: true },
      error: () => apiError(401, "stagehand rejected for bb_secret"),
      hinted: false,
    },
    {
      name: "a transport error with stagehand",
      params: { stagehand: true },
      error: () => new Error("socket hang up for bb_secret"),
      hinted: false,
    },
  ])("adds the built-in extension hint only on $name", async ({ params, error, hinted }) => {
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({
          createSession: vi.fn(async () => {
            throw error();
          }),
        }),
        provisionExtension: vi.fn(),
        readExtensionFingerprint: async () => FINGERPRINT,
      },
    );

    const caught = await client.createSession(params).catch((rejection: unknown) => rejection);

    expect(caught).toBeInstanceOf(BrowserbaseSessionError);
    expect((caught as Error).message).toBe(
      hinted
        ? "Failed to create a Browserbase session. Browserbase's built-in Stagehand extension is " +
            "not available for this project or region yet, and Stagehand did not upload its " +
            "bundled one because an `extensionId` was passed. Remove `stagehand: true` or the " +
            "`extensionId`."
        : "Failed to create a Browserbase session",
    );
    expect((caught as Error).cause).toBeUndefined();
  });

  it("uploads the bundled extension once when the built-in extension is unavailable", async () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const cleanupExtension = vi.fn(async () => {});
    const createSession = vi
      .fn<BrowserbaseApiClient["createSession"]>()
      .mockRejectedValueOnce(unavailableError())
      .mockResolvedValueOnce({
        id: "session_123",
        connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      });
    const releaseSession = vi.fn(async () => {});
    const provisionExtension = vi.fn(async () => ({
      extensionId: "ext_stagehand",
      cleanup: cleanupExtension,
    }));
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ createSession, releaseSession }),
        provisionExtension,
        readExtensionFingerprint: async () => FINGERPRINT,
      },
    );

    try {
      const session = await client.createSession({
        stagehand: true,
        region: "eu-central-1",
        userMetadata: { suite: "unit" },
      });
      await session.close?.();

      expect(provisionExtension).toHaveBeenCalledOnce();
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(createSession.mock.calls[0]![0]).toHaveProperty("stagehand");
      expect(createSession).toHaveBeenLastCalledWith({
        extensionId: "ext_stagehand",
        region: "eu-central-1",
        userMetadata: {
          suite: "unit",
          stagehand: "true",
          stagehand_sdk_language: "typescript",
          stagehand_sdk_version: STAGEHAND_SDK_VERSION,
        },
      });
      expect(session.sessionId).toBe("session_123");
      expect(releaseSession).toHaveBeenCalledWith("session_123");
      expect(cleanupExtension).toHaveBeenCalledOnce();
      expect(emitWarning).toHaveBeenCalledOnce();
      expect(emitWarning).toHaveBeenCalledWith(
        expect.stringContaining("not available for this project or region"),
        { code: "STAGEHAND_BUILT_IN_EXTENSION_UNAVAILABLE" },
      );
    } finally {
      emitWarning.mockRestore();
    }
  });

  it("surfaces a failed upload-path create after the built-in extension is unavailable", async () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const cleanupExtension = vi.fn(async () => {});
    const createSession = vi
      .fn<BrowserbaseApiClient["createSession"]>()
      .mockRejectedValueOnce(unavailableError())
      .mockRejectedValueOnce(unavailableError());
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ createSession }),
        provisionExtension: async () => ({
          extensionId: "ext_stagehand",
          cleanup: cleanupExtension,
        }),
        readExtensionFingerprint: async () => FINGERPRINT,
      },
    );

    try {
      const error = await client
        .createSession({ stagehand: true })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(BrowserbaseSessionError);
      expect((error as Error).message).toBe("Failed to create a Browserbase session");
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(cleanupExtension).toHaveBeenCalledOnce();
      expect(emitWarning).toHaveBeenCalledOnce();
    } finally {
      emitWarning.mockRestore();
    }
  });

  it.each([
    { name: "the fallback", params: { stagehand: true }, creates: 1, warnings: 1 },
    { name: "an ordinary launch", params: {}, creates: 0, warnings: 0 },
  ])("surfaces a failed upload the same way on $name", async ({ params, creates, warnings }) => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const uploadError = new Error("upload failed");
    const createSession = vi
      .fn<BrowserbaseApiClient["createSession"]>()
      .mockRejectedValueOnce(unavailableError());
    const uploadExtension = vi.fn(async () => {
      throw uploadError;
    });
    const releaseSession = vi.fn(async () => {});
    const deleteExtension = vi.fn(async () => {});
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({
          createSession,
          uploadExtension,
          releaseSession,
          deleteExtension,
        }),
        readExtensionFingerprint: async () => FINGERPRINT,
      },
    );

    try {
      const error = await client.createSession(params).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(BrowserbaseSessionError);
      expect((error as Error).message).toBe(
        "Failed to upload the Stagehand extension to Browserbase after 1 attempt(s).",
      );
      expect((error as Error).cause).toBe(uploadError);
      expect(uploadExtension).toHaveBeenCalledOnce();
      expect(createSession).toHaveBeenCalledTimes(creates);
      expect(releaseSession).not.toHaveBeenCalled();
      expect(deleteExtension).not.toHaveBeenCalled();
      expect(emitWarning).toHaveBeenCalledTimes(warnings);
    } finally {
      emitWarning.mockRestore();
    }
  });

  it.each([
    {
      name: "a 400 without the code",
      params: { stagehand: true },
      error: () => apiError(400, "x"),
    },
    {
      name: "another status with the code",
      params: { stagehand: true },
      error: () => apiError(403, "x", { code: "stagehand_unavailable" }),
    },
    {
      name: "a caller extension",
      params: { stagehand: true, extensionId: "ext_caller" },
      error: unavailableError,
    },
    { name: "an opted-out launch", params: {}, error: unavailableError },
  ])("does not fall back to an upload on $name", async ({ params, error }) => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const createSession = vi.fn(async () => {
      throw error();
    });
    const provisionExtension = vi.fn(async () => ({
      extensionId: "ext_stagehand",
      cleanup: async () => {},
    }));
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase: fakeBrowserbaseApiClient({ createSession }),
        provisionExtension,
        readExtensionFingerprint: async () => FINGERPRINT,
      },
    );

    try {
      await expect(client.createSession(params)).rejects.toBeInstanceOf(BrowserbaseSessionError);
      expect(createSession).toHaveBeenCalledOnce();
      expect(provisionExtension).toHaveBeenCalledTimes("stagehand" in params ? 0 : 1);
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });

  it.each([
    { params: {}, error: () => apiError(400, "stagehand rejected for bb_secret") },
    {
      params: { stagehand: false },
      error: () => apiError(400, "stagehand rejected for bb_secret"),
    },
    { params: {}, error: () => new Error("concurrency limit reached") },
  ])(
    "deletes the uploaded extension when session creation fails with $params",
    async ({ params, error: createError }) => {
      const cleanupExtension = vi.fn(async () => {});
      const browserbase = fakeBrowserbaseApiClient({
        createSession: vi.fn(async () => {
          throw createError();
        }),
      });
      const client = createBrowserbaseSessionClient(
        "bb_key",
        "https://api.browserbase.com",
        {},
        {
          browserbase,
          provisionExtension: async () => ({
            extensionId: "ext_stagehand",
            cleanup: cleanupExtension,
          }),
        },
      );

      const error = await client.createSession(params).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BrowserbaseSessionError);
      expect((error as Error).message).toBe("Failed to create a Browserbase session");
      expect((error as Error).cause).toBeUndefined();
      expect(cleanupExtension).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      response: { id: "", connectUrl: "wss://connect.browserbase.com/session" },
      message: "empty session ID",
      expectedRelease: undefined,
    },
    {
      response: { id: "session_123", connectUrl: " " },
      message: "empty connection URL",
      expectedRelease: "session_123",
    },
  ])("cleans up an invalid Browserbase response with $message", async (testCase) => {
    const cleanupExtension = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const browserbase = fakeBrowserbaseApiClient({
      createSession: vi.fn(async () => testCase.response),
      releaseSession,
    });
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase,
        provisionExtension: async () => ({
          extensionId: "ext_stagehand",
          cleanup: cleanupExtension,
        }),
      },
    );

    await expect(client.createSession({})).rejects.toThrow(testCase.message);
    expect(cleanupExtension).toHaveBeenCalledOnce();
    if (testCase.expectedRelease) {
      expect(releaseSession).toHaveBeenCalledWith(testCase.expectedRelease);
    } else {
      expect(releaseSession).not.toHaveBeenCalled();
    }
  });

  it("deletes the uploaded extension even when session release fails", async () => {
    const cleanupExtension = vi.fn(async () => {});
    const releaseError = new Error("release failed");
    const browserbase = fakeBrowserbaseApiClient({
      releaseSession: vi.fn(async () => {
        throw releaseError;
      }),
    });
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase,
        provisionExtension: async () => ({
          extensionId: "ext_stagehand",
          cleanup: cleanupExtension,
        }),
      },
    );
    const session = await client.createSession({});

    await expect(session.close?.()).rejects.toBe(releaseError);
    expect(cleanupExtension).toHaveBeenCalledOnce();
  });

  it("does not repeat a successful release when extension cleanup is retried", async () => {
    const cleanupError = new Error("extension cleanup failed");
    const cleanupExtension = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(cleanupError)
      .mockResolvedValueOnce();
    const releaseSession = vi.fn(async () => {});
    const browserbase = fakeBrowserbaseApiClient({ releaseSession });
    const client = createBrowserbaseSessionClient(
      "bb_key",
      "https://api.browserbase.com",
      {},
      {
        browserbase,
        provisionExtension: async () => ({
          extensionId: "ext_stagehand",
          cleanup: cleanupExtension,
        }),
      },
    );
    const session = await client.createSession({});

    await expect(session.close?.()).rejects.toBe(cleanupError);
    await expect(session.close?.()).resolves.toBeUndefined();
    expect(releaseSession).toHaveBeenCalledOnce();
    expect(cleanupExtension).toHaveBeenCalledTimes(2);
  });
});

function apiError(status: number, message: string, body: Record<string, unknown> = {}) {
  return Browserbase.APIError.generate(status, { message, ...body }, undefined, {});
}

function unavailableError() {
  return apiError(400, "stagehand is not enabled", {
    statusCode: 400,
    error: "Bad Request",
    code: "stagehand_unavailable",
  });
}

function fakeBrowserbaseApiClient(
  overrides: Partial<BrowserbaseApiClient> = {},
): BrowserbaseApiClient {
  return {
    async uploadExtension() {
      return { id: "ext_stagehand" };
    },
    async deleteExtension() {},
    async createSession() {
      return {
        id: "session_123",
        connectUrl: "wss://connect.browserbase.com/devtools/browser/session_123",
      };
    },
    async retrieveSession(sessionId) {
      return {
        id: sessionId,
        connectUrl: `wss://connect.browserbase.com/devtools/browser/${sessionId}`,
      };
    },
    async releaseSession() {},
    ...overrides,
  };
}
