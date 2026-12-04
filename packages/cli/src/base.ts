import { Command } from "@oclif/core";

import { DriverError } from "./lib/driver/errors.js";
import { CommandFailure } from "./lib/errors.js";
import { setCliVersion } from "./lib/identity.js";
import { DISCORD_INVITE_URL, GITHUB_ISSUES_URL } from "./lib/support-links.js";
import { recordCommandError } from "./lib/telemetry.js";

const SUPPORT_HINT = `Get help: ${DISCORD_INVITE_URL} · Report a bug: ${GITHUB_ISSUES_URL}`;

function isOclifError(err: Error): boolean {
  const oclifData = (err as { oclif?: { exit?: unknown } }).oclif;
  return typeof oclifData?.exit === "number";
}

export abstract class BrowseCommand extends Command {
  public override async init(): Promise<void> {
    await super.init();
    const setupModule = "./lib/setup/config.js";
    const setup = await import(setupModule).catch((error: NodeJS.ErrnoException) => {
      // The local-only build omits setup and saved cloud credentials.
      if (
        error.code !== "ERR_MODULE_NOT_FOUND" ||
        !/[\\/]lib[\\/]setup[\\/]config\.js/.test(error.message)
      )
        throw error;
      return undefined;
    });
    await setup?.loadSetupEnvironment();
    setCliVersion(this.config.version);
  }

  protected override async catch(err: Error & { exitCode?: number }): Promise<unknown> {
    if (err instanceof CommandFailure) {
      recordCommandError("runtime", "COMMAND_FAILURE", err.telemetry);
      process.stderr.write(`${err.message}\n`);
      this.exit(err.exitCode);
    }

    if (err instanceof DriverError) {
      recordCommandError("runtime", "DRIVER_ERROR", {
        resultCode: err.code,
        httpStatus: err.httpStatus,
      });
      process.stderr.write(`${SUPPORT_HINT}\n`);
      process.stderr.write(`    DriverError: ${err.message}\n`);
      process.stderr.write(`    Code: ${err.code}\n`);
      this.exit(1);
    }

    if (!isOclifError(err)) {
      process.stderr.write(`${SUPPORT_HINT}\n`);
    }

    return super.catch(err);
  }
}
