import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StagehandAPIClient } from "../../lib/v3/api";
import { StagehandHttpError } from "../../lib/v3/types/public/apiErrors";

describe("StagehandAPIClient - streamed errors", () => {
  let originalFetch: typeof globalThis.fetch;

  function sseErrorResponse(data: Record<string, unknown>) {
    return new Response(
      `data: ${JSON.stringify({ type: "system", data: { status: "error", ...data } })}\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  }

  function createClient() {
    const client = new StagehandAPIClient({
      apiKey: "test-api-key",
      logger: vi.fn(),
    });
    (client as unknown as { sessionId: string }).sessionId = "sess-123";
    return client;
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("throws StagehandHttpError carrying the streamed status code", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        sseErrorResponse({ error: "Payment required", statusCode: 402 }),
      );

    const error = await createClient()
      .act({ input: "click the button" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StagehandHttpError);
    expect(error).toMatchObject({
      message: "Payment required",
      statusCode: 402,
    });
  });

  it("throws a plain Error when the event has no status code", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(sseErrorResponse({ error: "Something broke" }));

    const error = await createClient()
      .act({ input: "click the button" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(StagehandHttpError);
    expect((error as Error).message).toBe("Something broke");
  });

  it("carries the status code for non-streamed HTTP failures", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(new Response("nope", { status: 402 }));

    const error = await createClient()
      .act({ input: "click the button" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StagehandHttpError);
    expect((error as StagehandHttpError).statusCode).toBe(402);
  });
});
