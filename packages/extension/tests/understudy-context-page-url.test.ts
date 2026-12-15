import { afterEach, describe, expect, it, vi } from "vitest";
import type { StagehandLogger } from "../logger.ts";
import { CdpConnection, type CdpWebSocketTransport } from "../understudy/cdp.ts";
import type { ChromeTabTargetController } from "../understudy/chromeTabs.ts";
import { BrowserContext } from "../understudy/context.ts";

type Tab = {
  targetId: string;
  sessionId: string;
  /** URL in the target info Chrome sends when the tab attaches. */
  url: string;
  /** URL in the frame tree the page reads when it registers. */
  frameTreeUrl: string;
  openerId?: string;
};
type CdpRequest = { id: number; method: string; sessionId?: string };

function frame(id: string, url: string) {
  return {
    id,
    loaderId: `${id}-loader`,
    url,
    domainAndRegistry: "",
    securityOrigin: new URL(url).origin,
    mimeType: "text/html",
    secureContextType: "Secure",
    crossOriginIsolatedContextType: "NotIsolated",
    gatedAPIFeatures: [],
  };
}

class BrowserWithTabs implements CdpWebSocketTransport {
  connected = true;
  private messageHandler: (data: string) => void = () => {};
  private readonly tabsBySession = new Map<string, Tab>();

  constructor(private readonly initialTabs: Tab[]) {}

  send(payload: string): void {
    void this.respond(JSON.parse(payload) as CdpRequest);
  }

  async close(): Promise<void> {
    this.connected = false;
  }

  onMessage(handler: (data: string) => void): void {
    this.messageHandler = handler;
  }

  onClose(): void {}

  onError(): void {}

  attach(tab: Tab, waitingForDebugger = false): void {
    this.tabsBySession.set(tab.sessionId, tab);
    const { targetId, url, openerId } = tab;
    const targetInfo = {
      targetId,
      type: "page",
      url,
      attached: true,
      ...(openerId && { openerId }),
    };
    this.messageHandler(
      JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId: tab.sessionId, targetInfo, waitingForDebugger },
      }),
    );
  }

  private async respond({ id, method, sessionId }: CdpRequest): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    const tab = sessionId ? this.tabsBySession.get(sessionId) : undefined;
    let result: unknown = {};
    if (method === "Target.getTargets") {
      result = {
        targetInfos: this.initialTabs.map(({ targetId, url }) => ({
          targetId,
          type: "page",
          url,
          attached: true,
        })),
      };
    } else if (method === "Page.getFrameTree" && tab) {
      result = { frameTree: { frame: frame(`${tab.targetId}-frame`, tab.frameTreeUrl) } };
    }
    this.messageHandler(JSON.stringify({ id, result, ...(sessionId && { sessionId }) }));
    if (method === "Target.setAutoAttach" && !sessionId) {
      for (const initialTab of this.initialTabs) this.attach(initialTab);
    }
  }
}

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as unknown as StagehandLogger;
const chromeTabs: ChromeTabTargetController = {
  activeTargetId: async () => undefined,
  targetIdForTabId: async () => undefined,
  tabIdForTargetId: async () => undefined,
  activateTarget: async () => {},
};

const contexts: BrowserContext[] = [];

async function connect(browser: BrowserWithTabs): Promise<BrowserContext> {
  const context = new BrowserContext(new CdpConnection(browser, logger), logger, chromeTabs);
  contexts.push(context);
  await context.bootstrap();
  return context;
}

describe("BrowserContext page URL at registration", () => {
  afterEach(async () => {
    await Promise.all(contexts.splice(0).map((context) => context.close()));
  });

  it("reports the frame tree URL when a tab navigated between attach and registration", async () => {
    const context = await connect(
      new BrowserWithTabs([
        {
          targetId: "tab",
          sessionId: "tab-session",
          url: "https://before.example.com/",
          frameTreeUrl: "https://after.example.net/",
        },
      ]),
    );

    await vi.waitFor(() =>
      expect(context.pages().map((page) => page.url())).toEqual(["https://after.example.net/"]),
    );
  });

  it("reports a popup's target URL before its first navigation commits", async () => {
    const opener = {
      targetId: "opener",
      sessionId: "opener-session",
      url: "https://app.example.com/",
      frameTreeUrl: "https://app.example.com/",
    };
    const browser = new BrowserWithTabs([opener]);
    const context = await connect(browser);

    browser.attach(
      {
        targetId: "popup",
        sessionId: "popup-session",
        url: "https://popup.example.com/",
        frameTreeUrl: "about:blank",
        openerId: opener.targetId,
      },
      true,
    );

    await vi.waitFor(() =>
      expect(context.pages().map((page) => page.url())).toEqual([
        "https://app.example.com/",
        "https://popup.example.com/",
      ]),
    );
  });
});
