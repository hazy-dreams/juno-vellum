import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { ConflictError, InternalError } from "./routes/errors.js";
import { beginSelfRestart, beginSelfUpgrade } from "./self-lifecycle.js";

let dir: string;

/** A stand-in for the CLI that runs `script` with Bun. */
function setCli(
  script: string,
  unsetEnv: string[] = [],
  setEnv: Record<string, string> = {},
): void {
  process.env.VELLUM_LIFECYCLE_CLI = JSON.stringify({
    command: [process.execPath, "-e", script],
    assistantId: "alice",
    unsetEnv,
    setEnv,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "self-lifecycle-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VELLUM_LIFECYCLE_CLI;
  delete process.env.LIFECYCLE_TEST_KEPT;
  delete process.env.LIFECYCLE_TEST_PRIVATE;
});

describe("beginSelfRestart", () => {
  test("runs the CLI with its own environment, not the assistant's", async () => {
    const out = join(dir, "env.json");
    process.env.LIFECYCLE_TEST_KEPT = "kept";
    process.env.LIFECYCLE_TEST_PRIVATE = "private";
    setCli(
      `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`,
      ["LIFECYCLE_TEST_PRIVATE"],
      { LIFECYCLE_TEST_LOCATION: "/custom" },
    );

    await beginSelfRestart();

    const env = JSON.parse(readFileSync(out, "utf-8"));
    expect(env.LIFECYCLE_TEST_KEPT).toBe("kept");
    expect(env.LIFECYCLE_TEST_PRIVATE).toBeUndefined();
    expect(env.LIFECYCLE_TEST_LOCATION).toBe("/custom");
    expect(process.env.LIFECYCLE_TEST_PRIVATE).toBe("private");
  });

  test("reports a restart the CLI could not begin", async () => {
    setCli("process.exit(1)");
    await expect(beginSelfRestart()).rejects.toBeInstanceOf(InternalError);
  });

  test("refuses when no CLI started this assistant", async () => {
    await expect(beginSelfRestart()).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("beginSelfUpgrade", () => {
  test("asks the CLI for exactly the given version, in the background", async () => {
    setCli("console.log(process.argv.slice(1).join(' '))");
    expect(await beginSelfUpgrade("1.2.3")).toBe(
      "upgrade alice --version 1.2.3 --detach",
    );
  });

  test("leaves finding the latest release to the CLI", async () => {
    setCli("console.log(process.argv.slice(1).join(' '))");
    expect(await beginSelfUpgrade("latest")).toBe("upgrade alice --detach");
  });

  test("passes on why the upgrade did not begin", async () => {
    setCli("console.error('older version'); process.exit(1)");
    await expect(beginSelfUpgrade("1.2.3")).rejects.toThrow("older version");
  });
});
