import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "bun:test";

import { isPidAlive } from "@vellumai/environments/process-liveness";

import { spawnWorkerProcess, stopStartedWorkers } from "../worker-process.js";

// One test because stopping is final for the process, as it is at shutdown.
test("shutdown stops a worker that has not written its PID file, and no worker starts after it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-shutdown-"));
  const started = join(dir, "started");
  const script = join(dir, "worker.ts");
  writeFileSync(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
setInterval(() => {}, 1000);`,
  );
  const spawn = () =>
    spawnWorkerProcess({
      pidPath: join(dir, "worker.pid"),
      entry: pathToFileURL(script),
      workerLabel: "Test worker",
    });

  const starting = spawn().catch((err: Error) => err.message);
  while (!existsSync(started) || !readFileSync(started, "utf-8")) {
    await Bun.sleep(20);
  }
  const pid = Number(readFileSync(started, "utf-8"));

  await stopStartedWorkers();

  expect(isPidAlive(pid)).toBe(false);
  expect(await starting).toContain("exited during startup");
  await expect(spawn()).rejects.toThrow("shutting down");
});
