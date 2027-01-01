import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  isProcessAlive,
  isVellumCommandLine,
  stopProcess,
  stopProcessByPidFile,
} from "../lib/process";

test("recognizes only Vellum Bun-hosted process command lines", () => {
  expect(
    isVellumCommandLine(
      "bun /Users/Example User 用户/.vellum/runtime/assistant/src/daemon/main.ts",
    ),
  ).toBeTrue();
  expect(isVellumCommandLine("bun /work/unrelated/server.ts")).toBeFalse();
});

test("rejects a stale PID file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vellum stale pid "));
  const pidFile = path.join(dir, "assistant.pid");
  writeFileSync(pidFile, "2147483647\n", "utf8");
  expect(isProcessAlive(pidFile)).toEqual({ alive: false, pid: null });
  rmSync(dir, { recursive: true, force: true });
});

test("treats an exit before SIGKILL as a successful stop", async () => {
  const calls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const originalKill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    calls.push([pid, signal]);
    if (signal === "SIGKILL") {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    }
    return true;
  }) as typeof process.kill;

  try {
    expect(
      await stopProcess(
        4812,
        "test process",
        0,
        () => "bun run /app/daemon/main.ts",
      ),
    ).toBeTrue();
    // Escalation targets the process group first (the negative PID), so a
    // daemon's workers die with it, then falls back to the single PID for
    // processes that lead no group. ESRCH on both means it exited on its
    // own, which is a successful stop.
    expect(calls).toEqual([
      [4812, 0],
      [4812, "SIGTERM"],
      [4812, 0],
      [-4812, "SIGKILL"],
      [4812, "SIGKILL"],
    ]);
  } finally {
    process.kill = originalKill;
  }
});

// Widening a signal to a process group requires proving the PID still names
// the same process after the grace wait. A PID recycled mid-wait must never
// receive a group-wide SIGKILL, only the single-PID kill this has always sent.
test("a PID recycled during the wait never gets a group kill", async () => {
  const calls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const originalKill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    calls.push([pid, signal]);
    return true;
  }) as typeof process.kill;

  let read = 0;
  const identities = [
    "bun run /app/daemon/main.ts",
    "/usr/bin/postgres -D /data",
  ];

  try {
    await stopProcess(
      4812,
      "test process",
      0,
      () => identities[Math.min(read++, identities.length - 1)] ?? null,
    );
    expect(calls).not.toContainEqual([-4812, "SIGKILL"]);
    expect(calls).toContainEqual([4812, "SIGKILL"]);
  } finally {
    process.kill = originalKill;
  }
});

test("an unreadable identity after the wait never gets a group kill", async () => {
  const calls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const originalKill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    calls.push([pid, signal]);
    return true;
  }) as typeof process.kill;

  let read = 0;
  try {
    await stopProcess(4812, "test process", 0, () =>
      read++ === 0 ? "bun run /app/daemon/main.ts" : null,
    );
    expect(calls).not.toContainEqual([-4812, "SIGKILL"]);
    expect(calls).toContainEqual([4812, "SIGKILL"]);
  } finally {
    process.kill = originalKill;
  }
});

test("preserves PID tracking when process termination fails", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vellum live pid "));
  const pidFile = path.join(dir, "assistant.pid");
  writeFileSync(pidFile, `${process.pid}\n`, "utf8");

  expect(
    await stopProcessByPidFile(
      pidFile,
      "test process",
      undefined,
      0,
      async () => false,
      () => true,
    ),
  ).toBeFalse();
  expect(isProcessAlive(pidFile)).toEqual({ alive: true, pid: process.pid });
  rmSync(dir, { recursive: true, force: true });
});
