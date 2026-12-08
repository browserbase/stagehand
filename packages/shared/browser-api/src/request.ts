import type { RequestDescriptor } from "@browserbasehq/stagehand-protocol/types";

export class Request {
  readonly #descriptor: RequestDescriptor;

  constructor(descriptor: RequestDescriptor) {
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

  postData(): string | null {
    return this.#descriptor.postData;
  }

  postDataJSON(): unknown {
    const postData = this.postData();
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

  private mediaType(): string {
    const header = Object.entries(this.#descriptor.headers).find(
      ([name]) => name.toLowerCase() === "content-type",
    );
    return (header?.[1].split(";", 1)[0] ?? "").trim().toLowerCase();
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
}
