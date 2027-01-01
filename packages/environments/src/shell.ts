import { delimiter } from "node:path";

export interface ShellInvocation {
  command: string;
  args: string[];
}

export interface ShellSpawnFlags {
  detached: true;
  windowsHide: true;
}

/**
 * `oom_score_adj` for assistant-owned tool processes. Any positive value
 * outranks a 0-scored process; 1000 makes a tool the kernel's first choice
 * whenever the container runs out of memory, so the assistant itself is never
 * the victim of a runaway command.
 */
export const CHILD_OOM_SCORE_ADJ = 1000;

/**
 * Prefix for a Bash `-c` script that raises the shell's own OOM-kill priority
 * before the command runs. Every process the command forks inherits it. Bash
 * performs a builtin's redirection itself, so `/proc/self` is the shell.
 * Redirections apply left to right, so stderr goes to /dev/null before the
 * procfs open can fail and complain about it.
 */
const LINUX_OOM_SCORE_ADJ_PREFIX = `echo ${CHILD_OOM_SCORE_ADJ} 2>/dev/null >/proc/self/oom_score_adj; `;

export function buildShellInvocation(
  command: string,
  hostPlatform: NodeJS.Platform = process.platform,
): ShellInvocation {
  const script =
    hostPlatform === "linux"
      ? `${LINUX_OOM_SCORE_ADJ_PREFIX}${command}`
      : command;
  return { command: "bash", args: ["-c", "--", script] };
}

/**
 * Spawn flags for assistant-owned shell children (sandbox bash, local
 * host_bash fallback, sanitized CLI bash, skill runners, scheduled scripts).
 *
 * The new process group lets timeout/abort SIGKILL the tree via `-pid`.
 */
export function buildShellSpawnFlags(): ShellSpawnFlags {
  return { detached: true, windowsHide: true };
}

export function prependUniquePathEntries(
  value: string | undefined,
  entries: readonly string[],
): string {
  const current = value?.split(delimiter).filter(Boolean) ?? [];
  const missing = entries.filter((entry) => !current.includes(entry));
  return [...missing, ...current].join(delimiter);
}
