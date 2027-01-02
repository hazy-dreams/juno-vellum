export {
  buildShellInvocation,
  buildShellSpawnFlags,
  prependUniquePathEntries,
} from "@vellumai/environments/shell";

export interface KillableProcess {
  pid?: number;
  kill: unknown;
}

export function terminateProcessTree(child: KillableProcess): void {
  if (child.pid == null) {
    killDirectChild(child);
    return;
  }

  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    killDirectChild(child);
  }
}

function killDirectChild(child: KillableProcess): void {
  if (typeof child.kill !== "function") {
    return;
  }
  try {
    const kill = child.kill as (signal?: NodeJS.Signals | number) => unknown;
    kill.call(child, "SIGKILL");
  } catch {
    // The process may have already exited.
  }
}
