import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  notInArray,
  sql,
} from "drizzle-orm";
import { v4 as uuid } from "uuid";

import { getDb } from "../persistence/db-connection.js";
import { heartbeatRuns } from "../persistence/schema/index.js";

/** A heartbeat still working after this long is stopped. */
export const HEARTBEAT_TIME_LIMIT_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HeartbeatRunStatus =
  | "pending"
  | "running"
  | "ok"
  | "error"
  | "timeout"
  | "skipped"
  | "missed"
  | "superseded";

export interface HeartbeatRunRecord {
  id: string;
  scheduledFor: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  status: HeartbeatRunStatus;
  skipReason: string | null;
  error: string | null;
  conversationId: string | null;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Store functions
// ---------------------------------------------------------------------------

/**
 * Record that a heartbeat is starting. `userMessageId` is the message it runs
 * for: the column is unique, so this returns null when that message already
 * had its heartbeat.
 */
export function startHeartbeatRun(run: {
  conversationId: string;
  userMessageId: string | null;
}): string | null {
  const now = Date.now();
  const row = getDb()
    .insert(heartbeatRuns)
    .values({
      id: uuid(),
      scheduledFor: now,
      startedAt: now,
      status: "running",
      conversationId: run.conversationId,
      userMessageId: run.userMessageId,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: heartbeatRuns.id })
    .get();
  return row?.id ?? null;
}

export function finishHeartbeatRun(
  runId: string,
  result: { status: "ok" | "error" | "timeout"; error?: string },
): void {
  const now = Date.now();
  getDb()
    .update(heartbeatRuns)
    .set({
      status: result.status,
      finishedAt: now,
      durationMs: sql`${now} - ${heartbeatRuns.startedAt}`,
      error: result.error?.slice(0, 2000) ?? null,
    })
    .where(eq(heartbeatRuns.id, runId))
    .run();
}

export function hadHeartbeatFor(userMessageId: string): boolean {
  return (
    getDb()
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.userMessageId, userMessageId))
      .get() !== undefined
  );
}

/** Whether the conversation has a heartbeat that never finished. */
export function hasRunningHeartbeat(conversationId: string): boolean {
  return (
    getDb()
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.status, "running"),
          eq(heartbeatRuns.conversationId, conversationId),
        ),
      )
      .get() !== undefined
  );
}

/**
 * Close the runs a previous process left `running`. Call at startup, before
 * this process starts any of its own. When each one stopped isn't recorded, so
 * it ends at its time limit: what it cost is read from the conversation between
 * its start and its end.
 */
export function closeInterruptedHeartbeatRuns(): void {
  const finishedAt = sql<number>`min(${heartbeatRuns.startedAt} + ${HEARTBEAT_TIME_LIMIT_MS}, ${Date.now()})`;
  getDb()
    .update(heartbeatRuns)
    .set({
      status: "error",
      finishedAt,
      error: "Process crashed or restarted during execution",
    })
    .where(eq(heartbeatRuns.status, "running"))
    .run();
}

/**
 * Stored statuses that were never runs, so run history leaves them out:
 * `pending` is a planned run and `superseded` one that was replanned.
 */
const BOOKKEEPING_STATUSES: HeartbeatRunStatus[] = ["pending", "superseded"];

/**
 * List heartbeat run history ordered by `scheduledFor` descending.
 * Bookkeeping rows ({@link BOOKKEEPING_STATUSES}) are excluded.
 * When `before` is set, only runs with `scheduledFor` strictly older than it
 * are returned (cursor for paginating into history).
 */
export function listHeartbeatRuns(
  limit = 20,
  before?: number,
): HeartbeatRunRecord[] {
  const db = getDb();
  const historyOnly = notInArray(heartbeatRuns.status, BOOKKEEPING_STATUSES);
  const rows = db
    .select()
    .from(heartbeatRuns)
    .where(
      before != null
        ? and(lt(heartbeatRuns.scheduledFor, before), historyOnly)
        : historyOnly,
    )
    .orderBy(desc(heartbeatRuns.scheduledFor))
    .limit(limit)
    .all();
  return rows.map(parseRow);
}

/** Terminal statuses of runs that actually executed. */
const EXECUTED_STATUSES: HeartbeatRunStatus[] = ["ok", "error", "timeout"];

/**
 * Epoch-ms timestamp of the most recent heartbeat run that actually executed
 * (reached `ok`, `error`, or `timeout`), or null when none exists. Uses
 * `finishedAt`, falling back to `startedAt` for rows finalized by a crash
 * sweep without one.
 */
export function getLastHeartbeatRunAt(): number | null {
  const db = getDb();
  const row = db
    .select({
      lastRunAt: sql<
        number | null
      >`max(coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.startedAt}))`,
    })
    .from(heartbeatRuns)
    .where(inArray(heartbeatRuns.status, EXECUTED_STATUSES))
    .get();
  return row?.lastRunAt ?? null;
}

/**
 * Heartbeat runs currently `running`, capped to those started within
 * `maxAgeMs`. The age bound matters: a run orphaned by a crash keeps its
 * `running` status until a later boot's stale sweep relabels it, and an
 * unbounded read would let that phantom row hold a drain open indefinitely.
 */
export function listRunningHeartbeatRuns(
  maxAgeMs: number,
): Array<{ runId: string; startedAt: number }> {
  const db = getDb();
  const cutoff = Date.now() - maxAgeMs;
  return db
    .select({ runId: heartbeatRuns.id, startedAt: heartbeatRuns.startedAt })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.status, "running"),
        isNotNull(heartbeatRuns.startedAt),
        gt(heartbeatRuns.startedAt, cutoff),
      ),
    )
    .orderBy(desc(heartbeatRuns.startedAt))
    .limit(20)
    .all() as Array<{ runId: string; startedAt: number }>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function parseRow(row: typeof heartbeatRuns.$inferSelect): HeartbeatRunRecord {
  return {
    id: row.id,
    scheduledFor: row.scheduledFor,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    durationMs: row.durationMs,
    status: row.status as HeartbeatRunStatus,
    skipReason: row.skipReason,
    error: row.error,
    conversationId: row.conversationId,
    createdAt: row.createdAt,
  };
}
