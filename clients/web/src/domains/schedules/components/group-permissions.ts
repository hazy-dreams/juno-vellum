import type { SchedulesGetResponse } from "@/generated/daemon/types.gen";
import type { TFunction } from "@/i18n";

export interface PermissionGroup {
  name: string;
  items: { id: string; label: string }[];
}

type Schedule = SchedulesGetResponse["schedules"][number];
type T = TFunction<"schedules">;

/** Built-in tools with a plainer name than their own. */
const BUILT_IN_TOOLS: Record<string, (t: T) => [group: string, label: string]> =
  {
    recall: (t) => [
      t("schedulePermissions.memory"),
      t("schedulePermissions.searchMemory"),
    ],
    remember: (t) => [
      t("schedulePermissions.memory"),
      t("schedulePermissions.saveMemory"),
    ],
    web_search: (t) => [
      t("schedulePermissions.web"),
      t("schedulePermissions.searchWeb"),
    ],
    web_fetch: (t) => [
      t("schedulePermissions.web"),
      t("schedulePermissions.readPage"),
    ],
    file_list: (t) => [
      t("schedulePermissions.files"),
      t("schedulePermissions.listFiles"),
    ],
    file_read: (t) => [
      t("schedulePermissions.files"),
      t("schedulePermissions.readFiles"),
    ],
    file_edit: (t) => [
      t("schedulePermissions.files"),
      t("schedulePermissions.editFiles"),
    ],
    file_write: (t) => [
      t("schedulePermissions.files"),
      t("schedulePermissions.createFiles"),
    ],
    bash: (t) => [
      t("schedulePermissions.other"),
      t("schedulePermissions.runAnyCommand"),
    ],
  };

/** "find-tasks" reads as "Find tasks". */
function toWords(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function describeTool(id: string, t: T): [group: string, label: string] {
  const connected = /^mcp__(.+?)__(.+)$/.exec(id);
  if (connected) {
    return [toWords(connected[1]!), toWords(connected[2]!)];
  }
  return (
    BUILT_IN_TOOLS[id]?.(t) ?? [t("schedulePermissions.other"), toWords(id)]
  );
}

/** Sort permissions into named groups, in the order they were granted. */
export function groupPermissions(
  { tools, scripts }: NonNullable<Schedule["permissions"]>,
  t: T,
): PermissionGroup[] {
  const groups = new Map<string, PermissionGroup>();
  const add = (name: string, id: string, label: string) => {
    const group = groups.get(name) ?? { name, items: [] };
    group.items.push({ id, label });
    groups.set(name, group);
  };
  for (const path of scripts) {
    const fileName = path.split("/").pop()!;
    add(
      t("schedulePermissions.scripts"),
      path,
      toWords(fileName.replace(/\.\w+$/, "")),
    );
  }
  for (const id of tools) {
    const [group, label] = describeTool(id, t);
    add(group, id, label);
  }
  return [...groups.values()];
}
