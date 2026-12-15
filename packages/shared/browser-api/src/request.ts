import type { RequestDescriptor } from "@browserbasehq/stagehand-protocol/types";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import { decodeBase64 } from "./base64.js";
import type { StagehandCommandClient } from "./commandClient.js";

export class Request {
  readonly #rpcClient: StagehandCommandClient;
  readonly #descriptor: RequestDescriptor;
  #postData: Promise<Uint8Array | null> | undefined;

  constructor(rpcClient: StagehandCommandClient, descriptor: RequestDescriptor) {
    this.#rpcClient = rpcClient;
    this.#descriptor = {
      ...descriptor,
      headers: { ...descriptor.headers },
    };
  }

  url(): string {
    return this.#descriptor.url;
  }

  method(): string {
    return this.#descriptor.method;
  }

  headers(): Record<string, string> {
    return { ...this.#descriptor.headers };
  }

  resourceType(): string {
    return this.#descriptor.resourceType;
  }

  isNavigationRequest(): boolean {
    return this.#descriptor.isNavigationRequest;
  }

  frameId(): string | null {
    return this.#descriptor.frameId;
  }

  async postDataBuffer(): Promise<Uint8Array | null> {
    if (!this.#descriptor.hasPostData) return null;
    this.#postData ??= this.loadPostData().catch((error: unknown) => {
      this.#postData = undefined;
      throw error;
    });
    return this.#postData;
  }

  async postData(): Promise<string | null> {
    const bytes = await this.postDataBuffer();
    return bytes === null ? null : new TextDecoder().decode(bytes);
  }

  async postDataJSON(): Promise<unknown> {
    const postData = await this.postData();
    if (postData === null) return null;
    if (this.mediaType() === "application/x-www-form-urlencoded") {
      const fields: Record<string, string> = {};
      new URLSearchParams(postData).forEach((value, name) => {
        fields[name] = value;
      });
      return fields;
    }
    return JSON.parse(postData) as unknown;
  }

  private async loadPostData(): Promise<Uint8Array | null> {
    const result = await this.#rpcClient.send(StagehandMethods.requestPostData, {
      requestId: this.#descriptor.requestId,
    });
    return result.postData === null ? null : decodeBase64(result.postData, "request.postData");
  }

  private mediaType(): string {
    const header = Object.entries(this.#descriptor.headers).find(
      ([name]) => name.toLowerCase() === "content-type",
    );
    return (header?.[1].split(";", 1)[0] ?? "").trim().toLowerCase();
  }
}
