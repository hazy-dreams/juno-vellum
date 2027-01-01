import { describe, expect, test } from "bun:test";

import {
  buildShellInvocation,
  CHILD_OOM_SCORE_ADJ,
  prependUniquePathEntries,
} from "./shell.js";

describe("buildShellInvocation", () => {
  test("uses Bash on POSIX hosts", () => {
    expect(buildShellInvocation("printf hello", "darwin")).toEqual({
      command: "bash",
      args: ["-c", "--", "printf hello"],
    });
  });

  test("raises the shell's OOM-kill priority on Linux", () => {
    expect(buildShellInvocation("printf hello", "linux")).toEqual({
      command: "bash",
      args: [
        "-c",
        "--",
        `echo ${CHILD_OOM_SCORE_ADJ} 2>/dev/null >/proc/self/oom_score_adj; printf hello`,
      ],
    });
  });
});

describe("prependUniquePathEntries", () => {
  test("adds only the missing entries, in front", () => {
    expect(
      prependUniquePathEntries("/usr/bin:/opt/tools", [
        "/opt/tools",
        "/home/alice/.bun/bin",
      ]),
    ).toBe("/home/alice/.bun/bin:/usr/bin:/opt/tools");
  });
});
