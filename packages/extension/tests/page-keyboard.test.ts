import { describe, expect, it } from "vitest";
import type { StagehandLogger } from "../logger.js";
import type { CDPSessionLike, CdpConnection } from "../understudy/cdp.js";
import { Page } from "../understudy/page.js";

class RecordingCDPSession implements CDPSessionLike {
  readonly sent: Array<{ method: string; params: unknown }> = [];

  constructor(readonly id: string) {}

  async send<Result = unknown>(method: string, params?: unknown): Promise<Result> {
    this.sent.push({ method, params });
    return {} as Result;
  }

  on(): void {}

  off(): void {}

  async close(): Promise<void> {}
}

function createPage(): { page: Page; session: RecordingCDPSession } {
  const session = new RecordingCDPSession("main");
  const connection = {
    targetIdForSession: (sessionId: string) => `target-${sessionId}`,
  } as CdpConnection;
  const page = new Page(connection, session, "target-main", "frame-main", {} as StagehandLogger);
  return { page, session };
}

function keyEvents(session: RecordingCDPSession) {
  return session.sent
    .filter(({ method }) => method === "Input.dispatchKeyEvent")
    .map(({ params }) => params);
}

describe("Page.keyPress named keys", () => {
  it.each([
    ["F1", 112],
    ["F5", 116],
    ["F12", 123],
    ["Insert", 45],
  ])("sends code and virtual key code for %s", async (key, vk) => {
    const { page, session } = createPage();

    await page.keyPress(key);

    expect(keyEvents(session)).toEqual([
      { type: "rawKeyDown", key, code: key, windowsVirtualKeyCode: vk, modifiers: 0 },
      { type: "keyUp", key, code: key, windowsVirtualKeyCode: vk, modifiers: 0 },
    ]);
  });

  it("keeps modifiers held for Shift+F10", async () => {
    const { page, session } = createPage();

    await page.keyPress("Shift+F10");

    expect(keyEvents(session)).toContainEqual({
      type: "rawKeyDown",
      key: "F10",
      code: "F10",
      windowsVirtualKeyCode: 121,
      modifiers: 8,
    });
  });
});
