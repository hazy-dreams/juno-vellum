import { spawn } from "node:child_process";

import { extractCliError, type CliInvocation } from "./util";

export type RestoreResult =
  { ok: true; assistantId: string } | { ok: false; error: string };

/**
 * Restore a backup with the CLI, over `assistantId` or into a new assistant.
 * The recovery key goes through standard input, because other programs can read
 * the arguments.
 *
 * There is no time limit here: the CLI puts one on every step, and stopping it
 * partway could leave the assistant half restored.
 */
export function runRestore(
  invocation: CliInvocation,
  backupPath: string,
  assistantId?: string,
  recoveryKey?: string,
): Promise<RestoreResult> {
  return new Promise((resolve) => {
    const child = spawn(
      invocation.command,
      [
        ...invocation.baseArgs,
        "restore",
        ...(assistantId ? [assistantId, "--yes"] : ["--new"]),
        "--from",
        backupPath,
      ],
      { stdio: "pipe", windowsHide: true },
    );

    // Closed early when the CLI stops before reading it, and says why itself.
    child.stdin.on("error", () => {});
    // The CLI reads one line, and a pasted key can have line breaks in it.
    child.stdin.end(recoveryKey?.replace(/\s/g, ""));

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    child.on("close", (code) => {
      const restoredId =
        assistantId ??
        stdout.match(/Restored into new assistant (\S+)\.$/m)?.[1];
      if (code === 0 && restoredId) {
        resolve({ ok: true, assistantId: restoredId });
        return;
      }
      resolve({
        ok: false,
        error:
          extractCliError(stderr, stdout) ||
          `Restore failed: the CLI exited with code ${code ?? "unknown"} and produced no output.`,
      });
    });

    child.on("error", (err) => {
      resolve({ ok: false, error: `Failed to spawn CLI: ${err.message}` });
    });
  });
}
