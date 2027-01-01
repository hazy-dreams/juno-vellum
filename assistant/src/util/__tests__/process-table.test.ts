import { describe, expect, test } from "bun:test";

import { parsePsProcessTable } from "../process-table.js";

describe("parsePsProcessTable", () => {
  test("preserves command lines while parsing process relationships", () => {
    expect(
      parsePsProcessTable(
        "  10     1 /usr/bin/bun run worker.ts arg\n  11    10 helper\n",
      ),
    ).toEqual([
      { pid: 10, ppid: 1, command: "/usr/bin/bun run worker.ts arg" },
      { pid: 11, ppid: 10, command: "helper" },
    ]);
  });
});
