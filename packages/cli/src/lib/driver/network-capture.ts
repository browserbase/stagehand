import { promises as fs } from "node:fs";
import path from "node:path";

import {
  ensurePrivateDir,
  ensureRuntimeDir,
  getNetworkDir,
  writePrivateFile,
} from "./daemon/paths.js";
import { NetworkCdpSidecar, type NetworkCdpSession } from "./network-cdp-sidecar.js";

interface PendingRequest {
  body: string | null;
  headers: Record<string, string>;
  id: string;
  method: string;
  resourceType: string;
  timestamp: string;
  url: string;
}

interface ResponseMetadata {
  headers: Record<string, string>;
  mimeType: string;
  status: number;
  statusText: string;
}

interface CdpResponse {
  headers?: Record<string, string>;
  mimeType?: string;
  status?: number;
  statusText?: string;
}

type StagehandV4Page = {
  pageId: string;
};

export class NetworkCapture {
  private cdpSession: NetworkCdpSession | null = null;
  private counter = 0;
  private enabled = false;
  private lifecycle: Promise<void> = Promise.resolve();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly requestDirs = new Map<string, Promise<string | null>>();
  private readonly requestStartTimes = new Map<string, number>();
  private readonly responseMetadata = new Map<string, ResponseMetadata>();
  private readonly listeners: Array<[string, (params: unknown) => void]> = [];
  private networkDir: string | null = null;

  constructor(
    private readonly session: string,
    private readonly sidecar = new NetworkCdpSidecar(),
  ) {}

  async enable(
    page: StagehandV4Page,
    browserWebSocketDebuggerUrl: string,
  ): Promise<{ alreadyEnabled?: boolean; enabled: true; path: string }> {
    return this.runLifecycle(() => this.enableNow(page, browserWebSocketDebuggerUrl));
  }

  async disable(): Promise<{
    alreadyDisabled?: boolean;
    enabled: false;
    path: string | null;
  }> {
    return this.runLifecycle(() => this.disableNow());
  }

  private async enableNow(
    page: StagehandV4Page,
    browserWebSocketDebuggerUrl: string,
  ): Promise<{ alreadyEnabled?: boolean; enabled: true; path: string }> {
    if (this.enabled && this.networkDir && this.cdpSession?.connected) {
      return { alreadyEnabled: true, enabled: true, path: this.networkDir };
    }
    if (this.enabled) await this.disableNow();

    await ensureRuntimeDir();
    this.networkDir = getNetworkDir(this.session);
    await ensurePrivateDir(this.networkDir);
    this.counter = await nextRequestCounter(this.networkDir);
    this.pendingRequests.clear();
    this.requestDirs.clear();
    this.requestStartTimes.clear();
    this.responseMetadata.clear();

    const cdpSession = await this.sidecar.attach(browserWebSocketDebuggerUrl, page.pageId);
    this.cdpSession = cdpSession;
    try {
      await cdpSession.send("Network.enable", {
        maxResourceBufferSize: 5_000_000,
        maxTotalBufferSize: 10_000_000,
      });

      this.addListener("Network.requestWillBeSent", (params) => {
        void this.handleRequestWillBeSent(params);
      });
      this.addListener("Network.responseReceived", (params) => {
        this.handleResponseReceived(params);
      });
      this.addListener("Network.loadingFinished", (params) => {
        void this.handleLoadingFinished(params);
      });
      this.addListener("Network.loadingFailed", (params) => {
        void this.handleLoadingFailed(params);
      });
    } catch (error) {
      this.cdpSession = null;
      await cdpSession.detach().catch(() => undefined);
      throw error;
    }

    this.enabled = true;
    return { enabled: true, path: this.networkDir };
  }

  private async disableNow(): Promise<{
    alreadyDisabled?: boolean;
    enabled: false;
    path: string | null;
  }> {
    if (!this.enabled) {
      return { alreadyDisabled: true, enabled: false, path: this.networkDir };
    }

    const cdpSession = this.cdpSession;
    this.enabled = false;
    for (const [event, listener] of this.listeners) {
      cdpSession?.off(event, listener);
    }
    this.listeners.length = 0;

    await cdpSession?.send("Network.disable").catch(() => undefined);
    await cdpSession?.detach().catch(() => undefined);
    this.cdpSession = null;
    return { enabled: false, path: this.networkDir };
  }

  private runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(operation, operation);
    this.lifecycle = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async close(): Promise<void> {
    await this.disable().catch(() => undefined);
    this.sidecar.close();
  }

  path(): { enabled: boolean; path: string } {
    return {
      enabled: this.enabled && (this.cdpSession?.connected ?? false),
      path: this.networkDir ?? getNetworkDir(this.session),
    };
  }

  async clear(): Promise<{ cleared: boolean; error?: string; path: string }> {
    const dir = this.networkDir ?? getNetworkDir(this.session);
    try {
      await ensurePrivateDir(dir);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      await Promise.all(
        entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => fs.rm(path.join(dir, entry.name), { recursive: true })),
      );
      this.counter = 0;
      this.pendingRequests.clear();
      this.requestDirs.clear();
      this.requestStartTimes.clear();
      this.responseMetadata.clear();
      return { cleared: true, path: dir };
    } catch (error) {
      return {
        cleared: false,
        error: error instanceof Error ? error.message : String(error),
        path: dir,
      };
    }
  }

  private addListener(event: string, listener: (params: unknown) => void): void {
    this.cdpSession?.on(event, listener);
    this.listeners.push([event, listener]);
  }

  private handleRequestWillBeSent(params: unknown): void {
    if (!this.enabled || !this.networkDir) return;
    const event = params as {
      redirectResponse?: CdpResponse;
      request?: {
        headers?: Record<string, string>;
        method?: string;
        postData?: string;
        url?: string;
      };
      requestId?: string;
      type?: string;
    };
    if (!event.requestId || !event.request?.url) return;
    if (event.redirectResponse) {
      this.finishRedirectHop(event.requestId, event.redirectResponse);
    }

    const request: PendingRequest = {
      body: event.request.postData ?? null,
      headers: event.request.headers ?? {},
      id: event.requestId,
      method: event.request.method ?? "GET",
      resourceType: event.type ?? "Other",
      timestamp: new Date().toISOString(),
      url: event.request.url,
    };

    this.pendingRequests.set(event.requestId, request);
    this.requestStartTimes.set(event.requestId, Date.now());
    const requestDir = this.writeRequest(request).catch(() => null);
    this.requestDirs.set(event.requestId, requestDir);
  }

  private finishRedirectHop(requestId: string, redirectResponse: CdpResponse): void {
    const requestDir = this.requestDirs.get(requestId);
    if (!requestDir) return;
    const started = this.requestStartTimes.get(requestId) ?? Date.now();
    const duration = Date.now() - started;
    void requestDir.then((dir) => {
      if (!dir) return;
      return this.writeResponse(dir, {
        body: null,
        duration,
        id: requestId,
        ...toResponseMetadata(redirectResponse),
      });
    });
  }

  private handleResponseReceived(params: unknown): void {
    const event = params as {
      requestId?: string;
      response?: CdpResponse;
    };
    if (!event.requestId || !event.response) return;
    this.responseMetadata.set(event.requestId, toResponseMetadata(event.response));
  }

  private async handleLoadingFinished(params: unknown): Promise<void> {
    if (!this.enabled) return;
    const event = params as { requestId?: string };
    if (!event.requestId) return;
    const requestDir = await this.requestDirs.get(event.requestId);
    if (!requestDir) {
      this.forget(event.requestId);
      return;
    }
    const metadata = this.responseMetadata.get(event.requestId);
    const started = this.requestStartTimes.get(event.requestId) ?? Date.now();
    let body: string | null;

    try {
      const result = await this.cdpSession?.send<{
        base64Encoded?: boolean;
        body?: string;
      }>("Network.getResponseBody", {
        requestId: event.requestId,
      });
      body = result?.body ?? null;
      if (result?.base64Encoded && body) {
        body = `[base64] ${body.slice(0, 100)}...`;
      }
    } catch {
      body = null;
    }

    await this.writeResponse(requestDir, {
      body,
      duration: Date.now() - started,
      headers: metadata?.headers ?? {},
      id: event.requestId,
      mimeType: metadata?.mimeType ?? "",
      status: metadata?.status ?? 0,
      statusText: metadata?.statusText ?? "",
    });
    this.forget(event.requestId);
  }

  private async handleLoadingFailed(params: unknown): Promise<void> {
    const event = params as { errorText?: string; requestId?: string };
    if (!event.requestId) return;
    const requestDir = await this.requestDirs.get(event.requestId);
    if (!requestDir) {
      this.forget(event.requestId);
      return;
    }
    const started = this.requestStartTimes.get(event.requestId) ?? Date.now();
    await this.writeResponse(requestDir, {
      body: null,
      duration: Date.now() - started,
      error: event.errorText ?? "Unknown error",
      headers: {},
      id: event.requestId,
      mimeType: "",
      status: 0,
      statusText: "Failed",
    });
    this.forget(event.requestId);
  }

  private async writeRequest(request: PendingRequest): Promise<string | null> {
    if (!this.networkDir) return null;
    const requestDir = path.join(
      this.networkDir,
      getRequestDirName(this.counter++, request.method, request.url),
    );
    await ensurePrivateDir(requestDir);
    await writePrivateFile(path.join(requestDir, "request.json"), JSON.stringify(request, null, 2));
    return requestDir;
  }

  private async writeResponse(
    requestDir: string,
    response: {
      body: string | null;
      duration: number;
      error?: string;
      headers: Record<string, string>;
      id: string;
      mimeType: string;
      status: number;
      statusText: string;
    },
  ): Promise<void> {
    await writePrivateFile(
      path.join(requestDir, "response.json"),
      JSON.stringify(response, null, 2),
    ).catch(() => undefined);
  }

  private forget(requestId: string): void {
    this.pendingRequests.delete(requestId);
    this.requestDirs.delete(requestId);
    this.requestStartTimes.delete(requestId);
    this.responseMetadata.delete(requestId);
  }
}

function toResponseMetadata(response: CdpResponse): ResponseMetadata {
  return {
    headers: response.headers ?? {},
    mimeType: response.mimeType ?? "",
    status: response.status ?? 0,
    statusText: response.statusText ?? "",
  };
}

function getRequestDirName(counter: number, method: string, url: string): string {
  try {
    const parsed = new URL(url);
    const domain = sanitizeForFilename(parsed.hostname, 30);
    const pathPart = sanitizeForFilename(
      parsed.pathname.split("/").filter(Boolean)[0] || "root",
      20,
    );
    return `${String(counter).padStart(3, "0")}-${method}-${domain}-${pathPart}`;
  } catch {
    return `${String(counter).padStart(3, "0")}-${method}-unknown`;
  }
}

async function nextRequestCounter(networkDir: string): Promise<number> {
  const entries = await fs.readdir(networkDir, { withFileTypes: true });
  let next = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^(\d+)-/u.exec(entry.name);
    if (!match) continue;
    const rawCounter = match[1];
    if (!rawCounter) continue;
    const counter = Number.parseInt(rawCounter, 10);
    if (Number.isSafeInteger(counter)) next = Math.max(next, counter + 1);
  }
  return next;
}

function sanitizeForFilename(value: string, maxLen: number): string {
  return value
    .replace(/[^a-zA-Z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, maxLen);
}
