import { Args } from "@oclif/core";

import { BrowseCommand } from "../../base.js";
import { apiCommonFlags, toApiOptions } from "../../lib/cloud/flags.js";
import { mutateFunction } from "../../lib/functions/lifecycle.js";

export default class FunctionsRecover extends BrowseCommand {
  static override description = "Recover a soft-deleted Browserbase Function within seven days.";

  static override examples = [
    "browse functions recover <function-id>",
    "browse functions recover 7b6e1c42-8d93-4a15-b2f0-9c6d3e8a5041",
  ];

  static override args = {
    functionId: Args.string({
      description: "Function ID to recover.",
      required: true,
    }),
  };

  static override flags = { ...apiCommonFlags };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(FunctionsRecover);
    await mutateFunction({
      ...toApiOptions(flags),
      action: "recover",
      functionId: args.functionId,
    });
  }
}
