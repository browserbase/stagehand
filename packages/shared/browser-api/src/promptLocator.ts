import { PromptLocatorDescriptorSchema } from "@browserbasehq/stagehand-protocol/schemas";
import type {
  LocatorChain,
  LocatorOptions,
  LocatorScrollToParams,
  LocatorSelectOptionParams,
} from "@browserbasehq/stagehand-protocol/types";
import type { StagehandCommandClient } from "./commandClient.js";
import type { FileInput } from "./fileUpload.js";
import {
  LocatorActions,
  type LocatorClickOptions,
  type LocatorSendClickEventOptions,
  type LocatorTypeOptions,
} from "./locatorActions.js";

export class PromptLocator {
  readonly #actions: LocatorActions;

  constructor(
    rpcClient: StagehandCommandClient,
    pageId: string,
    prompt: string,
    prefix?: LocatorChain,
  ) {
    const descriptor = PromptLocatorDescriptorSchema.parse({
      pageId,
      prompt: { value: prompt, ...(prefix ? { prefix } : {}) },
    });
    this.#actions = new LocatorActions(rpcClient, () => descriptor);
  }

  async click(options?: LocatorClickOptions): Promise<void> {
    return await this.#actions.click(options);
  }

  async hover(options?: LocatorOptions): Promise<void> {
    return await this.#actions.hover(options);
  }

  async fill(value: string, options?: LocatorOptions): Promise<void> {
    return await this.#actions.fill(value, options);
  }

  async scrollTo(
    percent: LocatorScrollToParams["percent"],
    options?: LocatorOptions,
  ): Promise<void> {
    return await this.#actions.scrollTo(percent, options);
  }

  async sendClickEvent(options?: LocatorSendClickEventOptions): Promise<void> {
    return await this.#actions.sendClickEvent(options);
  }

  async type(text: string, options?: LocatorTypeOptions): Promise<void> {
    return await this.#actions.type(text, options);
  }

  async selectOption(
    values: LocatorSelectOptionParams["values"],
    options?: LocatorOptions,
  ): Promise<string[]> {
    return await this.#actions.selectOption(values, options);
  }

  async setInputFiles(files: FileInput, options?: LocatorOptions): Promise<void> {
    return await this.#actions.setInputFiles(files, options);
  }
}
