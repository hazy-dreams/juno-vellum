import { beforeEach, describe, expect, mock, test } from "bun:test";

type MockSchedule = {
  id: string;
  nextRunAt: number;
  enabled: boolean;
  mode: "notify" | "execute" | "script" | "wake";
  createdBy: string;
  status: "active" | "firing" | "fired" | "cancelled";
  syntax: "cron" | "rrule";
  expression: string | null;
  timezone: string | null;
  updatedAt: number;
};

let schedules: MockSchedule[];

mock.module("../schedule/schedule-store.js", () => ({
  listSchedules: (options?: { enabledOnly?: boolean }) =>
    options?.enabledOnly
      ? schedules.filter((schedule) => schedule.enabled)
      : schedules,
}));

const { computeNextBackgroundWakeIntent } = await import("./next-wake.js");

const NOW = 1_800_000_000_000;

describe("computeNextBackgroundWakeIntent", () => {
  beforeEach(() => {
    schedules = [];
  });

  test("wakes for the earliest schedule", () => {
    schedules = [
      scheduleFixture({
        id: "schedule-later",
        nextRunAt: NOW + 60_000,
      }),
      scheduleFixture({
        id: "schedule-sooner",
        nextRunAt: NOW + 30_000,
      }),
    ];

    const intent = computeNextBackgroundWakeIntent();

    expect(intent).not.toBeNull();
    expect(intent!.nextWakeAt).toBe(NOW + 30_000);
    expect(intent!.actualNextDueAt).toBe(NOW + 30_000);
    expect(intent!.reason).toBe("schedule");
    expect(intent!.sourcePayload.schedules.map((s) => s.id)).toEqual([
      "schedule-sooner",
      "schedule-later",
    ]);
  });

  test("includes defer-created wake schedules", () => {
    schedules = [
      scheduleFixture({
        id: "defer-wake",
        nextRunAt: NOW + 10_000,
        mode: "wake",
        createdBy: "defer",
      }),
    ];

    const intent = computeNextBackgroundWakeIntent();

    expect(intent).not.toBeNull();
    expect(intent!.nextWakeAt).toBe(NOW + 10_000);
    expect(intent!.sourcePayload.schedules).toEqual([
      expect.objectContaining({
        id: "defer-wake",
        mode: "wake",
        createdBy: "defer",
      }),
    ]);
  });

  test("ignores disabled schedules", () => {
    schedules = [
      scheduleFixture({
        id: "disabled",
        enabled: false,
        nextRunAt: NOW + 10_000,
      }),
    ];

    expect(computeNextBackgroundWakeIntent()).toBeNull();
  });

  test("ignores inactive enabled schedules", () => {
    schedules = [
      scheduleFixture({
        id: "fired",
        status: "fired",
        nextRunAt: NOW + 10_000,
      }),
      scheduleFixture({
        id: "zero",
        nextRunAt: 0,
      }),
    ];

    expect(computeNextBackgroundWakeIntent()).toBeNull();
  });

  test("reports far-future due work without applying storage horizon", () => {
    const actualNextDueAt = NOW + 45 * 24 * 60 * 60 * 1000;
    schedules = [
      scheduleFixture({
        id: "far-future",
        nextRunAt: actualNextDueAt,
      }),
    ];

    const intent = computeNextBackgroundWakeIntent();

    expect(intent).not.toBeNull();
    expect(intent!.reason).toBe("schedule");
    expect(intent!.actualNextDueAt).toBe(actualNextDueAt);
    expect(intent!.nextWakeAt).toBe(actualNextDueAt);
  });

  test("sets computedAt to the local snapshot time", () => {
    schedules = [
      scheduleFixture({
        id: "scheduled",
        nextRunAt: NOW + 10_000,
      }),
    ];
    const before = Date.now();

    const intent = computeNextBackgroundWakeIntent();

    const after = Date.now();
    expect(intent).not.toBeNull();
    expect(intent!.computedAt).toBeGreaterThanOrEqual(before);
    expect(intent!.computedAt).toBeLessThanOrEqual(after);
  });

  test("keeps sourceGeneration stable for unchanged sources", async () => {
    schedules = [
      scheduleFixture({
        id: "scheduled",
        nextRunAt: NOW + 20_000,
      }),
    ];

    const first = computeNextBackgroundWakeIntent();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = computeNextBackgroundWakeIntent();

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.computedAt).not.toBe(second!.computedAt);
    expect(first!.sourceGeneration).toBe(second!.sourceGeneration);
  });
});

function scheduleFixture(overrides: Partial<MockSchedule>): MockSchedule {
  return {
    id: "schedule",
    nextRunAt: NOW + 60_000,
    enabled: true,
    mode: "execute",
    createdBy: "agent",
    status: "active",
    syntax: "cron",
    expression: "*/5 * * * *",
    timezone: null,
    updatedAt: NOW - 1_000,
    ...overrides,
  };
}
