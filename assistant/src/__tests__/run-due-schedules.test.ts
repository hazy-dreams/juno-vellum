/**
 * `runDueSchedulesOnce` claims and executes every due schedule across modes.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../background-wake/publisher.js", () => ({
  refreshBackgroundWakeIntent: () => {},
}));

mock.module("../daemon/disk-pressure-background-gate.js", () => ({
  checkDiskPressureBackgroundGate: () => ({
    action: "allow",
    status: {
      enabled: false,
      state: "disabled",
      locked: false,
      acknowledged: false,
      overrideActive: false,
      effectivelyLocked: false,
      lockId: null,
      usagePercent: null,
      thresholdPercent: 95,
      path: null,
      lastCheckedAt: null,
      blockedCapabilities: [],
      error: null,
    },
  }),
  diskPressureBackgroundSkipLogFields: () => ({}),
  shouldLogDiskPressureBackgroundSkip: () => false,
}));

const mockEmitNotificationSignal = mock((..._args: unknown[]) =>
  Promise.resolve(),
);
mock.module("../notifications/emit-signal.js", () => ({
  emitNotificationSignal: mockEmitNotificationSignal,
}));

// Scripted quiesce-lease answers, consumed one per isLifecycleQuiesced()
// call; empty means "no lease" (the real fail-open default), so existing
// tests run ungated. Lets a test arm the lease BETWEEN the claim-site check
// and the per-job re-check, which no real interleaving can do determinstically.
let quiesceAnswers: boolean[] = [];
/** Runs at the next check, for events that land while a job is being claimed. */
let onNextQuiesceCheck: (() => void) | null = null;
const realLifecycleQuiesce =
  await import("../persistence/lifecycle-quiesce.js");
mock.module("../persistence/lifecycle-quiesce.js", () => ({
  ...realLifecycleQuiesce,
  isLifecycleQuiesced: () => {
    const event = onNextQuiesceCheck;
    onNextQuiesceCheck = null;
    event?.();
    return quiesceAnswers.shift() ?? false;
  },
}));

import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { isPluginDirActivated } from "../plugins/mtime-cache.js";
import {
  claimDueSchedules,
  createSchedule,
  releaseClaim,
  upsertDeclaredSchedule,
} from "../schedule/schedule-store.js";
import {
  runDueSchedulesOnce,
  startScheduler,
  stopScheduler,
} from "../schedule/scheduler.js";
import { getWorkspacePluginsDir } from "../util/platform.js";
import { setOverridesForTesting } from "./feature-flag-test-helpers.js";

await initializeDb();

function rawDb(): import("bun:sqlite").Database {
  return (getDb() as unknown as { $client: import("bun:sqlite").Database })
    .$client;
}

beforeEach(() => {
  mockEmitNotificationSignal.mockClear();
  quiesceAnswers = [];
  onNextQuiesceCheck = null;
  const db = getDb();
  db.run("DELETE FROM cron_runs");
  db.run("DELETE FROM cron_jobs");
});

/** One due recurring script schedule + one due recurring notify schedule. */
async function createDueScriptAndNotifyJobs() {
  const script = await createSchedule({
    name: "Script job",
    cronExpression: "* * * * *",
    message: "run script",
    mode: "script",
    script: "echo ran",
  });
  const notify = await createSchedule({
    name: "Notify job",
    cronExpression: "* * * * *",
    message: "ping",
    mode: "notify",
  });
  rawDb().run("UPDATE cron_jobs SET next_run_at = ?", [Date.now() - 1000]);
  return { script, notify };
}

function runsFor(jobId: string): Array<{ status: string }> {
  return rawDb()
    .query("SELECT status FROM cron_runs WHERE job_id = ?")
    .all(jobId) as Array<{ status: string }>;
}

describe("runDueSchedulesOnce", () => {
  test("claims and executes due schedules across modes", async () => {
    const { script } = await createDueScriptAndNotifyJobs();

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(2);
    expect(result.completed).toBe(2);
    const scriptRuns = runsFor(script.id);
    expect(scriptRuns).toHaveLength(1);
    expect(scriptRuns[0].status).toBe("ok");
    // Notify mode fired through the notification pipeline.
    expect(mockEmitNotificationSignal).toHaveBeenCalledTimes(1);
  });

  test("completes a one-shot script schedule after a successful run", async () => {
    const oneShot = await createSchedule({
      name: "One-shot script",
      cronExpression: null,
      message: "run once",
      mode: "script",
      script: "true",
      nextRunAt: Date.now() - 1000,
    });

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    const row = rawDb()
      .query("SELECT status, enabled FROM cron_jobs WHERE id = ?")
      .get(oneShot.id) as { status: string; enabled: number };
    expect(row.status).toBe("fired");
    expect(row.enabled).toBe(0);
  });

  test("a lease armed between claim and start puts the job back in the queue", async () => {
    const oneShot = await createSchedule({
      name: "Deferred notify",
      cronExpression: null,
      message: "ping",
      mode: "notify",
      nextRunAt: Date.now() - 1000,
    });

    // Call 1 is the claim-site gate (claimDueSchedules): no lease yet.
    // Call 2 is the per-job re-check: the lease has landed.
    quiesceAnswers = [false, true];
    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    // Nothing executed and nothing was lost: no notification fired, and the
    // one-shot is due again.
    expect(mockEmitNotificationSignal).not.toHaveBeenCalled();
    const row = rawDb()
      .query("SELECT status, next_run_at FROM cron_jobs WHERE id = ?")
      .get(oneShot.id) as { status: string; next_run_at: number };
    expect(row.status).toBe("active");
    expect(row.next_run_at).toBe(oneShot.nextRunAt);
  });

  test("a shutdown that lands during the claim puts the job back", async () => {
    const oneShot = await createSchedule({
      name: "Notify at shutdown",
      cronExpression: null,
      message: "ping",
      mode: "notify",
      nextRunAt: Date.now() - 1000,
    });

    onNextQuiesceCheck = stopScheduler;
    try {
      const result = await runDueSchedulesOnce();

      expect(result.claimed).toBe(1);
      expect(result.skipped).toBe(1);
      expect(mockEmitNotificationSignal).not.toHaveBeenCalled();
      const row = rawDb()
        .query("SELECT status FROM cron_jobs WHERE id = ?")
        .get(oneShot.id) as { status: string };
      expect(row.status).toBe("active");
    } finally {
      startScheduler().stop();
    }
  });

  test("releaseClaim restores the last run of a bounded schedule", async () => {
    const { id } = await createSchedule({
      name: "Bounded recurring",
      cronExpression: "DTSTART:20200101T090000Z\nRRULE:FREQ=DAILY",
      syntax: "rrule",
      message: "final occurrence",
      mode: "notify",
    });
    rawDb().run(
      "UPDATE cron_jobs SET next_run_at = ?, cron_expression = cron_expression || ';COUNT=1' WHERE id = ?",
      [Date.now() - 1000, id],
    );
    const row = () =>
      rawDb()
        .query("SELECT enabled, next_run_at FROM cron_jobs WHERE id = ?")
        .get(id);
    const before = row();

    const [claimed] = await claimDueSchedules(Date.now());
    expect(row()).toEqual({ enabled: 0, next_run_at: 0 });
    await releaseClaim(claimed!);

    expect(row()).toEqual(before);
  });

  test("records an error run and schedules a retry when a script fails", async () => {
    const failing = await createSchedule({
      name: "Failing script",
      cronExpression: "* * * * *",
      message: "fail",
      mode: "script",
      script: "echo boom >&2; exit 1",
    });
    rawDb().run("UPDATE cron_jobs SET next_run_at = ?", [Date.now() - 1000]);

    const result = await runDueSchedulesOnce();

    expect(result.failed).toBe(1);
    const runs = rawDb()
      .query("SELECT status, error FROM cron_runs WHERE job_id = ?")
      .all(failing.id) as Array<{ status: string; error: string | null }>;
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toContain("boom");
    const row = rawDb()
      .query("SELECT retry_count, next_run_at FROM cron_jobs WHERE id = ?")
      .get(failing.id) as { retry_count: number; next_run_at: number };
    expect(row.retry_count).toBe(1);
    expect(row.next_run_at).toBeGreaterThan(Date.now());
  });
});

describe("fire-time source-availability gate", () => {
  const PLUGIN_NAME = "example-plugin";
  const SCHEDULE_NAME = "daily-digest";
  const SOURCE_KEY = `plugin:${PLUGIN_NAME}/${SCHEDULE_NAME}`;
  const pluginDir = join(getWorkspacePluginsDir(), PLUGIN_NAME);
  const declarationDir = join(pluginDir, "schedules", SCHEDULE_NAME);
  const manifest = join(pluginDir, "package.json");
  // The marker lives outside the plugin directory so the uninstall case still
  // proves the script never ran: a `touch` into a deleted tree would fail on
  // its own and hide a guard that let the row through.
  const marker = join(getWorkspacePluginsDir(), "ran.txt");

  // The gate probes the declaration's on-disk presence and its plugin's
  // manifest, so the healthy fixture is a full plugin: a valid package.json
  // and a schedules/<name>/ declaration directory.
  beforeEach(() => {
    rmSync(pluginDir, { recursive: true, force: true });
    rmSync(marker, { force: true });
    mkdirSync(declarationDir, { recursive: true });
    writeFileSync(
      join(declarationDir, "config.json"),
      JSON.stringify({ expression: "* * * * *" }),
    );
    writeFileSync(join(declarationDir, "index.sh"), "#!/bin/sh\ntrue\n");
    writeFileSync(
      manifest,
      JSON.stringify({ name: PLUGIN_NAME, version: "1.0.0" }),
    );
    // The feature ships off, so the healthy-plugin cases below need it on.
    setOverridesForTesting({ "plugin-schedules": true });
  });

  function skipRunsFor(jobId: string): Array<{
    status: string;
    error: string | null;
  }> {
    return rawDb()
      .query("SELECT status, error FROM cron_runs WHERE job_id = ?")
      .all(jobId) as Array<{ status: string; error: string | null }>;
  }

  /** A due plugin-sourced script row whose script leaves a marker when it runs. */
  async function seedDueSourcedScript() {
    const job = await upsertDeclaredSchedule(SOURCE_KEY, {
      name: "Daily digest",
      syntax: "cron",
      expression: "* * * * *",
      timezone: null,
      message: "",
      script: `touch ${marker}`,
      mode: "script",
      inferenceProfile: null,
      timeoutMs: null,
      enabled: true,
      definitionHash: "hash-1",
    });
    rawDb().run("UPDATE cron_jobs SET next_run_at = ? WHERE id = ?", [
      Date.now() - 1000,
      job.id,
    ]);
    return job;
  }

  test("does not execute a due sourced row whose plugin is disabled", async () => {
    const job = await seedDueSourcedScript();
    writeFileSync(join(pluginDir, ".disabled"), "");

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    // The skip is recorded so it stays visible in the schedule's run history.
    const runs = skipRunsFor(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toContain("no longer declares this schedule");
  });

  test("does not execute a due sourced row whose plugin directory is gone", async () => {
    const job = await seedDueSourcedScript();
    // A local CLI uninstall removes the directory outright, with no daemon
    // call to disarm the row first.
    rmSync(pluginDir, { recursive: true, force: true });

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(skipRunsFor(job.id)).toHaveLength(1);
  });

  test("does not execute a due sourced row whose manifest no longer parses", async () => {
    const job = await seedDueSourcedScript();
    writeFileSync(manifest, "{ broken");

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(skipRunsFor(job.id)).toHaveLength(1);
  });

  test("does not execute a due sourced row whose declaration is gone", async () => {
    const job = await seedDueSourcedScript();
    rmSync(declarationDir, { recursive: true, force: true });

    const result = await runDueSchedulesOnce();

    expect(result.skipped).toBe(1);
    expect(existsSync(marker)).toBe(false);
    expect(skipRunsFor(job.id)).toHaveLength(1);
  });

  test("executes an armed sourced row even though no plugin is activated in this process", async () => {
    const job = await seedDueSourcedScript();
    // The gate reads the disk alone. Arming is the reconciler's call.
    expect(isPluginDirActivated(pluginDir)).toBe(false);

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(existsSync(marker)).toBe(true);
    const runs = rawDb()
      .query("SELECT status FROM cron_runs WHERE job_id = ?")
      .all(job.id) as Array<{ status: string }>;
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("ok");
  });

  test("does not execute a due sourced row while the feature flag is off", async () => {
    const job = await seedDueSourcedScript();
    setOverridesForTesting({ "plugin-schedules": false });

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const runs = skipRunsFor(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toContain("no longer declares this schedule");
  });

  test("a skip spends no retry budget and keeps the row on its normal cadence", async () => {
    const job = await seedDueSourcedScript();
    // A non-zero starting budget proves the counter is left alone rather than
    // merely still reading zero.
    rawDb().run("UPDATE cron_jobs SET retry_count = 2 WHERE id = ?", [job.id]);
    writeFileSync(join(pluginDir, ".disabled"), "");

    await runDueSchedulesOnce();

    const row = rawDb()
      .query("SELECT retry_count, next_run_at FROM cron_jobs WHERE id = ?")
      .get(job.id) as { retry_count: number; next_run_at: number };
    expect(row.retry_count).toBe(2);
    // The next occurrence of `* * * * *` is at most a minute out. A retry at
    // this budget would have pushed it minutes further on backoff.
    expect(row.next_run_at).toBeGreaterThan(Date.now());
    expect(row.next_run_at).toBeLessThanOrEqual(Date.now() + 61_000);
  });

  test("executes a due sourced row whose plugin is enabled", async () => {
    const job = await seedDueSourcedScript();

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    expect(existsSync(marker)).toBe(true);
    const runs = rawDb()
      .query("SELECT status FROM cron_runs WHERE job_id = ?")
      .all(job.id) as Array<{ status: string }>;
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("ok");
  });
});

describe("jobs running side by side", () => {
  /** A script job that marks its start and runs until `gate` exists. */
  async function createGatedJob(name: string, gate: string) {
    return createSchedule({
      name,
      cronExpression: "* * * * *",
      message: name,
      mode: "script",
      script: `echo x >> "${gate}-${name}"; until [ -e "${gate}" ]; do sleep 0.02; done`,
    });
  }

  const makeAllDue = () =>
    rawDb().run("UPDATE cron_jobs SET next_run_at = ?", [Date.now() - 1000]);

  async function waitUntil(done: () => boolean) {
    for (let i = 0; i < 250 && !done(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(done()).toBe(true);
  }

  test("a job that is due again while it runs doesn't start twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "schedules-"));
    const gate = join(dir, "open");
    await createGatedJob("job", gate);
    try {
      makeAllDue();
      const first = runDueSchedulesOnce();
      await waitUntil(() => existsSync(`${gate}-job`));

      makeAllDue();
      expect((await runDueSchedulesOnce()).claimed).toBe(0);

      writeFileSync(gate, "");
      expect((await first).completed).toBe(1);
    } finally {
      writeFileSync(gate, "");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runs 8 at once and the rest once there is room", async () => {
    const dir = mkdtempSync(join(tmpdir(), "schedules-"));
    const gate = join(dir, "open");
    const names = Array.from({ length: 10 }, (_, i) => `job${i}`);
    for (const name of names) {
      await createGatedJob(name, gate);
    }
    const started = () => names.filter((n) => existsSync(`${gate}-${n}`));

    try {
      makeAllDue();
      const first = runDueSchedulesOnce();
      await waitUntil(() => started().length === 8);

      // Every job is due again, including the 8 still running.
      makeAllDue();
      expect((await runDueSchedulesOnce()).claimed).toBe(0);
      expect(started()).toHaveLength(8);

      writeFileSync(gate, "");
      expect((await first).completed).toBe(8);

      while (started().length < names.length) {
        expect((await runDueSchedulesOnce()).claimed).toBeGreaterThan(0);
      }
    } finally {
      writeFileSync(gate, "");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
