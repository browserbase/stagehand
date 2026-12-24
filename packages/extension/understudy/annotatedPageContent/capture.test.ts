import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeoutError } from "../../errors.js";
import type { CDPSessionLike } from "../cdp.js";
import { Page } from "../page.js";
import { Progress } from "../progress.js";
import * as decoding from "./decode.js";
import { AnnotatedPageContentUnavailableError, captureAnnotatedPageContent } from "./index.js";

const content = readFileSync(new URL("./fixtures/content.base64", import.meta.url), "utf8").trim();

describe("internal annotated page content capture", () => {
  let progress: Progress;
  let session: CDPSessionLike;
  const send = vi.fn(async (_method: string, _params?: object): Promise<unknown> => ({ content }));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    progress = new Progress("prompt selection", 100);
    send.mockReset().mockResolvedValue({ content });
    session = {
      id: "main-session",
      send: send as CDPSessionLike["send"],
      on: vi.fn(),
      off: vi.fn(),
      close: vi.fn(async () => {}),
    };
  });

  afterEach(() => {
    progress.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("captures through the page's main session & preserves structured metadata", async () => {
    const page = Object.assign(Object.create(Page.prototype) as Page, { mainSession: session });
    const result = await page.captureAnnotatedPageContent(progress);
    expect(send.mock.calls).toEqual([
      ["Page.getAnnotatedPageContent", { includeActionableInformation: true }],
    ]);
    expect(result.mainFrameData).toEqual({
      documentIdentifier: { serializedToken: "main-document" },
      url: "https://main.example/",
      mediaData: { durationMilliseconds: "9007199254740993", isPlaying: false },
    });
    expect(result.rootNode?.childrenNodes).toHaveLength(4);
    expect(result.rootNode?.childrenNodes?.[2]).toMatchObject({
      contentAttributes: {
        commonAncestorDomNodeId: 50,
        iframeData: { frameData: { documentIdentifier: { serializedToken: "child-document" } } },
      },
      childrenNodes: [
        {
          contentAttributes: {
            commonAncestorDomNodeId: 42,
            redactionDecision: "REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD",
            formControlData: { fieldValue: "" },
          },
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(() => progress.throwIfStopped()).toThrow(TimeoutError);
  });

  it("reports an unavailable method with the original error as its cause", async () => {
    const cause = new Error("Method unavailable", {
      cause: { code: -32601, message: "'Page.getAnnotatedPageContent' wasn't found" },
    });
    send.mockRejectedValue(cause);
    const result = captureAnnotatedPageContent(session, progress);
    await expect(result).rejects.toBeInstanceOf(AnnotatedPageContentUnavailableError);
    await expect(result).rejects.toMatchObject({
      message: expect.stringContaining(
        "requires a browser supporting Page.getAnnotatedPageContent",
      ),
      cause,
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    "-32000 WebContents not found.",
    "-32000 Not attached to an active page",
    "-32000 Failed to get annotated page content: extraction failed",
    "-32602 Invalid parameters",
    "CDP connection closed: socket-close",
    "-32601 without a structured protocol error",
  ])("preserves other capture failures: %s", async (message) => {
    const failure = new Error(message);
    send.mockRejectedValue(failure);
    await expect(captureAnnotatedPageContent(session, progress)).rejects.toBe(failure);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, {}, { content: null }, { content: 42 }])(
    "rejects a malformed response: %j",
    async (response) => {
      send.mockResolvedValue(response);
      await expect(captureAnnotatedPageContent(session, progress)).rejects.toThrow(
        "Invalid annotated page content response: expected a base64 content string",
      );
    },
  );

  it.each([
    ["not!base64", "Invalid annotated page content payload"],
    ["EgU=", "Invalid annotated page content payload"],
    ["", "Unsupported annotated page content version"],
    ["CGM=", "Unsupported annotated page content version: 99"],
  ])("preserves decoder failures: %s", async (payload, message) => {
    send.mockResolvedValue({ content: payload });
    await expect(captureAnnotatedPageContent(session, progress)).rejects.toThrow(message);
  });

  it("does not send a command when the parent's deadline has already expired", async () => {
    vi.spyOn(performance, "now").mockReturnValue(101);
    await expect(captureAnnotatedPageContent(session, progress)).rejects.toThrow(TimeoutError);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["resolves", "rejects"] as const)(
    "uses the remaining budget & ignores a late command that %s",
    async (outcome) => {
      let resolve!: (value: unknown) => void;
      let reject!: (error: Error) => void;
      send.mockReturnValue(
        new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        }),
      );
      const decode = vi.spyOn(decoding, "decodeAnnotatedPageContent");
      const page = Object.assign(Object.create(Page.prototype) as Page, { mainSession: session });
      await vi.advanceTimersByTimeAsync(80);
      const result = page.captureAnnotatedPageContent(progress);
      const stopped = expect(result).rejects.toThrow("prompt selection timed out after 100ms");
      await vi.advanceTimersByTimeAsync(20);
      await stopped;
      await expect(result).rejects.toBe(progress.signal.reason);
      if (outcome === "resolves") resolve({ content });
      else reject(new Error("Method unavailable", { cause: { code: -32601 } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(decode).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each(["before capture", "during capture"] as const)(
    "preserves cancellation %s without decoding late results",
    async (when) => {
      const controller = new AbortController();
      vi.spyOn(progress, "signal", "get").mockReturnValue(controller.signal);
      const reason = new Error("selection cancelled");
      let resolve!: (value: unknown) => void;
      send.mockReturnValue(
        new Promise((res) => {
          resolve = res;
        }),
      );
      const decode = vi.spyOn(decoding, "decodeAnnotatedPageContent");
      if (when === "before capture") controller.abort(reason);
      const result = captureAnnotatedPageContent(session, progress);
      const stopped = expect(result).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(reason);
      await stopped;
      resolve({ content });
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(when === "before capture" ? 0 : 1);
      expect(decode).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "honors the deadline during synchronous decoding (throws: %s)",
    async (throws) => {
      vi.spyOn(decoding, "decodeAnnotatedPageContent").mockImplementation(() => {
        vi.spyOn(performance, "now").mockReturnValue(101);
        if (throws) throw new Error("Invalid annotated page content payload");
        return {};
      });
      const result = captureAnnotatedPageContent(session, progress);
      await expect(result).rejects.toThrow("while decoding annotated page content");
      await expect(result).rejects.toBe(progress.signal.reason);
      expect(progress.signal.reason).toBeInstanceOf(TimeoutError);
    },
  );
});
