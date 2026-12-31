import { expect, test } from "bun:test";

import type { TFunction } from "@/i18n";

import { groupPermissions } from "./group-permissions";

const t = ((key: string) => key.split(".").pop()) as TFunction<"schedules">;

test("every permission is listed once, under what it belongs to", () => {
  const groups = groupPermissions(
    {
      scripts: ["scripts/read-Gmail.py"],
      tools: [
        "mcp__todoist__find-tasks",
        "recall",
        "bash",
        "mcp__todoist__add-tasks",
        "some_new_tool",
      ],
    },
    t,
  );

  expect(
    groups.map(({ name, items }) => [name, items.map((item) => item.label)]),
  ).toEqual([
    ["scripts", ["Read Gmail"]],
    ["Todoist", ["Find tasks", "Add tasks"]],
    ["memory", ["searchMemory"]],
    ["other", ["runAnyCommand", "Some new tool"]],
  ]);
});
