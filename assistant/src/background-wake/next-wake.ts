import { createHash } from "node:crypto";

import { listSchedules, type ScheduleJob } from "../schedule/schedule-store.js";

export interface BackgroundWakeSourcePayload {
  schedules: ScheduleWakeSource[];
}

export interface BackgroundWakeIntent {
  nextWakeAt: number;
  actualNextDueAt: number;
  reason: "schedule";
  sourceGeneration: string;
  computedAt: number;
  sourcePayload: BackgroundWakeSourcePayload;
}

interface ScheduleWakeSource {
  id: string;
  nextRunAt: number;
  mode: ScheduleJob["mode"];
  createdBy: string;
  status: ScheduleJob["status"];
  updatedAt: number;
}

export function computeNextBackgroundWakeIntent(): BackgroundWakeIntent | null {
  const schedules = getScheduleWakeSources();
  if (schedules.length === 0) {
    return null;
  }

  const actualNextDueAt = schedules[0].nextRunAt;
  const sourcePayload = { schedules };

  return {
    nextWakeAt: actualNextDueAt,
    actualNextDueAt,
    reason: "schedule",
    sourceGeneration: computeSourceGeneration({
      actualNextDueAt,
      sourcePayload,
    }),
    computedAt: Date.now(),
    sourcePayload,
  };
}

function getScheduleWakeSources(): ScheduleWakeSource[] {
  return listSchedules({ enabledOnly: true })
    .filter((schedule) => schedule.status === "active")
    .filter((schedule) => Number.isFinite(schedule.nextRunAt))
    .filter((schedule) => schedule.nextRunAt > 0)
    .sort((a, b) => a.nextRunAt - b.nextRunAt || a.id.localeCompare(b.id))
    .map((schedule) => ({
      id: schedule.id,
      nextRunAt: schedule.nextRunAt,
      mode: schedule.mode,
      createdBy: schedule.createdBy,
      status: schedule.status,
      updatedAt: schedule.updatedAt,
    }));
}

function computeSourceGeneration(input: {
  actualNextDueAt: number;
  sourcePayload: BackgroundWakeSourcePayload;
}): string {
  return `bw1:${createHash("sha256")
    .update(stableStringify(input))
    .digest("hex")}`;
}

function stableStringify(value: unknown): string {
  if (value == null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
