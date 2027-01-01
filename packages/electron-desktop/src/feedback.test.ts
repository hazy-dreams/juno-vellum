import { describe, expect, test } from "bun:test";

import {
  collectDiagnostics,
  collectRedactedLogs,
  configureFeedback,
  type FeedbackDependencies,
} from "./feedback";

const dependencies = (
  overrides: Partial<FeedbackDependencies> = {},
): FeedbackDependencies => ({
  ipc: { handle: () => undefined },
  app: { getAppMetrics: () => [] },
  powerMonitor: { getSystemIdleTime: () => 12 },
  os: {
    release: () => "27.3.0",
    type: () => "Darwin",
    totalmem: () => 16_000,
    freemem: () => 8_000,
  },
  readFile: async () => "",
  getVersionInfo: () => ({
    appName: "Vellum",
    version: "1.2.3",
    commitSha: "abc1234",
    releaseChannel: "staging",
  }),
  getLogFilePaths: () => [],
  getFeatureFlags: () => ({ featureA: true }),
  ...overrides,
});

describe("collectDiagnostics", () => {
  test("reports release metadata", () => {
    configureFeedback(dependencies());
    const result = collectDiagnostics();

    expect(result.app).toEqual({
      name: "Vellum",
      version: "1.2.3",
      commitSha: "abc1234",
      releaseChannel: "staging",
    });
    expect(result.platform).toMatchObject({
      arch: process.arch,
      release: "27.3.0",
      type: "Darwin",
    });
  });
});

describe("collectRedactedLogs", () => {
  test("skips unreadable files and redacts secrets and user paths", async () => {
    configureFeedback(
      dependencies({
        getLogFilePaths: () => ["missing.log", "vellum.log"],
        readFile: async (filePath) => {
          if (filePath === "missing.log") {
            throw new Error("missing");
          }
          return [
            "session_token=private-value",
            "user@example.com",
            "/Users/Alice/Library/Logs/Vellum",
          ].join("\n");
        },
      }),
    );
    const result = await collectRedactedLogs();

    expect(result).toContain("session_token=[REDACTED]");
    expect(result).toContain("[REDACTED_EMAIL]");
    expect(result).toContain("~/Library/Logs/Vellum");
    expect(result).not.toContain("private-value");
  });
});
