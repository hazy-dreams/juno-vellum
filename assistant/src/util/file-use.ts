import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type ExecFileResult = { stdout: string };
type ExecFileRunner = (
  command: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number },
) => Promise<ExecFileResult>;

const runExecFile: ExecFileRunner = async (command, args, options) => {
  const { stdout } = await execFileAsync(command, args, {
    ...options,
    windowsHide: true,
  });
  return { stdout };
};

/** Whether no process holds `path` open. */
export async function isFileUnheld(
  path: string,
  run: ExecFileRunner = runExecFile,
): Promise<boolean> {
  try {
    const { stdout } = await run("lsof", ["-t", path], {
      encoding: "utf8",
      timeout: 3000,
    });
    return stdout.length === 0;
  } catch {
    // lsof exits non-zero when no process holds the file. On hosts without
    // lsof this degrades to unconditional removal, matching prior behavior.
    return true;
  }
}
