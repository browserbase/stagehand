import {
  LocatorFilterOptionsSchema,
  LocatorRequestDescriptorSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import {
  locatorSteps,
  textQueryStep,
  roleQueryStep,
} from "@browserbasehq/stagehand-protocol/locatorSelectors";
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";
import type {
  LocatorCentroidResult,
  LocatorChain,
  LocatorStep,
  LocatorFilterOptions,
  GetByTextOptions,
  GetByRoleOptions,
  AriaRole,
  LocatorRequestDescriptor,
  LocatorOptions,
  LocatorScrollToParams,
  LocatorSelectOptionParams,
} from "@browserbasehq/stagehand-protocol/types";
import type { StagehandCommandClient } from "./commandClient.js";
import type { FileInput } from "./fileUpload.js";
import {
  LocatorActions,
  type LocatorClickOptions,
  type LocatorHighlightOptions,
  type LocatorSendClickEventOptions,
  type LocatorTypeOptions,
} from "./locatorActions.js";
import { PromptLocator } from "./promptLocator.js";

export type {
  LocatorOptions,
  GetByTextOptions,
  LocatorFilterOptions,
  GetByRoleOptions,
  AriaRole,
} from "@browserbasehq/stagehand-protocol/types";

export type {
  LocatorClickOptions,
  LocatorHighlightOptions,
  LocatorSendClickEventOptions,
  LocatorTypeOptions,
} from "./locatorActions.js";

export class Locator {
  readonly #actions: LocatorActions;
  constructor(
    readonly rpcClient: StagehandCommandClient,
    readonly descriptor: LocatorRequestDescriptor,
  ) {
    this.#actions = new LocatorActions(rpcClient, () => this.descriptor);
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

  async count(options?: LocatorOptions): Promise<number> {
    return await this.rpcClient.send(StagehandMethods.locatorCount, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async isChecked(options?: LocatorOptions): Promise<boolean> {
    return await this.rpcClient.send(StagehandMethods.locatorIsChecked, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async inputValue(options?: LocatorOptions): Promise<string> {
    return await this.rpcClient.send(StagehandMethods.locatorInputValue, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async isVisible(options?: LocatorOptions): Promise<boolean> {
    return await this.rpcClient.send(StagehandMethods.locatorIsVisible, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async innerText(options?: LocatorOptions): Promise<string> {
    return await this.rpcClient.send(StagehandMethods.locatorInnerText, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async innerHtml(options?: LocatorOptions): Promise<string> {
    return await this.rpcClient.send(StagehandMethods.locatorInnerHtml, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async textContent(options?: LocatorOptions): Promise<string> {
    return await this.rpcClient.send(StagehandMethods.locatorTextContent, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async scrollTo(
    percent: LocatorScrollToParams["percent"],
    options?: LocatorOptions,
  ): Promise<void> {
    return await this.#actions.scrollTo(percent, options);
  }

  async centroid(options?: LocatorOptions): Promise<LocatorCentroidResult> {
    return this.rpcClient.send(StagehandMethods.locatorCentroid, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
  }

  async highlight(options?: LocatorHighlightOptions): Promise<void> {
    await this.rpcClient.send(StagehandMethods.locatorHighlight, {
      ...this.descriptor,
      ...(options ? { options } : {}),
    });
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

  first(): Locator {
    return this.nth(0);
  }

  nth(index: number): Locator {
    const parsedDescriptor = LocatorRequestDescriptorSchema.safeParse(
      "chain" in this.descriptor
        ? {
            pageId: this.descriptor.pageId,
            chain: { steps: [...this.descriptor.chain.steps, { type: "nth", index }] },
          }
        : { ...this.descriptor, nth: index },
    );

    if (!parsedDescriptor.success) {
      throw parsedDescriptor.error;
    }

    return new Locator(this.rpcClient, parsedDescriptor.data);
  }

  locator(selector: string): Locator {
    return this.appendSteps(locatorSteps(selector));
  }

  getByText(text: string, options?: GetByTextOptions): Locator {
    return this.appendSteps([textQueryStep(text, options)]);
  }

  getByRole(role: AriaRole, options?: GetByRoleOptions): Locator {
    return this.appendSteps([roleQueryStep(role, options)]);
  }

  getByPrompt(prompt: string): PromptLocator {
    const descriptor = this.appendSteps([]).descriptor;
    if (!("chain" in descriptor)) throw new Error("Expected a locator chain");
    return new PromptLocator(this.rpcClient, this.descriptor.pageId, prompt, descriptor.chain);
  }

  filter(options: LocatorFilterOptions = {}): Locator {
    const { hasText, hasNotText } = LocatorFilterOptionsSchema.parse(options);
    return this.appendSteps([
      {
        type: "filter",
        ...(hasText !== undefined ? { hasText } : {}),
        ...(hasNotText !== undefined ? { hasNotText } : {}),
      },
    ]);
  }

  private appendSteps(next: readonly LocatorStep[]): Locator {
    const steps: LocatorChain["steps"] =
      "chain" in this.descriptor
        ? [...this.descriptor.chain.steps]
        : locatorSteps(this.descriptor.selector);
    if ("nth" in this.descriptor && this.descriptor.nth !== undefined) {
      steps.push({ type: "nth", index: this.descriptor.nth });
    }
    steps.push(...next);
    return new Locator(
      this.rpcClient,
      LocatorRequestDescriptorSchema.parse({ pageId: this.descriptor.pageId, chain: { steps } }),
    );
  }
}
