import { rmSync } from "node:fs";
import { join } from "node:path";

import type { WorkspaceMigration } from "./types.js";

/**
 * Remove the PID file of the retired schedule worker process. Schedules run in
 * the main process, and a worker that outlived a crash quits once this file no
 * longer names it, so it can't run them a second time.
 */
export const removeScheduleWorkerPidMigration: WorkspaceMigration = {
  id: "166-remove-schedule-worker-pid",
  description: "Remove the retired schedule worker's PID file",
  run(workspaceDir: string): void {
    rmSync(join(workspaceDir, "schedule-worker.pid"), { force: true });
  },
  down(_workspaceDir: string): void {
    // Forward-only: the worker writes its own file when it starts.
  },
};
