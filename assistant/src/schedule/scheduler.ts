import { refreshBackgroundWakeIntent } from "../background-wake/publisher.js";
import { resolveSingleRouteProfileKey } from "../config/llm-resolver.js";
import { getConfig } from "../config/loader.js";
import { trackDaemonActivity } from "../daemon/activity-trail.js";
import { findConversationOrSubagent } from "../daemon/conversation-registry.js";
import {
  checkDiskPressureBackgroundGate,
  diskPressureBackgroundSkipLogFields,
  shouldLogDiskPressureBackgroundSkip,
} from "../daemon/disk-pressure-background-gate.js";
import { isMcpReloading } from "../daemon/mcp-reload-service.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import { hasWaitingChannelTurn } from "../daemon/waiting-channel-turns.js";
import { emitBackgroundFailureSignal } from "../notifications/background-failure-signal.js";
import { emitNotificationSignal } from "../notifications/emit-signal.js";
import { emitScheduleResultNotification } from "../notifications/schedule-result-producer.js";
import { getConversation } from "../persistence/conversation-crud.js";
import { isLifecycleQuiesced } from "../persistence/lifecycle-quiesce.js";
import { getMainConversationId } from "../persistence/main-conversation-store.js";
import { invalidateAssistantInferredItemsForConversation } from "../plugins/defaults/memory/task-memory-cleanup.js";
import { dispatchProviderResolvable } from "../providers/provider-resolvability.js";
import {
  hasPendingAgentWake,
  wakeAgentForOpportunity,
} from "../runtime/agent-wake.js";
import { broadcastMessage } from "../runtime/assistant-event-hub.js";
import {
  type BackgroundJobErrorKind,
  runBackgroundJob,
} from "../runtime/background-job-runner.js";
import { publishConversationListChanged } from "../runtime/sync/resource-sync-events.js";
import { runSequencesOnce } from "../sequence/engine.js";
import { getSubagentManager } from "../subagent/index.js";
import type { TurnFailure } from "../telemetry/turn-outcome.js";
import {
  cancelBackgroundTools,
  hasBackgroundToolWork,
} from "../tools/background-tool-registry.js";
import { getLogger } from "../util/logger.js";
import { describeScheduleSource } from "../util/schedule-source-key.js";
import { runWatchersOnce } from "../watcher/engine.js";
import { normalizeCapabilityManifest } from "../workflows/capabilities.js";
import { getWorkflowRunManager } from "../workflows/run-manager.js";
import { declarationExistsOnDisk } from "./plugin-schedule-declarations.js";
import { isPluginSchedulesEnabled } from "./plugin-schedules-gate.js";
import { runProactiveSchedule } from "./proactive-schedule-run.js";
import { hasSetConstructs } from "./recurrence-engine.js";
import { applyRetryDecision, decideRetry } from "./retry-policy.js";
import { runScript, type ScriptResult } from "./run-script.js";
import {
  claimDueSchedules,
  type ClaimedSchedule,
  completeOneShot,
  completeScheduleRun,
  createScheduleRun,
  deleteScheduleRun,
  failOneShotPermanently,
  getLastScheduleConversationId,
  recordAdministrativeSkipRun,
  releaseClaim,
  resetRetryCount,
  resolveScheduleConversationGroupId,
  type RoutingIntent,
  type ScheduleJob,
  scheduleRetry,
  setScheduleRunConversationId,
} from "./schedule-store.js";
import { buildWakeScheduleOptions } from "./wake-schedule-options.js";

const log = getLogger("scheduler");

/** How often {@link awaitDelegatedWork} re-checks the run's conversation. */
const DELEGATED_WORK_POLL_MS = 100;

/**
 * Consecutive quiet polls required before delegated work counts as settled.
 *
 * Two, not one: a child clears its in-flight marker as it delivers its
 * terminal notification, and the parent registers the continuation that
 * notification starts a hop later. One quiet read can land inside that gap and
 * call a run finished while its real answer is still on the way.
 */
const DELEGATED_WORK_QUIET_POLLS = 2;

function hasPendingScheduledWork(
  conversationId: string,
  runId: string,
): boolean {
  const conversation = findConversationOrSubagent(conversationId);
  const manager = getSubagentManager();
  return (
    (conversation?.pendingQueuedDispatches?.get(runId)?.size ?? 0) > 0 ||
    (conversation?.isProcessing() === true &&
      conversation.currentTurnCronRunId === runId) ||
    conversation
      ?.snapshotQueuedMessages()
      .some((message) => message.cronRunId === runId) === true ||
    hasBackgroundToolWork(conversationId, { cronRunId: runId }) ||
    hasPendingAgentWake(conversationId, runId) ||
    manager.hasActiveChildren(conversationId, runId) ||
    manager
      .getChildrenOf(conversationId)
      .some((child) => hasPendingScheduledWork(child.conversationId, runId))
  );
}

/**
 * Wait for work a scheduled turn delegated before the run is called done.
 *
 * A turn that consults a subagent resolves as soon as its own reply is
 * written: the child runs on, and its terminal notification then starts the
 * continuation that writes the reply the guidance actually informed. The
 * schedule's result producer fires once per run and reads the conversation's
 * latest assistant row, so completing at the first resolve ships the
 * pre-consult reply and drops the informed one for good.
 *
 * Background commands and their queued wakes are included, even while a wake
 * is resolving its conversation before acquiring the processing lock.
 *
 * Bounded by what is left of the schedule turn timeout, so the whole run (its
 * turn plus the work it delegated) stays inside the one ceiling that stops a
 * wedged schedule from blocking the next tick. Unsettled work at the ceiling
 * fails the attempt, so partial output cannot consume its completion alert.
 */
async function awaitDelegatedWork(
  conversationId: string,
  runStartedAt: number,
  runId: string,
  rlog: typeof log,
): Promise<boolean> {
  if (!conversationId || conversationId.startsWith("bootstrap-error:")) {
    return true;
  }
  if (
    !getSubagentManager()
      .getChildrenOf(conversationId)
      .some((child) => child.config.cronRunId === runId) &&
    !hasPendingScheduledWork(conversationId, runId)
  ) {
    return true;
  }

  const deadline =
    runStartedAt + getConfig().timeouts.scheduleTurnTimeoutSec * 1000;
  let quiet = 0;
  while (Date.now() < deadline) {
    if (hasPendingScheduledWork(conversationId, runId)) {
      quiet = 0;
    } else {
      quiet += 1;
      if (quiet >= DELEGATED_WORK_QUIET_POLLS) {
        return true;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, DELEGATED_WORK_POLL_MS));
  }
  rlog.warn(
    { conversationId },
    "Delegated work did not settle before the schedule turn ceiling",
  );
  return false;
}

function cancelTimedOutScheduleWork(
  conversationId: string,
  runId: string,
): void {
  const manager = getSubagentManager();
  for (const child of manager.getChildrenOf(conversationId)) {
    cancelTimedOutScheduleWork(child.conversationId, runId);
    if (child.config.cronRunId !== runId) {
      continue;
    }
    manager.abort(child.config.id, undefined, conversationId, {
      cronRunId: runId,
    });
  }
  findConversationOrSubagent(conversationId)?.abortScheduledRun(runId);
  cancelBackgroundTools(
    (tool) =>
      tool.conversationId === conversationId && tool.cronRunId === runId,
    "schedule_timeout",
  );
}

/** Emit the attention signal for a `notify`-mode schedule firing. */
async function emitScheduleNotifySignal(payload: {
  id: string;
  label: string;
  message: string;
  routingIntent: RoutingIntent;
  routingHints: Record<string, unknown>;
  groupId: string;
  deepLinkConversationId?: string;
}): Promise<void> {
  await emitNotificationSignal({
    sourceEventName: "schedule.notify",
    sourceChannel: "scheduler",
    sourceContextId: payload.id,
    attentionHints: {
      requiresAction: true,
      urgency: "high",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    contextPayload: {
      scheduleId: payload.id,
      label: payload.label,
      message: payload.message,
      ...(payload.deepLinkConversationId
        ? { deepLinkConversationId: payload.deepLinkConversationId }
        : {}),
    },
    routingIntent: payload.routingIntent,
    routingHints: payload.routingHints,
    conversationMetadata: {
      groupId: payload.groupId,
      scheduleJobId: payload.id,
      source: "schedule",
    },
    dedupeKey: `schedule:notify:${payload.id}:${Date.now()}`,
    throwOnError: true,
  });
}

/** Emit the attention signal for a watcher notification. */
function emitWatcherNotifySignal(notification: {
  title: string;
  body: string;
}): void {
  void emitNotificationSignal({
    sourceEventName: "watcher.notification",
    sourceChannel: "watcher",
    sourceContextId: `watcher-${Date.now()}`,
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    contextPayload: {
      title: notification.title,
      body: notification.body,
    },
    dedupeKey: `watcher:notification:${crypto.randomUUID()}`,
  });
}

/** Broadcast + refresh the conversation list when a schedule creates one. */
function broadcastScheduleConversationCreated(info: {
  conversationId: string;
  scheduleJobId: string;
  title: string;
}): void {
  broadcastMessage({
    type: "schedule_conversation_created",
    conversationId: info.conversationId,
    scheduleJobId: info.scheduleJobId,
    title: info.title,
  });
  publishConversationListChanged("created");
}

export interface SchedulerHandle {
  runOnce(): Promise<number>;
  runDueWorkOnce(
    options?: SchedulerRunDueWorkOptions,
  ): Promise<SchedulerDueWorkResult>;
  stop(): void;
}

export interface SchedulerRunDueWorkOptions {
  deadlineAt?: number;
  minStartBudgetMs?: number;
}

export interface SchedulerDueWorkResult {
  claimed: number;
  completed: number;
  failed: number;
  skipped: number;
}

const TICK_INTERVAL_MS = 15_000;

/**
 * Apply retry policy on schedule-execution failure. Retries are scheduled by
 * `applyRetryDecision`; once retries are exhausted, the `emitAlert` callback
 * fires an `activity.failed` notification so the user sees that a job
 * permanently failed rather than just silently disappearing.
 */
async function handleExecutionFailure(params: {
  job: ScheduleJob;
  errorMsg: string;
  isOneShot: boolean;
  /**
   * Classified failure cause from the runner, when the failing path had one.
   * Keys the exhaustion alert's dedupe so same-cause failures across jobs
   * collapse; absent means a generic exception, which keys per schedule.
   */
  errorKind?: BackgroundJobErrorKind;
  /**
   * The failing turn's carried classification, when the failure was a
   * non-throwing turn failure. The exhaustion alert renders its authored
   * message and scopes by the route that actually served the runs.
   */
  turnFailure?: TurnFailure;
}): Promise<void> {
  const decision = decideRetry(params.job);
  await applyRetryDecision({
    job: params.job,
    isOneShot: params.isOneShot,
    decision,
    scheduleRetry,
    failOneShotPermanently,
    resetRetryCount,
    emitAlert: () => {
      const fallbackProviderScope = resolveScheduleProviderScope(params.job);
      const carried = params.turnFailure;
      emitBackgroundFailureSignal({
        jobName: `schedule:${params.job.id}`,
        displayName: `schedule:${params.job.name}`,
        sourceChannel: "scheduler",
        sourceContextId: params.job.id,
        errorKind: params.errorKind ?? "exception",
        errorMessage: params.errorMsg,
        ...(carried?.failureCode !== undefined
          ? { failureCode: carried.failureCode }
          : {}),
        ...(carried?.userMessage !== undefined
          ? { failureSummary: carried.userMessage }
          : {}),
        ...(carried?.errorCategory !== undefined
          ? { errorCategory: carried.errorCategory }
          : {}),
        ...(carried?.connectionName !== undefined
          ? { connectionName: carried.connectionName }
          : {}),
        ...(carried?.profileName !== undefined
          ? { profileName: carried.profileName }
          : {}),
        ...(fallbackProviderScope !== undefined
          ? { fallbackProviderScope }
          : {}),
      });
    },
    log,
  });
}

/**
 * The provider scope a schedule's failing runs resolved through: its pinned
 * profile when that names a single provider route, else the route the
 * mainAgent winner actually served (a deleted pin falls through to it). A
 * mix pin, no named winner, or an unreadable config yield no scope, so the
 * exhaustion alert keys per schedule rather than claiming one scope for
 * arms that can span providers.
 */
function resolveScheduleProviderScope(job: ScheduleJob): string | undefined {
  try {
    return resolveSingleRouteProfileKey("mainAgent", getConfig().llm, {
      ...(job.inferenceProfile
        ? { overrideProfile: job.inferenceProfile }
        : {}),
      // Dispatch's own resolvability predicate, so a stale pin dispatch
      // rejected (force-deleted connection) is not accepted as the scope.
      isResolvableProvider: dispatchProviderResolvable,
    });
  } catch {
    return undefined;
  }
}

/** The running scheduler, retained so shutdown can stop it. */
let instance: SchedulerHandle | null = null;

/** Scheduled jobs that may run at once, so a pile-up can't crowd out replies. */
const MAX_RUNNING_SCHEDULES = 8;

/** Jobs running now: schedule id to the existing conversation it uses. */
const runningSchedules = new Map<string, string | null>();

/** Claims run one after another, so two ticks can't overfill the limit. */
let lastClaim: Promise<unknown> = Promise.resolve();

/**
 * Set at shutdown. Jobs cut off by it leave their run rows open, and
 * `recoverStaleSchedules` retries them on the next start.
 */
let stopping = false;

export function startScheduler(): SchedulerHandle {
  stopping = false;
  let tickRunning = false;

  const tick = async () => {
    // Not awaited, so a slow watcher can't hold up a schedule or the reverse.
    startDueSchedules().catch((err) => {
      log.error({ err }, "Starting due schedules failed");
    });
    if (tickRunning) {
      return;
    }
    tickRunning = true;
    try {
      await runScheduleOnce();
    } catch (err) {
      log.error({ err }, "Schedule tick failed");
    } finally {
      tickRunning = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, TICK_INTERVAL_MS);
  timer.unref();
  void tick();

  instance = {
    async runOnce(): Promise<number> {
      return runScheduleOnce();
    },
    async runDueWorkOnce(
      options?: SchedulerRunDueWorkOptions,
    ): Promise<SchedulerDueWorkResult> {
      return runScheduleDueWorkOnce(options);
    },
    stop(): void {
      clearInterval(timer);
    },
  };

  // Publish the initial background wake intent now that the scheduler is live
  // and its schedules are visible to `computeNextBackgroundWakeIntent`.
  refreshBackgroundWakeIntent("daemon-startup");

  return instance;
}

/** Stop starting work. Call before turns are aborted; see {@link stopping}. */
export function stopScheduler(): void {
  stopping = true;
  instance?.stop();
  instance = null;
}

/** The running scheduler, or null if one was never started. */
export function getScheduler(): SchedulerHandle | null {
  return instance;
}

export async function runScheduleOnce(): Promise<number> {
  const result = await runScheduleDueWorkOnce();
  return result.completed + result.failed + result.skipped;
}

/**
 * Run due watchers and sequences. Schedules start separately, see
 * {@link startDueSchedules}.
 */
export async function runScheduleDueWorkOnce(
  options: SchedulerRunDueWorkOptions = {},
): Promise<SchedulerDueWorkResult> {
  return trackDaemonActivity({ kind: "schedule_tick" }, () =>
    runScheduleDueWork(options),
  );
}

async function runScheduleDueWork(
  options: SchedulerRunDueWorkOptions,
): Promise<SchedulerDueWorkResult> {
  const minStartBudgetMs = options.minStartBudgetMs ?? 0;
  const result: SchedulerDueWorkResult = {
    claimed: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
  };

  if (
    options.deadlineAt != null &&
    options.deadlineAt - Date.now() < minStartBudgetMs
  ) {
    return result;
  }

  const diskPressureGate = checkDiskPressureBackgroundGate("background-work");
  if (diskPressureGate.action === "skip") {
    if (shouldLogDiskPressureBackgroundSkip("scheduler")) {
      log.warn(
        {
          source: "schedule",
          ...diskPressureBackgroundSkipLogFields(diskPressureGate),
        },
        "Schedule tick skipped during disk pressure cleanup mode",
      );
    }
    return result;
  }

  // The drain quiesce gates live inside claimDueWatchers and
  // claimDueEnrollments, immediately before their claim writes.

  // ── Watchers (event-driven polling) ────────────────────────────────
  try {
    const watcherProcessed = await runWatchersOnce(emitWatcherNotifySignal);
    result.completed += watcherProcessed;
  } catch (err) {
    log.error({ err }, "Watcher tick failed");
  }

  // ── Sequences (multi-step outreach) ──────────────────────────────
  try {
    const sequenceProcessed = await runSequencesOnce();
    result.completed += sequenceProcessed;
  } catch (err) {
    log.error({ err }, "Sequence engine tick failed");
  }

  const processed = result.completed + result.failed + result.skipped;
  if (processed > 0) {
    log.info({ processed }, "Schedule tick complete");
  }
  return result;
}

type ScheduleOutcome = "completed" | "failed" | "skipped";

/** Start every due schedule there is room for, and wait for those to finish. */
export async function runDueSchedulesOnce(
  now: number = Date.now(),
): Promise<SchedulerDueWorkResult> {
  const started = await startDueSchedules(now);
  const result: SchedulerDueWorkResult = {
    claimed: started.length,
    completed: 0,
    failed: 0,
    skipped: 0,
  };
  for (const outcome of await Promise.all(started)) {
    result[outcome] += 1;
  }
  return result;
}

/** Start due schedules side by side and return the runs without waiting. */
function startDueSchedules(
  now: number = Date.now(),
): Promise<Promise<ScheduleOutcome>[]> {
  const claim = lastClaim.then(() => claimAndStart(now));
  lastClaim = claim.catch(() => {});
  return claim;
}

async function claimAndStart(now: number): Promise<Promise<ScheduleOutcome>[]> {
  if (stopping || runningSchedules.size >= MAX_RUNNING_SCHEDULES) {
    return [];
  }

  const diskPressureGate = checkDiskPressureBackgroundGate("background-work");
  if (diskPressureGate.action === "skip") {
    if (shouldLogDiskPressureBackgroundSkip("scheduler-schedules")) {
      log.warn(
        {
          source: "schedule",
          ...diskPressureBackgroundSkipLogFields(diskPressureGate),
        },
        "Due-schedule run skipped during disk pressure cleanup mode",
      );
    }
    return [];
  }

  const runs: Promise<ScheduleOutcome>[] = [];
  await claimDueSchedules(now, {
    canClaim: (job) =>
      runningSchedules.size < MAX_RUNNING_SCHEDULES &&
      !runningSchedules.has(job.id) &&
      isReady(job),
    onClaimed: (job) => runs.push(startClaimedSchedule(job)),
  });
  return runs;
}

function startClaimedSchedule(job: ClaimedSchedule): Promise<ScheduleOutcome> {
  runningSchedules.set(job.id, existingConversationFor(job));
  return trackDaemonActivity({ kind: "schedule_run" }, () =>
    runClaimedSchedule(job),
  )
    .catch((err): ScheduleOutcome => {
      log.error({ err, jobId: job.id }, "Scheduled job failed unexpectedly");
      return "failed";
    })
    .finally(() => runningSchedules.delete(job.id));
}

/** The conversation a job continues, or null when it starts its own or none. */
function existingConversationFor(job: ScheduleJob): string | null {
  if (job.mode === "wake") {
    return job.wakeConversationId;
  }
  if (job.mode !== "execute" || !job.reuseConversation || !job.expression) {
    return null;
  }
  const lastId = getLastScheduleConversationId(job.id);
  return lastId && getConversation(lastId) ? lastId : null;
}

/**
 * Whether a job could start this moment. One that can't is not claimed, so
 * nothing ever waits in a half-started state.
 */
async function isReady(job: ScheduleJob): Promise<boolean> {
  const usesTools = job.mode !== "notify" && job.mode !== "script";
  if (usesTools && isMcpReloading()) {
    return false;
  }
  const conversationId =
    job.mode === "proactive"
      ? getMainConversationId()
      : existingConversationFor(job);
  if (!conversationId) {
    return true;
  }
  const usedByOtherJob = [...runningSchedules].some(
    ([id, usedId]) => id !== job.id && usedId === conversationId,
  );
  return !(
    usedByOtherJob ||
    findConversationOrSubagent(conversationId)?.hasUnansweredMessages() ||
    hasWaitingChannelTurn(conversationId) ||
    hasPendingAgentWake(conversationId)
  );
}

/** Give back a job that has to start later. It stays due and costs no retry. */
async function giveBack(
  job: ClaimedSchedule,
  runId?: string,
): Promise<ScheduleOutcome> {
  log.info({ jobId: job.id, name: job.name }, "Schedule can't start yet");
  if (runId) {
    await deleteScheduleRun(runId);
  }
  await releaseClaim(job);
  return "skipped";
}

async function runClaimedSchedule(
  job: ClaimedSchedule,
): Promise<ScheduleOutcome> {
  // Claiming takes time, so look again: a shutdown or a quiesce lease may have
  // landed meanwhile.
  if (stopping || isLifecycleQuiesced()) {
    return giveBack(job);
  }

  // Fire-time gate for plugin-sourced rows, covering every way the source
  // can go away under an armed row. `declarationExistsOnDisk` is the probe
  // the enable path uses, and it answers for all of them: a `.disabled`
  // sentinel, a plugin directory a local uninstall removed, a manifest that
  // no longer parses, and a declaration that is simply gone. Turning the
  // feature flag off retires the whole surface.
  // The probe is deliberately disk-only: the reconciler decides what arms, and
  // the run-now route refuses by hand.
  // The reconciler is what disarms the rows any of these own, and it runs
  // on its own schedule, so re-reading here is what makes the change take
  // effect immediately: a row still armed (or already claimed) at that
  // moment cannot run the plugin's code. The probe costs a stat and a
  // manifest read, paid only when a sourced row fires.
  const sourceKey = job.sourceKey;
  if (
    sourceKey !== null &&
    (!isPluginSchedulesEnabled() || !(await declarationExistsOnDisk(sourceKey)))
  ) {
    const sourcePlugin = describeScheduleSource(sourceKey) ?? sourceKey;
    log.info(
      { jobId: job.id, name: job.name, plugin: sourcePlugin },
      "Schedule not run: its plugin schedule source is unavailable",
    );
    // cron_runs has no skip status, so the skip is recorded as an error run
    // to stay visible in the schedule's history. It is an administrative
    // skip, not an attempt: the retry budget is left alone and no retry is
    // scheduled, so the row stays on its normal cadence.
    await recordAdministrativeSkipRun(
      job.id,
      `Schedule not run: plugin "${sourcePlugin}" is disabled, uninstalled, or no longer declares this schedule.`,
    );
    return "skipped";
  }

  const isOneShot = job.expression == null;

  // ── Notify mode (one-shot or recurring) ─────────────────────────
  if (job.mode === "notify") {
    const runId = await createScheduleRun(job.id, `notify:${job.id}`);
    let failed = false;
    try {
      log.info(
        { jobId: job.id, name: job.name, isOneShot },
        "Firing schedule notification",
      );
      await emitScheduleNotifySignal({
        id: job.id,
        label: job.name,
        message: job.message,
        routingIntent: job.routingIntent,
        routingHints: job.routingHints,
        groupId: resolveScheduleConversationGroupId(job),
        ...(job.createdFromConversationId
          ? { deepLinkConversationId: job.createdFromConversationId }
          : {}),
      });
      await completeScheduleRun(runId, { status: "ok" });
      if (isOneShot) {
        await completeOneShot(job.id);
      }
    } catch (err) {
      log.warn(
        { err, jobId: job.id, name: job.name, isOneShot },
        "Schedule notification failed",
      );
      const errorMsg = err instanceof Error ? err.message : String(err);
      await completeScheduleRun(runId, { status: "error", error: errorMsg });
      await handleExecutionFailure({ job, errorMsg, isOneShot });
      failed = true;
    }
    return failed ? "failed" : "completed";
  }

  // ── Script mode (shell command, no LLM) ────────────────────────
  if (job.mode === "script") {
    if (!job.script) {
      log.warn(
        { jobId: job.id, name: job.name },
        "Script schedule has no script command — skipping",
      );
      return "skipped";
    }
    const runId = await createScheduleRun(job.id, `script:${job.id}`);
    let failed = false;
    try {
      log.info(
        { jobId: job.id, name: job.name, isOneShot },
        "Executing script schedule",
      );
      const result: ScriptResult = await runScript(job.script, {
        timeoutMs: job.timeoutMs ?? undefined,
        scheduleRunId: runId,
        scheduleId: job.id,
      });
      await completeScheduleRun(runId, {
        status: result.exitCode === 0 ? "ok" : "error",
        output: result.stdout || undefined,
        error: result.stderr || undefined,
      });
      if (result.exitCode === 0) {
        if (isOneShot) {
          await completeOneShot(job.id);
        }
      } else {
        const errorMsg = result.stderr || "Script exited with non-zero status";
        await handleExecutionFailure({ job, errorMsg, isOneShot });
        failed = true;
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.warn(
        { err, jobId: job.id, name: job.name, isOneShot },
        "Script schedule execution failed",
      );
      await completeScheduleRun(runId, { status: "error", error: errorMsg });
      await handleExecutionFailure({ job, errorMsg, isOneShot });
      failed = true;
    }
    return failed ? "failed" : "completed";
  }

  // ── Wake mode (resume an existing conversation) ─────────────────
  if (job.mode === "wake") {
    const { wakeConversationId } = job;
    if (!wakeConversationId) {
      log.warn(
        { jobId: job.id, name: job.name },
        "Wake schedule missing wakeConversationId — completing as no-op",
      );
      if (isOneShot) {
        await completeOneShot(job.id);
      }
      return "skipped";
    }

    log.info(
      { jobId: job.id, name: job.name, wakeConversationId, isOneShot },
      "Executing wake schedule",
    );
    const runId = await createScheduleRun(job.id, `wake:${job.id}`);
    try {
      const result = await wakeAgentForOpportunity({
        ...buildWakeScheduleOptions(job, wakeConversationId),
        skipIfBusy: true,
      });

      if (result.reason === "timeout") {
        return await giveBack(job, runId);
      }
      if (stopping) {
        return "skipped";
      }

      if (!result.invoked) {
        log.warn(
          {
            jobId: job.id,
            name: job.name,
            wakeConversationId,
            reason: result.reason,
          },
          "Wake not invoked",
        );
        await deleteScheduleRun(runId);
        if (isOneShot) {
          await completeOneShot(job.id);
        }
        return "skipped";
      }

      await completeScheduleRun(runId, { status: "ok" });
      if (isOneShot) {
        await completeOneShot(job.id);
      }
      return "completed";
    } catch (err) {
      log.warn(
        { err, jobId: job.id, name: job.name, wakeConversationId, isOneShot },
        "Wake schedule execution failed",
      );
      const errorMsg = err instanceof Error ? err.message : String(err);
      await completeScheduleRun(runId, { status: "error", error: errorMsg });
      await handleExecutionFailure({ job, errorMsg, isOneShot });
      return "failed";
    }
  }

  // ── Proactive mode (the assistant itself, in the main conversation) ──
  if (job.mode === "proactive") {
    log.info({ jobId: job.id, name: job.name }, "Executing proactive schedule");
    const runId = await createScheduleRun(job.id, `proactive:${job.id}`);
    const outcome = await runProactiveSchedule(job, runId);
    // A run left open is repeated after the restart, so close a finished one.
    if (stopping && outcome.status !== "done") {
      return "skipped";
    }
    if (outcome.status === "busy") {
      return await giveBack(job, runId);
    }
    if (outcome.status === "failed") {
      const { error } = outcome;
      log.warn(
        { jobId: job.id, name: job.name, error },
        "Proactive schedule failed",
      );
      await completeScheduleRun(runId, { status: "error", error });
      await handleExecutionFailure({ job, errorMsg: error, isOneShot });
      return "failed";
    }
    await completeScheduleRun(runId, { status: "ok" });
    if (isOneShot) {
      await completeOneShot(job.id);
    }
    return "completed";
  }

  // ── Workflow mode (trigger a saved workflow by name) ────────────
  if (job.mode === "workflow") {
    if (!job.workflowName) {
      log.warn(
        { jobId: job.id, name: job.name },
        "Workflow schedule has no workflowName — skipping",
      );
      return "skipped";
    }
    const runId = await createScheduleRun(job.id, `workflow:${job.id}`);
    let failed = false;
    try {
      log.info(
        {
          jobId: job.id,
          name: job.name,
          workflowName: job.workflowName,
          isOneShot,
        },
        "Triggering workflow schedule",
      );
      const { runId: workflowRunId } = getWorkflowRunManager().start({
        name: job.workflowName,
        args: job.workflowArgs ?? {},
        // Where the completion summary is delivered (an agent wake). Prefer an
        // explicit wake target, then fall back to the conversation that
        // created the schedule — workflow schedules made via `schedule_create`
        // store that as `createdFromConversationId` and leave
        // `wakeConversationId` unset, so without this fallback their result
        // would surface only to live SSE listeners / the DB, never delivered.
        conversationId:
          job.wakeConversationId ?? job.createdFromConversationId ?? undefined,
        // The schedule's persisted capability manifest scopes the run; a
        // legacy schedule with null `capabilities` normalizes to the read-only
        // baseline.
        manifest: normalizeCapabilityManifest(job.capabilities),
        trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT,
      });
      // `start` launches the run fire-and-forget and returns synchronously;
      // a successful trigger is recorded as ok. Workflow completion/failure
      // is surfaced out-of-band via workflow events and the completion wake.
      await completeScheduleRun(runId, {
        status: "ok",
        output: `workflow run ${workflowRunId} started`,
      });
      if (isOneShot) {
        await completeOneShot(job.id);
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.warn(
        { err, jobId: job.id, name: job.name, isOneShot },
        "Workflow schedule trigger failed",
      );
      await completeScheduleRun(runId, { status: "error", error: errorMsg });
      await handleExecutionFailure({ job, errorMsg, isOneShot });
      failed = true;
    }
    return failed ? "failed" : "completed";
  }

  // ── Execute mode ────────────────────────────────────────────────

  // Legacy task-template schedules stored a `run_task:<id>` message that an
  // older scheduler special-cased to run a saved task template. That
  // capability has been removed. Record a failed run so the dead schedule is
  // visible, and never forward the raw `run_task:<id>` string to the agent.
  if (/^run_task:\S+$/.test(job.message)) {
    const runId = await createScheduleRun(job.id, null);
    await completeScheduleRun(runId, {
      status: "error",
      error: "Scheduled task templates are no longer supported.",
    });
    log.warn(
      { jobId: job.id, name: job.name },
      "Skipped unsupported task-template schedule (run_task)",
    );
    return "failed";
  }

  // Continue the conversation from the last successful run when the flag is
  // set and that conversation still exists; otherwise the runner bootstraps
  // a new one.
  const isRruleSetMsg =
    job.syntax === "rrule" &&
    job.expression != null &&
    hasSetConstructs(job.expression);

  const reusedConversationId = existingConversationFor(job);

  log.info(
    {
      jobId: job.id,
      name: job.name,
      syntax: job.syntax,
      expression: job.expression,
      isRruleSet: isRruleSetMsg,
      isOneShot,
      ...(reusedConversationId ? { conversationId: reusedConversationId } : {}),
    },
    isOneShot ? "Executing one-shot schedule" : "Executing schedule",
  );

  const conversationReused = reusedConversationId != null;
  let runConversationId = reusedConversationId;
  // Captured before the run so the post-run "did this run notify?" probe has
  // a lower bound. A reused conversation carries every prior run's
  // notifications, and without this bound the first run to notify would
  // silence the fallback for every run after it.
  const runStartedAt = Date.now();
  const runId = await createScheduleRun(job.id, reusedConversationId);

  if (reusedConversationId) {
    broadcastScheduleConversationCreated({
      conversationId: reusedConversationId,
      scheduleJobId: job.id,
      title: job.name,
    });
  }

  // The runner fires `onConversationCreated` synchronously after bootstrap
  // (before `processMessage` starts) so the macOS sidebar gets the new
  // conversation immediately rather than after the up-to-30-min job ends.
  const run = await runBackgroundJob({
    jobName: `schedule:${job.id}`,
    ...(reusedConversationId ? { conversationId: reusedConversationId } : {}),
    source: "schedule",
    prompt: job.message,
    systemHint: `Schedule: ${job.name}`,
    trustContext: { sourceChannel: "vellum", trustClass: "guardian" },
    callSite: "mainAgent",
    cronRunId: runId,
    ...(job.inferenceProfile ? { overrideProfile: job.inferenceProfile } : {}),
    // Hard timeout for talk-mode scheduled turns: bounds a wedged turn so
    // it cannot block the next scheduler tick. Configurable via
    // timeouts.scheduleTurnTimeoutSec (default 1800s).
    timeoutMs: getConfig().timeouts.scheduleTurnTimeoutSec * 1000,
    origin: "schedule",
    groupId: resolveScheduleConversationGroupId(job),
    conversationType: "scheduled",
    scheduleJobId: job.id,
    // The retry policy owns the single user-facing alert for a failing
    // schedule (fired once, when retries are exhausted). Letting the
    // runner also emit per attempt would notify for failures that a
    // retry may yet recover, and pair every exhaustion alert with a
    // duplicate.
    suppressFailureNotifications: true,
    onConversationCreated: async (newConversationId) => {
      runConversationId = newConversationId;
      await setScheduleRunConversationId(runId, newConversationId);
      broadcastScheduleConversationCreated({
        conversationId: newConversationId,
        scheduleJobId: job.id,
        title: job.name,
      });
    },
  });
  // Bootstrap-failure path returns `{ ok: false, conversationId: "" }`.
  // Substitute a sentinel only for failures so the schedule-run DB row
  // carries a recognizable marker. Successful skips (e.g.
  // `pre_first_user_message`) also return `conversationId: ""` but with
  // `ok: true`: keep the empty ID to preserve their skip contract.
  const conversationId =
    !run.ok && run.conversationId === ""
      ? `bootstrap-error:${job.id}`
      : run.conversationId;
  if (runConversationId !== conversationId) {
    runConversationId = conversationId;
    await setScheduleRunConversationId(runId, conversationId);
  }
  let ok = run.ok;
  let errorMsg = run.error?.message;
  let errorKind = run.errorKind;
  const failedTurn = run.turnFailure;

  if (
    ok &&
    !(await awaitDelegatedWork(conversationId, runStartedAt, runId, log))
  ) {
    ok = false;
    errorKind = "timeout";
    errorMsg = "Scheduled work did not finish before its time limit";
  }
  if (stopping) {
    return "skipped";
  }

  if (ok) {
    await completeScheduleRun(runId, { status: "ok" });
    // Automatic completion notification for successful execute-mode runs.
    // Quiet schedules skip this fallback so a clean tick stays silent.
    // Explicit in-run delivery (e.g. `assistant notifications send`) is
    // unaffected because it never goes through this producer.
    if (!job.quiet) {
      await emitScheduleResultNotification({
        scheduleId: job.id,
        scheduleName: job.name,
        conversationId,
        runId,
        runStartedAt,
        rlog: log,
      });
    }
    if (isOneShot) {
      await completeOneShot(job.id);
    }
    return "completed";
  } else {
    log.warn(
      {
        err: errorMsg,
        jobId: job.id,
        name: job.name,
        syntax: job.syntax,
        expression: job.expression,
        isRruleSet: isRruleSetMsg,
        isOneShot,
      },
      isOneShot
        ? "One-shot schedule execution failed"
        : "Schedule execution failed",
    );
    await completeScheduleRun(runId, { status: "error", error: errorMsg });
    if (errorKind === "timeout") {
      cancelTimedOutScheduleWork(conversationId, runId);
    }
    await handleExecutionFailure({
      job,
      errorMsg: errorMsg ?? "Schedule run failed",
      isOneShot,
      ...(errorKind !== undefined ? { errorKind } : {}),
      ...(failedTurn !== undefined ? { turnFailure: failedTurn } : {}),
    });

    // Only skip invalidation when the conversation was *actually* reused,
    // i.e. it contains prior successful context worth preserving. When
    // reuseConversation is true but no prior conversation existed (first run
    // or deleted), the conversation is brand-new and should be invalidated
    // like any other failed conversation.
    if (!conversationReused) {
      try {
        invalidateAssistantInferredItemsForConversation(conversationId);
      } catch (cleanupErr) {
        log.warn(
          { err: cleanupErr, conversationId },
          "Failed to invalidate assistant-inferred memory items",
        );
      }
    }
    return "failed";
  }
}
