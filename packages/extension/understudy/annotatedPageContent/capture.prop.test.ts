import { create, toBinary } from "@bufbuild/protobuf";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeoutError } from "../../errors.js";
import { browserWebSocketFactory } from "../browserWebSocketTransport.js";
import { CdpConnection, type CDPSessionLike } from "../cdp.js";
import { Page } from "../page.js";
import { Progress } from "../progress.js";
import {
  AnnotatedPageContentSchema,
  AnnotatedPageContentVersion,
} from "./common_quality_data_pb.js";
import * as decoding from "./decode.js";
import { AnnotatedPageContentUnavailableError, captureAnnotatedPageContent } from "./index.js";

function fcParams(defaultSeed: number, defaultRuns = 80): fc.Parameters<unknown> {
  const numRuns = Number(process.env.FC_NUM_RUNS);
  return {
    numRuns: Number.isInteger(numRuns) && numRuns > 0 ? numRuns : defaultRuns,
    ...(process.env.FC_UNSEEDED === "1" ? {} : { seed: defaultSeed }),
  };
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly sent: string[] = [];
  readyState = FakeWebSocket.CONNECTING;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1000, reason: "" }));
  }

  receive(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const validPayload = Buffer.from(
  toBinary(
    AnnotatedPageContentSchema,
    create(AnnotatedPageContentSchema, {
      version: AnnotatedPageContentVersion.ANNOTATED_PAGE_CONTENT_VERSION_1_0,
    }),
  ),
).toString("base64");

function makeSession(send: CDPSessionLike["send"]): CDPSessionLike {
  return {
    id: "session-1",
    send,
    on: vi.fn(),
    off: vi.fn(),
    close: vi.fn(async () => {}),
  };
}

describe("APC capture & CDP error classification properties", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("quiet-logs ONLY Page.getAnnotatedPageContent -32601 & always preserves cause", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "Page.getAnnotatedPageContent",
          "Runtime.evaluate",
          "DOM.getDocument",
          "Page.captureScreenshot",
        ),
        fc.oneof(fc.constant(-32601), fc.constant(-32000), fc.constant(-32602), fc.integer()),
        fc.string({ maxLength: 40 }),
        fc.option(fc.jsonValue(), { nil: undefined }),
        async (method, code, message, data) => {
          const debug = vi.fn();
          const error = vi.fn();
          const connection = await CdpConnection.connect("ws://cdp.test", browserWebSocketFactory, {
            debug,
            error,
          });
          const socket = FakeWebSocket.instances.at(-1)!;
          const pending = connection.send(method);
          const requestId = (JSON.parse(socket.sent[0]!) as { id: number }).id;
          const protocolError = data === undefined ? { code, message } : { code, message, data };
          const wireError = JSON.parse(JSON.stringify(protocolError)) as unknown;
          socket.receive(JSON.stringify({ id: requestId, error: protocolError }));

          const failure = await pending.catch((err: unknown) => err);
          expect(failure).toBeInstanceOf(Error);
          expect((failure as Error).message).toBe(`${code} ${message}`);
          expect((failure as Error).cause).toStrictEqual(wireError);

          const shouldBeQuiet = method === "Page.getAnnotatedPageContent" && code === -32601;
          if (shouldBeQuiet) {
            expect(error).not.toHaveBeenCalled();
            expect(debug).toHaveBeenCalledWith(
              "CDP annotated page content capture is unavailable",
              expect.objectContaining({ requestId, method, error: `${code} ${message}` }),
            );
          } else {
            expect(error).toHaveBeenCalledExactlyOnceWith(
              "CDP response failed",
              expect.objectContaining({ requestId, method, error: `${code} ${message}` }),
            );
          }

          await connection.close();
        },
      ),
      fcParams(0xa9c2001, 60),
    );
  });

  it("classifies -32601 Error causes as unavailable & preserves all other failures verbatim", async () => {
    const errorCaseArb = fc.oneof(
      fc.record({
        kind: fc.constant("unavailable" as const),
        message: fc.string({ maxLength: 30 }),
        causeMessage: fc.string({ maxLength: 30 }),
      }),
      fc.record({
        kind: fc.constant("otherCode" as const),
        code: fc.integer().filter((n) => n !== -32601),
        message: fc.string({ maxLength: 30 }),
      }),
      fc.record({
        kind: fc.constant("nonObjectCause" as const),
        cause: fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.string(),
          fc.constant(-32601),
        ),
      }),
      fc.record({
        kind: fc.constant("nonError" as const),
        thrown: fc.oneof(fc.constant({ cause: { code: -32601 } }), fc.string(), fc.constant(null)),
      }),
    );

    await fc.assert(
      fc.asyncProperty(errorCaseArb, async (entry) => {
        const progress = new Progress("capture", 5_000);
        try {
          let thrown: unknown;
          switch (entry.kind) {
            case "unavailable":
              thrown = new Error(entry.message, {
                cause: { code: -32601, message: entry.causeMessage },
              });
              break;
            case "otherCode":
              thrown = new Error(entry.message, { cause: { code: entry.code } });
              break;
            case "nonObjectCause":
              thrown = new Error("failure", { cause: entry.cause });
              break;
            case "nonError":
              thrown = entry.thrown;
              break;
            default: {
              const exhaustive: never = entry;
              throw exhaustive;
            }
          }

          const session = makeSession(
            vi.fn(async () => Promise.reject(thrown)) as CDPSessionLike["send"],
          );
          const caught = await captureAnnotatedPageContent(session, progress).catch(
            (e: unknown) => e,
          );

          if (entry.kind === "unavailable") {
            expect(caught).toBeInstanceOf(AnnotatedPageContentUnavailableError);
            expect((caught as Error).cause).toBe(thrown);
          } else {
            expect(caught).toBe(thrown);
            expect(caught).not.toBeInstanceOf(AnnotatedPageContentUnavailableError);
          }
        } finally {
          progress.dispose();
        }
      }),
      fcParams(0xa9c2002, 80),
    );
  });

  it("rejects arbitrary malformed CDP responses without invoking decoder", async () => {
    const malformedResponseArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.boolean(),
      fc.integer(),
      fc.string(),
      fc.array(fc.anything(), { maxLength: 3 }),
      fc.record({
        content: fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.integer(),
          fc.boolean(),
          fc.record({ data: fc.string() }),
          fc.array(fc.string(), { maxLength: 2 }),
        ),
      }),
    );

    await fc.assert(
      fc.asyncProperty(malformedResponseArb, async (response) => {
        const progress = new Progress("capture", 5_000);
        const decodeSpy = vi.spyOn(decoding, "decodeAnnotatedPageContent");
        try {
          const session = makeSession(vi.fn(async () => response) as CDPSessionLike["send"]);
          await expect(captureAnnotatedPageContent(session, progress)).rejects.toThrow(
            "Invalid annotated page content response: expected a base64 content string",
          );
          expect(decodeSpy).not.toHaveBeenCalled();
        } finally {
          decodeSpy.mockRestore();
          progress.dispose();
        }
      }),
      fcParams(0xa9c2003, 60),
    );
  });

  it("enforces deadline & cancellation races without decoding late results or leaking timers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 10, max: 200 }),
        fc.integer({ min: 0, max: 250 }),
        fc.constantFrom("lateResolve", "lateReject32601", "cancelDuring") as fc.Arbitrary<
          "lateResolve" | "lateReject32601" | "cancelDuring"
        >,
        async (timeout, preElapsed, mode) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
          const progress = new Progress("apc-race", timeout);
          const decodeSpy = vi.spyOn(decoding, "decodeAnnotatedPageContent");
          try {
            let resolveSend!: (value: unknown) => void;
            let rejectSend!: (err: unknown) => void;
            const send = vi.fn(
              () =>
                new Promise((res, rej) => {
                  resolveSend = res;
                  rejectSend = rej;
                }),
            );
            const session = makeSession(send as CDPSessionLike["send"]);
            const page = Object.assign(Object.create(Page.prototype) as Page, {
              mainSession: session,
            });

            if (preElapsed >= timeout) {
              await vi.advanceTimersByTimeAsync(preElapsed);
              await expect(page.captureAnnotatedPageContent(progress)).rejects.toThrow(
                TimeoutError,
              );
              expect(send).not.toHaveBeenCalled();
              expect(decodeSpy).not.toHaveBeenCalled();
              return;
            }

            if (mode === "cancelDuring") {
              const controller = new AbortController();
              vi.spyOn(progress, "signal", "get").mockReturnValue(controller.signal);
              const reason = new Error("aborted-in-flight");
              await vi.advanceTimersByTimeAsync(preElapsed);
              const pending = page.captureAnnotatedPageContent(progress);
              const expectation = expect(pending).rejects.toBe(reason);
              await vi.advanceTimersByTimeAsync(0);
              controller.abort(reason);
              await expectation;
              resolveSend({ content: validPayload });
              await vi.advanceTimersByTimeAsync(0);
              expect(send).toHaveBeenCalledOnce();
              expect(decodeSpy).not.toHaveBeenCalled();
              return;
            }

            await vi.advanceTimersByTimeAsync(preElapsed);
            const pending = page.captureAnnotatedPageContent(progress);
            const expectation = expect(pending).rejects.toThrow(TimeoutError);
            await vi.advanceTimersByTimeAsync(timeout - preElapsed);
            await expectation;

            if (mode === "lateResolve") {
              resolveSend({ content: validPayload });
            } else {
              rejectSend(new Error("unavailable", { cause: { code: -32601 } }));
            }
            await vi.advanceTimersByTimeAsync(0);
            expect(send).toHaveBeenCalledOnce();
            expect(decodeSpy).not.toHaveBeenCalled();
          } finally {
            decodeSpy.mockRestore();
            progress.dispose();
            expect(vi.getTimerCount()).toBe(0);
            vi.restoreAllMocks();
            vi.useRealTimers();
          }
        },
      ),
      fcParams(0xa9c2004, 50),
    );
  });
});
