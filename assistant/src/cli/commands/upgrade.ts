import type { Command } from "commander";

import { cliIpcCall, exitFromIpcResult } from "../../ipc/cli-client.js";
import { applyCommandHelp } from "../lib/cli-command-help.js";
import { registerCommand } from "../lib/register-command.js";
import { log } from "../logger.js";
import { shouldOutputJson, writeOutput } from "../output.js";
import { upgradeHelp } from "./upgrade.help.js";

export function registerUpgradeCommand(program: Command): void {
  registerCommand(program, {
    name: upgradeHelp.name,
    transport: "ipc",
    description: upgradeHelp.description,
    build: (cmd) => {
      applyCommandHelp(cmd, upgradeHelp);

      cmd.action(async (version = "latest") => {
        const r = await cliIpcCall<{ message: string }>("upgrade_assistant", {
          body: { version },
        });
        if (!r.ok) {
          return exitFromIpcResult(r);
        }
        if (shouldOutputJson(cmd)) {
          writeOutput(cmd, r.result);
        } else {
          log.info(r.result!.message);
        }
      });
    },
  });
}
