import type { Protocol } from "devtools-protocol";
import type { RequestDescriptor } from "@browserbasehq/stagehand-protocol/types";
import type { CDPSessionLike } from "./cdp.js";
import type { Page } from "./page.js";
import { base64ToBytes } from "./response.js";

export type RequestMetadata = Omit<RequestDescriptor, "requestId">;

function normaliseHeaders(headers: Protocol.Network.Headers | undefined): Record<string, string> {
  // A prototype-free map keeps names like `constructor` and `__proto__` as plain headers.
  const normalised = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    const text = String(value);
    normalised[lower] = lower in normalised ? `${normalised[lower]}, ${text}` : text;
  }
  return { ...normalised };
}

function inlinePostData(request: Protocol.Network.Request): Uint8Array | null {
  const entries = request.postDataEntries ?? [];
  if (entries.length) {
    const chunks = entries.map((entry) =>
      entry.bytes ? base64ToBytes(entry.bytes) : new Uint8Array(),
    );
    const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }
  return request.postData === undefined ? null : new TextEncoder().encode(request.postData);
}

// TODO(protocol): Keep this class internal, like Response. Clients receive a
// JSON-safe RequestDescriptor and read the body through its handle.
export class Request {
  readonly page: Page;
  readonly session: CDPSessionLike;
  readonly requestId: string;
  readonly frameId?: string;
  readonly loaderId?: string;
  readonly event: Protocol.Network.RequestWillBeSentEvent;
  private postDataPromise: Promise<Uint8Array | null> | null = null;

  constructor(params: {
    page: Page;
    session: CDPSessionLike;
    event: Protocol.Network.RequestWillBeSentEvent;
  }) {
    this.page = params.page;
    this.session = params.session;
    this.event = params.event;
    this.requestId = params.event.requestId;
    this.frameId = params.event.frameId || undefined;
    this.loaderId = params.event.loaderId || undefined;
  }

  url(): string {
    const { request } = this.event;
    return request.url + (request.urlFragment ?? "");
  }

  method(): string {
    return this.event.request.method;
  }

  headers(): Record<string, string> {
    return normaliseHeaders(this.event.request.headers);
  }

  resourceType(): string {
    return this.event.type ? this.event.type.toLowerCase() : "other";
  }

  isNavigationRequest(): boolean {
    return this.event.type === "Document" && this.requestId === this.loaderId;
  }

  hasPostData(): boolean {
    const { request } = this.event;
    return Boolean(
      request.hasPostData || request.postData !== undefined || request.postDataEntries?.length,
    );
  }

  metadata(): RequestMetadata {
    return {
      url: this.url(),
      method: this.method(),
      headers: this.headers(),
      hasPostData: this.hasPostData(),
      resourceType: this.resourceType(),
      isNavigationRequest: this.isNavigationRequest(),
      frameId: this.frameId ?? null,
    };
  }

  /**
   * Returns the request body. Chrome inlines small bodies in requestWillBeSent;
   * larger ones are fetched once with Network.getRequestPostData.
   */
  postData(): Promise<Uint8Array | null> {
    this.postDataPromise ??= this.loadPostData();
    return this.postDataPromise;
  }

  private async loadPostData(): Promise<Uint8Array | null> {
    if (!this.hasPostData()) return null;
    const inline = inlinePostData(this.event.request);
    if (inline) return inline;
    const result = await this.session.send<Protocol.Network.GetRequestPostDataResponse>(
      "Network.getRequestPostData",
      { requestId: this.requestId },
    );
    return result.base64Encoded
      ? base64ToBytes(result.postData)
      : new TextEncoder().encode(result.postData);
  }
}
