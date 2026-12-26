import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import type {
  LocatorClickParams,
  LocatorRequestDescriptor,
  PromptLocatorDescriptor,
  LocatorOptions,
  LocatorHighlightParams,
  LocatorScrollToParams,
  LocatorSelectOptionParams,
  LocatorSendClickEventParams,
  LocatorTypeParams,
} from "@browserbasehq/stagehand-protocol/types";
import type { StagehandCommandClient } from "./commandClient.js";
import { normalizeFileInput, type FileInput } from "./fileUpload.js";

export type LocatorClickOptions = NonNullable<LocatorClickParams["options"]>;
export type LocatorClickPosition = NonNullable<LocatorClickOptions["position"]>;
export type LocatorHighlightOptions = NonNullable<LocatorHighlightParams["options"]>;
export type LocatorSendClickEventOptions = NonNullable<LocatorSendClickEventParams["options"]>;
export type LocatorTypeOptions = NonNullable<LocatorTypeParams["options"]>;

export class LocatorActions {
  constructor(
    readonly rpcClient: StagehandCommandClient,
    private readonly getDescriptor: () => LocatorRequestDescriptor | PromptLocatorDescriptor,
  ) {}

  get descriptor() {
    return this.getDescriptor();
  }

  async click(options?: LocatorClickOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorClick, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async hover(options?: LocatorOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorHover, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async fill(value: string, options?: LocatorOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorFill, {
      ...this.descriptor,
      value,
      ...(options ? { options } : {}),
    });
  }

  async scrollTo(
    percent: LocatorScrollToParams["percent"],
    options?: LocatorOptions,
  ): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorScrollTo, {
      ...this.descriptor,
      percent,
      ...(options ? { options } : {}),
    });
  }

  async sendClickEvent(options?: LocatorSendClickEventOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorSendClickEvent, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async type(text: string, options?: LocatorTypeOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorType, {
      ...this.descriptor,
      text,
      ...(options ? { options } : {}),
    });
  }

  async selectOption(
    values: LocatorSelectOptionParams["values"],
    options?: LocatorOptions,
  ): Promise<string[]> {
    return await this.rpcClient.send(StagehandMethods.locatorSelectOption, {
      ...this.descriptor,
      values,
      ...(options ? { options } : {}),
    });
  }

  async setInputFiles(files: FileInput, options?: LocatorOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorSetInputFiles, {
      ...this.descriptor,
      files: await normalizeFileInput(files, this.rpcClient.platform),
      ...(options ? { options } : {}),
    });
  }
}
