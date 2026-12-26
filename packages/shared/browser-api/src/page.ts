import { LocatorRequestDescriptorSchema } from "@browserbasehq/stagehand-protocol/schemas";
import { PromptLocator } from "./promptLocator.js";
import { browserPlatform, type BrowserApiPlatform } from "./platform.js";
import type {
  LoadState,
  PageCDPEvent,
  PageEventName,
  PageSubscriptionEventName,
  StagehandRpcNotification,
  WebMCPToolIdentity,
  PageClickParams,
  PageDragAndDropParams,
  PageKeyPressParams,
  PageNavigationOptions,
  PagePDFOptions,
  PageRef,
  PageReloadParams,
  PageScreenshotOptions,
  PageSetExtraHTTPHeadersParams,
  PageSetViewportSizeParams,
  PageSnapshotOptions,
  SnapshotResult,
  PageTypeParams,
  PageWaitForSelectorParams,
  PageWaitForFunctionParams,
  PageWaitForTimeoutParams,
} from "@browserbasehq/stagehand-protocol/types";
import {
  StagehandMethods,
  StagehandNotifications,
} from "@browserbasehq/stagehand-protocol/schema-registry";
import { decodeBase64 } from "./base64.js";
import { Locator, type GetByTextOptions, type GetByRoleOptions, type AriaRole } from "./locator.js";
import { textQueryStep, roleQueryStep } from "@browserbasehq/stagehand-protocol/locatorSelectors";
import {
  type InitScriptSource,
  normalizeEvaluationExpression,
  normalizeFunctionWaitExpression,
  normalizeInitScriptSource,
} from "./pageScripts.js";
import type { StagehandCommandClient } from "./commandClient.js";
import { Request } from "./request.js";
import { isOlderRuntimeRejection, olderRuntimeError } from "./runtimeErrors.js";
import { Response } from "./response.js";
import { WebMCPTool } from "./webmcp.js";
import type { WebMCPToolsOptions } from "./schemas.js";

export type ScreenshotOptions = Omit<PageScreenshotOptions, "mask"> & {
  mask?: Locator[];
  path?: string;
};

export type PDFOptions = PagePDFOptions & {
  path?: string;
};

export type PageClickOptions = NonNullable<PageClickParams["options"]>;
export type PageDragAndDropOptions = NonNullable<PageDragAndDropParams["options"]>;
export type PageKeyPressOptions = NonNullable<PageKeyPressParams["options"]>;
export type PageReloadOptions = NonNullable<PageReloadParams["options"]>;
export type PageSetViewportSizeOptions = NonNullable<PageSetViewportSizeParams["options"]>;
export type PageTypeOptions = NonNullable<PageTypeParams["options"]>;
export type PageWaitForSelectorOptions = NonNullable<PageWaitForSelectorParams["options"]>;
export type PageWaitForFunctionOptions = NonNullable<PageWaitForFunctionParams["options"]>;

export interface PageEventListener {
  (event: PageCDPEvent): unknown;
}
export type ConsoleListener = PageEventListener;
export type ResponseListener = (response: Response) => unknown;
export type RequestListener = (request: Request) => unknown;
export type ToolsAddedListener = (tools: WebMCPTool[]) => unknown;
export type ToolsRemovedListener = (tools: WebMCPToolIdentity[]) => unknown;

export class CDPSubscription {
  private unsubscribePromise: Promise<void> | undefined;

  constructor(
    private readonly rpcClient: StagehandCommandClient,
    private readonly subscriptionId: string,
    private readonly removeLocalListener: () => void,
    private readonly onDisposed: () => void,
  ) {}

  unsubscribe(): Promise<void> {
    this.unsubscribePromise ??= this.unsubscribeOnce().catch((error: unknown) => {
      this.unsubscribePromise = undefined;
      throw error;
    });
    return this.unsubscribePromise;
  }

  private async unsubscribeOnce(): Promise<void> {
    this.removeLocalListener();
    await this.rpcClient.send(StagehandMethods.pageOff, {
      subscriptionId: this.subscriptionId,
    });
    this.onDisposed();
  }
}

export class Page {
  currentRef: PageRef;
  private readonly eventSubscriptions = new Set<CDPSubscription>();

  constructor(
    readonly rpcClient: StagehandCommandClient,
    ref: PageRef,
  ) {
    this.currentRef = ref;
  }

  get pageId(): string {
    return this.currentRef.pageId;
  }

  get ref(): PageRef {
    return this.currentRef;
  }

  async goto(url: string, options?: PageNavigationOptions): Promise<Response | null> {
    const result = await this.rpcClient.send(StagehandMethods.pageGoto, {
      pageId: this.pageId,
      url,
      ...(options ? { options } : {}),
    });
    this.currentRef = result.page;
    return result.response === null ? null : new Response(this.rpcClient, result.response);
  }

  async reload(options?: PageReloadOptions): Promise<Response | null> {
    const result = await this.rpcClient.send(StagehandMethods.pageReload, {
      pageId: this.pageId,
      ...(options ? { options } : {}),
    });
    this.currentRef = result.page;
    return result.response === null ? null : new Response(this.rpcClient, result.response);
  }

  async goBack(options?: PageNavigationOptions): Promise<Response | null> {
    const result = await this.rpcClient.send(StagehandMethods.pageGoBack, {
      pageId: this.pageId,
      ...(options ? { options } : {}),
    });
    this.currentRef = result.page;
    return result.response === null ? null : new Response(this.rpcClient, result.response);
  }

  async goForward(options?: PageNavigationOptions): Promise<Response | null> {
    const result = await this.rpcClient.send(StagehandMethods.pageGoForward, {
      pageId: this.pageId,
      ...(options ? { options } : {}),
    });
    this.currentRef = result.page;
    return result.response === null ? null : new Response(this.rpcClient, result.response);
  }

  async click(x: number, y: number, options?: PageClickOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageClick, {
      pageId: this.pageId,
      x,
      y,
      ...(options ? { options } : {}),
    });
  }

  async hover(x: number, y: number): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageHover, {
      pageId: this.pageId,
      x,
      y,
    });
  }

  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageScroll, {
      pageId: this.pageId,
      x,
      y,
      deltaX,
      deltaY,
    });
  }

  async dragAndDrop(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    options?: PageDragAndDropOptions,
  ): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageDragAndDrop, {
      pageId: this.pageId,
      fromX,
      fromY,
      toX,
      toY,
      ...(options ? { options } : {}),
    });
  }

  async type(text: string, options?: PageTypeOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageType, {
      pageId: this.pageId,
      text,
      ...(options ? { options } : {}),
    });
  }

  async keyPress(key: string, options?: PageKeyPressOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageKeyPress, {
      pageId: this.pageId,
      key,
      ...(options ? { options } : {}),
    });
  }

  async evaluate<R = unknown, Arg = unknown>(
    expression: string | ((arg: Arg) => R | Promise<R>),
    arg?: Arg,
  ): Promise<R> {
    const result = await this.rpcClient.send(StagehandMethods.pageEvaluate, {
      pageId: this.pageId,
      expression: normalizeEvaluationExpression(expression, arg),
    });
    return result.value as R;
  }

  async addInitScript<Arg = unknown>(script: InitScriptSource<Arg>, arg?: Arg): Promise<void> {
    const source = await normalizeInitScriptSource(
      script,
      arg,
      "page.addInitScript",
      this.rpcClient.platform,
    );
    await this.rpcClient.send(StagehandMethods.pageAddInitScript, {
      pageId: this.pageId,
      source,
    });
  }

  /** @deprecated Use onConsole(listener) instead. */
  async on(event: PageEventName, listener: PageEventListener): Promise<CDPSubscription> {
    if (event !== "console") throw new Error('page.on only supports "console" events');
    return this.onConsole(listener);
  }

  /** Subscribe to console messages from this page and its page-owned sessions. */
  async onConsole(listener: ConsoleListener): Promise<CDPSubscription> {
    return this.subscribe("console", (notification) => {
      if (notification.method === StagehandNotifications.pageCDPEvent.name) {
        return listener(notification.params.event);
      }
    });
  }

  /** Observe future requests from this page and its child frames, including redirect hops. */
  async onRequest(listener: RequestListener): Promise<CDPSubscription> {
    try {
      return await this.subscribe("request", (notification) => {
        if (
          notification.method === StagehandNotifications.pageEvent.name &&
          notification.params.event === "request"
        ) {
          return listener(new Request(this.rpcClient, notification.params.request));
        }
      });
    } catch (error) {
      if (isOlderRuntimeRejection(error, "event")) {
        throw olderRuntimeError("page.onRequest()", error);
      }
      throw error;
    }
  }

  /** Observe future response headers. Body methods wait for completion automatically. */
  async onResponse(listener: ResponseListener): Promise<CDPSubscription> {
    return this.subscribe("response", (notification) => {
      if (
        notification.method === StagehandNotifications.pageEvent.name &&
        notification.params.event === "response"
      ) {
        return listener(new Response(this.rpcClient, notification.params.response));
      }
    });
  }

  async onToolsAdded(listener: ToolsAddedListener): Promise<CDPSubscription> {
    return this.subscribe("toolsadded", (notification) => {
      if (
        notification.method === StagehandNotifications.pageEvent.name &&
        notification.params.event === "toolsadded"
      ) {
        return listener(
          notification.params.tools.map(
            (tool) => new WebMCPTool(this.rpcClient, this.pageId, tool),
          ),
        );
      }
    });
  }

  async onToolsRemoved(listener: ToolsRemovedListener): Promise<CDPSubscription> {
    return this.subscribe("toolsremoved", (notification) => {
      if (
        notification.method === StagehandNotifications.pageEvent.name &&
        notification.params.event === "toolsremoved"
      ) {
        return listener(notification.params.tools);
      }
    });
  }

  private async subscribe(
    event: PageSubscriptionEventName,
    deliver: (notification: StagehandRpcNotification) => unknown,
  ): Promise<CDPSubscription> {
    const platform = this.rpcClient.platform ?? browserPlatform;
    const subscriptionId = crypto.randomUUID();
    const removeNotificationListener = this.rpcClient.onNotification((notification) => {
      if (
        (notification.method !== StagehandNotifications.pageCDPEvent.name &&
          notification.method !== StagehandNotifications.pageEvent.name) ||
        notification.params.subscriptionId !== subscriptionId
      ) {
        return;
      }
      try {
        const result = deliver(notification);
        if (result !== null && (typeof result === "object" || typeof result === "function")) {
          void Promise.resolve(result).catch((error: unknown) =>
            reportPageEventListenerError(error, platform),
          );
        }
      } catch (error) {
        reportPageEventListenerError(error, platform);
      }
    });

    let subscription: CDPSubscription;
    subscription = new CDPSubscription(
      this.rpcClient,
      subscriptionId,
      removeNotificationListener,
      () => this.eventSubscriptions.delete(subscription),
    );
    this.eventSubscriptions.add(subscription);

    try {
      await this.rpcClient.send(StagehandMethods.pageOn, {
        pageId: this.pageId,
        subscriptionId,
        event,
        ...(event === "toolsadded" || event === "toolsremoved" ? { includeToolIds: true } : {}),
      });
      return subscription;
    } catch (error) {
      removeNotificationListener();
      try {
        await this.rpcClient.send(StagehandMethods.pageOff, { subscriptionId });
        this.eventSubscriptions.delete(subscription);
      } catch (cleanupError) {
        platform.emitWarning(
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          "STAGEHAND_PAGE_SUBSCRIPTION_CLEANUP_ERROR",
        );
      }
      throw error;
    }
  }

  async setExtraHTTPHeaders(headers: PageSetExtraHTTPHeadersParams["headers"]): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageSetExtraHTTPHeaders, {
      pageId: this.pageId,
      headers,
    });
  }

  async setViewportSize(
    width: number,
    height: number,
    options?: PageSetViewportSizeOptions,
  ): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageSetViewportSize, {
      pageId: this.pageId,
      width,
      height,
      ...(options ? { options } : {}),
    });
  }

  async waitForLoadState(state: LoadState, timeout?: number): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageWaitForLoadState, {
      pageId: this.pageId,
      state,
      ...(timeout === undefined ? {} : { timeout }),
    });
  }

  async waitForTimeout(ms: PageWaitForTimeoutParams["ms"]): Promise<void> {
    await this.rpcClient.send(StagehandMethods.pageWaitForTimeout, {
      pageId: this.pageId,
      ms,
    });
  }

  async waitForSelector(selector: string, options?: PageWaitForSelectorOptions): Promise<boolean> {
    const result = await this.rpcClient.send(StagehandMethods.pageWaitForSelector, {
      pageId: this.pageId,
      selector,
      ...(options ? { options } : {}),
    });
    return result.matched;
  }

  /** Poll in the page's main world until the expression returns a truthy JSON value. */
  async waitForFunction<R = unknown, Arg = unknown>(
    expression: string | ((arg: Arg) => R | Promise<R>),
    arg?: Arg,
    options?: PageWaitForFunctionOptions,
  ): Promise<R> {
    const result = await this.rpcClient.send(StagehandMethods.pageWaitForFunction, {
      pageId: this.pageId,
      expression: normalizeFunctionWaitExpression(expression, arg),
      ...(options ? { options } : {}),
    });
    return result.value as R;
  }

  async screenshot(options?: ScreenshotOptions): Promise<Uint8Array> {
    const { path, mask, ...screenshotOptions } = options ?? {};
    const serializedMask = mask?.map((locator) => {
      if (locator.descriptor.pageId !== this.pageId) {
        throw new TypeError("page.screenshot(): mask locators must belong to the target page");
      }
      return LocatorRequestDescriptorSchema.parse(structuredClone(locator.descriptor));
    });
    const result = await this.rpcClient.send(StagehandMethods.pageScreenshot, {
      pageId: this.pageId,
      options: {
        ...screenshotOptions,
        ...(serializedMask ? { mask: serializedMask } : {}),
      },
    });
    return await decodeCaptureResult(result.data, "screenshot", path, this.rpcClient.platform);
  }

  async pdf(options?: PDFOptions): Promise<Uint8Array> {
    const { path, ...pdfOptions } = options ?? {};
    const result = await this.rpcClient.send(StagehandMethods.pagePDF, {
      pageId: this.pageId,
      options: pdfOptions,
    });
    return await decodeCaptureResult(result.data, "pdf", path, this.rpcClient.platform);
  }

  async snapshot(options?: PageSnapshotOptions): Promise<SnapshotResult> {
    return await this.rpcClient.send(StagehandMethods.pageSnapshot, {
      pageId: this.pageId,
      ...(options ? { options } : {}),
    });
  }

  async tools(options?: WebMCPToolsOptions): Promise<WebMCPTool[]> {
    const result = await this.rpcClient.send(StagehandMethods.pageWebMCPTools, {
      pageId: this.pageId,
      includeToolIds: true,
      ...(options ? { options } : {}),
    });
    return result.tools.map(
      (descriptor) => new WebMCPTool(this.rpcClient, this.pageId, descriptor),
    );
  }

  async url(): Promise<string> {
    return await this.rpcClient.send(StagehandMethods.pageUrl, {
      pageId: this.pageId,
    });
  }

  async title(): Promise<string> {
    return await this.rpcClient.send(StagehandMethods.pageTitle, {
      pageId: this.pageId,
    });
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.eventSubscriptions].map((subscription) => subscription.unsubscribe()),
    );
    await this.rpcClient.send(StagehandMethods.pageClose, { pageId: this.pageId });
  }

  locator(selector: string): Locator {
    if (typeof selector !== "string" || selector.trim().length === 0) {
      throw new TypeError("page.locator(): selector cannot be empty");
    }
    return new Locator(
      this.rpcClient,
      LocatorRequestDescriptorSchema.parse({
        pageId: this.pageId,
        selector,
      }),
    );
  }

  getByPrompt(prompt: string): PromptLocator {
    return new PromptLocator(this.rpcClient, this.pageId, prompt);
  }

  getByText(text: string, options?: GetByTextOptions): Locator {
    return new Locator(this.rpcClient, {
      pageId: this.pageId,
      chain: { steps: [textQueryStep(text, options)] },
    });
  }

  getByRole(role: AriaRole, options?: GetByRoleOptions): Locator {
    return new Locator(this.rpcClient, {
      pageId: this.pageId,
      chain: { steps: [roleQueryStep(role, options)] },
    });
  }
}

async function decodeCaptureResult(
  data: string,
  method: "screenshot" | "pdf",
  path: string | undefined,
  platform: BrowserApiPlatform = browserPlatform,
): Promise<Uint8Array> {
  const bytes = decodeBase64(data, `page.${method}`);
  if (path !== undefined) {
    await platform.writeCaptureFile(path, bytes, method);
  }
  return bytes;
}

function reportPageEventListenerError(error: unknown, platform: BrowserApiPlatform): void {
  platform.emitWarning(
    error instanceof Error ? error.message : String(error),
    "STAGEHAND_PAGE_EVENT_LISTENER_ERROR",
  );
}
