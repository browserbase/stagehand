import { Errors, type Hook } from "@oclif/core";

import { suggestCommand } from "../lib/command-suggestions.js";
import { captureCommandNotFound } from "../lib/telemetry.js";

function toSpaced(commandId: string): string {
  return commandId.replaceAll(":", " ");
}

function hasArgumentAfterCommand(commandId: string): boolean {
  // oclif gives `tab list all` and `tab:list:all` the same id. Match whole
  // input tokens, leaving at least one token after the command.
  let remaining = commandId;
  for (const token of process.argv.slice(2, -1)) {
    if (token === remaining) return true;
    if (!remaining.startsWith(`${token}:`)) return false;
    remaining = remaining.slice(token.length + 1);
  }
  return false;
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
    if (
      command &&
      Object.keys(command.args).length === 0 &&
      id.startsWith(`${attempted}:`) &&
      hasArgumentAfterCommand(attempted)
    ) {
      message = `Unexpected argument: ${id.slice(attempted.length + 1)}`;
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
