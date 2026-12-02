import { Args, Flags } from "@oclif/core";

import { BrowseCommand } from "../../base.js";
import { recoverFunction } from "../../lib/functions/recover.js";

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

  static override flags = {
    "api-key": Flags.string({
      description: "Override the Browserbase API key.",
      helpValue: "<apiKey>",
    }),
    "base-url": Flags.string({
      aliases: ["api-url"],
      char: "u",
      description: "Override the Browserbase API base URL.",
      helpValue: "<baseUrl>",
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(FunctionsRecover);
    await recoverFunction({
      apiKey: flags["api-key"],
      baseUrl: flags["base-url"],
      functionId: args.functionId,
    });
  }
}
