import { Errors, type Hook } from "@oclif/core";

import { suggestCommand } from "../lib/command-suggestions.js";
import { captureCommandNotFound } from "../lib/telemetry.js";

function toSpaced(commandId: string): string {
  return commandId.replaceAll(":", " ");
}

function argumentsAfterCommand(commandId: string): string[] {
  // oclif gives `tab list all` and `tab:list:all` the same id. Match whole
  // input tokens, then return the tokens oclif folded in after the command.
  const argv = process.argv.slice(2);
  let remaining = commandId;
  for (const [index, token] of argv.entries()) {
    if (token === remaining) {
      const rest = argv.slice(index + 1);
      const firstFlag = rest.findIndex((arg) => arg.startsWith("-"));
      return firstFlag === -1 ? rest : rest.slice(0, firstFlag);
    }
    if (!remaining.startsWith(`${token}:`)) return [];
    remaining = remaining.slice(token.length + 1);
  }
  return [];
}

const hook: Hook.CommandNotFound = async function ({ config, id }) {
  let attempted = "";
  let suggestion: string | null = null;
  let message = `command ${id} not found`;

  try {
    const commandIds = config.commands
      .filter((command) => !command.hidden)
      .map((command) => command.id);
    const result = suggestCommand(id, commandIds);
    attempted = result.attempted;
    suggestion = result.suggestion;
    if (suggestion && !config.findCommand(suggestion) && !config.findTopic(suggestion)) {
      suggestion = null;
    }

    const displayAttempted = toSpaced(attempted || (id.split(":")[0] ?? id));
    const command = suggestion === attempted ? config.findCommand(attempted) : undefined;
    const extras =
      command && Object.keys(command.args).length === 0 ? argumentsAfterCommand(attempted) : [];
    if (extras.length > 0) {
      message = `Unexpected argument${extras.length > 1 ? "s" : ""}: ${extras.join(", ")}`;
      process.stderr.write(
        `"${config.bin} ${displayAttempted}" takes no positional arguments. Run ${config.bin} ${displayAttempted} --help for usage.\n`,
      );
    } else {
      const didYouMean = suggestion ? ` Did you mean "${config.bin} ${toSpaced(suggestion)}"?` : "";
      process.stderr.write(
        `"${config.bin} ${displayAttempted}" is not a ${config.bin} command.${didYouMean} Run ${config.bin} --help for all commands.\n`,
      );
    }
  } catch {
    // Suggestions are best-effort and must never mask the not-found error.
  }

  try {
    await captureCommandNotFound(config.version, attempted || null, suggestion);
  } catch {
    // Best-effort telemetry should never affect CLI behavior.
  }

  // Returning normally from a command_not_found hook makes oclif treat the
  // invocation as handled (exit 0), so throw to keep exit code 2.
  throw new Errors.CLIError(message);
};

export default hook;
