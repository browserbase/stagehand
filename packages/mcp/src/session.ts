import {
  browserbase,
  localBrowser,
  Stagehand,
  type StagehandBrowser,
} from "@browserbasehq/stagehand";
import type { StagehandBrowserConfig } from "./config.js";
import { StagehandFacadeTools } from "./facade/tools.js";
import { closeAll } from "./lifecycle.js";
import type { StagehandToolProvider } from "./tools.js";

type Resources = {
  browser: StagehandBrowser;
  stagehand: Stagehand;
  tools: StagehandFacadeTools;
};

/**
 * One browser, launched on first tool call and reused for the rest of the
 * session. Launching lazily keeps `initialize` and `tools/list` free, so a
 * client can connect and inspect the surface without paying for a browser it
 * may never drive.
 */
export class StagehandBrowserSession {
  private resources: Promise<Resources> | undefined;
  private closed = false;
  private usedAt = Date.now();

  constructor(private readonly config: StagehandBrowserConfig) {}

  /** Timestamp of the most recent tool call, for idle reaping. */
  get lastUsedAt(): number {
    return this.usedAt;
  }

  /** True once {@link close} has been called; the session is not reusable. */
  get isClosed(): boolean {
    return this.closed;
  }

  readonly provider: StagehandToolProvider = async () => {
    this.usedAt = Date.now();
    if (this.closed) throw new Error("This Stagehand MCP session has been closed.");
    // A failed launch must not be cached, otherwise a transient credential or
    // Chrome error would poison every later call in the session.
    this.resources ??= this.launch().catch((error: unknown) => {
      this.resources = undefined;
      throw error;
    });
    return (await this.resources).tools;
  };

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const resources = await this.resources?.catch(() => undefined);
    if (!resources) return;
    await closeAll([
      {
        close: async () => {
          await resources.stagehand.close().catch(() => undefined);
          await resources.browser.close();
        },
      },
    ]);
  }

  private async launch(): Promise<Resources> {
    const { browser: browserConfig, stagehand: stagehandConfig } = this.config;
    const browser =
      browserConfig.type === "browserbase"
        ? await browserbase.launch(browserConfig.launchOptions)
        : await localBrowser.launch(browserConfig.launchOptions);
    try {
      const stagehand = await Stagehand.create({ browser, ...stagehandConfig });
      return { browser, stagehand, tools: new StagehandFacadeTools(stagehand) };
    } catch (error) {
      await browser.close().catch(() => undefined);
      throw error;
    }
  }
}
