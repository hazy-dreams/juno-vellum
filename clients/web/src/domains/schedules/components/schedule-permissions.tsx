import { ChevronDown } from "lucide-react";

import { Collapsible } from "@vellumai/design-library/components/collapsible";

import type { SchedulesGetResponse } from "@/generated/daemon/types.gen";
import { useTranslation } from "@/i18n";

import { groupPermissions } from "./group-permissions";

/** Above this many permissions, the groups start closed. */
const MAX_OPEN = 12;

/** What the schedule's runs may use. View only. */
export function SchedulePermissions({
  mode,
  permissions,
}: Pick<SchedulesGetResponse["schedules"][number], "mode" | "permissions">) {
  const { t } = useTranslation("schedules");

  if (!permissions) {
    return (
      <p className="text-body-medium-lighter text-[var(--content-default)]">
        {mode === "script"
          ? t("schedulePermissions.runsScript")
          : mode === "notify"
            ? t("schedulePermissions.onlyNotifies")
            : t("schedulePermissions.fullAccess")}
      </p>
    );
  }

  const groups = groupPermissions(permissions, t);
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  if (total === 0) {
    return (
      <p className="text-body-medium-lighter text-[var(--content-default)]">
        {t("schedulePermissions.none")}
      </p>
    );
  }

  return (
    <Collapsible.Root
      type="multiple"
      defaultValue={total <= MAX_OPEN ? groups.map((group) => group.name) : []}
      className="divide-y divide-[var(--border-base)]"
    >
      {groups.map((group) => (
        <Collapsible.Item key={group.name} value={group.name}>
          <Collapsible.Trigger className="group flex w-full cursor-pointer items-center justify-between gap-4 py-3 text-left">
            <span className="text-body-medium-default text-[var(--content-emphasised)]">
              {group.name}
            </span>
            <span className="flex items-center gap-1 text-body-small-default text-[var(--content-tertiary)]">
              {group.items.length}
              <ChevronDown className="h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
            </span>
          </Collapsible.Trigger>
          <Collapsible.Content>
            <ul className="space-y-2 pb-3 pl-3 text-body-medium-lighter text-[var(--content-default)]">
              {group.items.map((item) => (
                <li key={item.id} title={item.id} className="break-words">
                  {item.label}
                </li>
              ))}
            </ul>
          </Collapsible.Content>
        </Collapsible.Item>
      ))}
    </Collapsible.Root>
  );
}
