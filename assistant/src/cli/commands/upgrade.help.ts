/** Declarative help for the `assistant upgrade` command. */

import type { CliCommandHelp } from "../lib/cli-command-help.js";

export const upgradeHelp: CliCommandHelp = {
  name: "upgrade",
  description: "Upgrade this assistant to a new release, then restart it",
  arguments: [
    {
      name: "[version]",
      description: 'Release to install, e.g. 1.2.3 (default: "latest")',
    },
  ],
  helpText: `
Restarts the assistant, so run it only after the user said yes to this upgrade.

Returns once the upgrade has begun. The new version is built while the
assistant keeps running. Then the upgrade waits for the assistant to be idle,
backs up, switches, and switches back if something that worked before stops
working. Progress and the final result go to the log file it prints.

Installed local assistants only. To hear how it went, schedule a wake first;
it survives the restart.

Examples:
  $ assistant conversations defer --in 10m --hint "Read the upgrade log and report"
  $ assistant upgrade
  $ assistant upgrade 1.2.3`,
};
