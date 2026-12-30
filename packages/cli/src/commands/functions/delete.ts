import { Args } from "@oclif/core";

import { BrowseCommand } from "../../base.js";
import { apiCommonFlags, toApiOptions } from "../../lib/cloud/flags.js";
import { mutateFunction } from "../../lib/functions/lifecycle.js";

export default class FunctionsDelete extends BrowseCommand {
  static override description = "Soft-delete a deployed Browserbase Function.";

  static override examples = [
    "browse functions delete <function-id>",
    "browse functions delete 7b6e1c42-8d93-4a15-b2f0-9c6d3e8a5041",
  ];

  static override args = {
    functionId: Args.string({
      description: "Function ID to delete.",
      required: true,
    }),
  };

  static override flags = { ...apiCommonFlags };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(FunctionsDelete);
    await mutateFunction({
      ...toApiOptions(flags),
      action: "delete",
      functionId: args.functionId,
    });
  }
}
