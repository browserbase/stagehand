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
