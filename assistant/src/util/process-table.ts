import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PS_ARGS = ["-A", "-ww", "-o", "pid=,ppid=,command="];

export interface ProcessTableRow {
  pid: number;
  ppid: number;
  /** Raw command line. Callers must redact it before logging or persistence. */
  command: string;
}

function parseProcStat(
  content: string,
): { command: string; ppid: number } | null {
  const lparen = content.indexOf("(");
  const rparen = content.lastIndexOf(")");
  if (lparen === -1 || rparen === -1 || rparen < lparen) {
    return null;
  }
  const ppid = Number(content.slice(rparen + 2).split(" ")[1]);
  if (!Number.isInteger(ppid)) {
    return null;
  }
  return { command: content.slice(lparen + 1, rparen), ppid };
}

function listProcessesFromProc(): ProcessTableRow[] {
  const rows: ProcessTableRow[] = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }

    try {
      const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (!stat) {
        continue;
      }
      const commandLine = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .split("\0")
        .filter(Boolean)
        .join(" ");
      rows.push({
        pid,
        ppid: stat.ppid,
        command: commandLine || stat.command,
      });
    } catch {
      // Processes can exit between reading the directory and their files.
    }
  }
  return rows;
}

export function parsePsProcessTable(output: string): ProcessTableRow[] {
  const rows: ProcessTableRow[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) {
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3].trim(),
    });
  }
  return rows;
}

function listProcessesFromPs(): ProcessTableRow[] {
  const result = Bun.spawnSync({
    cmd: ["ps", ...PS_ARGS],
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Process enumeration failed with exit code ${result.exitCode}`,
    );
  }
  return parsePsProcessTable(new TextDecoder().decode(result.stdout));
}

async function listProcessesFromPsAsync(): Promise<ProcessTableRow[]> {
  const { stdout } = await execFileAsync("ps", PS_ARGS, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return parsePsProcessTable(stdout);
}

export function listProcessTable(): ProcessTableRow[] {
  if (process.platform === "linux") {
    try {
      return listProcessesFromProc();
    } catch {
      // Fall through to `ps`.
    }
  }
  return listProcessesFromPs();
}

export async function listProcessTableAsync(): Promise<ProcessTableRow[]> {
  if (process.platform === "linux") {
    try {
      return listProcessesFromProc();
    } catch {
      // Fall through to `ps`.
    }
  }
  return listProcessesFromPsAsync();
}

/**
 * The process-table row for `pid`, or null when the process is gone or the
 * table cannot be read. Callers get `ppid` alongside the command line, so
 * ownership and identity can be decided from a single snapshot.
 */
function findProcessRow(pid: number): ProcessTableRow | null {
  try {
    return listProcessTable().find((row) => row.pid === pid) ?? null;
  } catch {
    return null;
  }
}

export function readRawProcessCommand(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .split("\0")
        .filter(Boolean)
        .join(" ");
    } catch {
      return null;
    }
  }

  return findProcessRow(pid)?.command ?? null;
}
