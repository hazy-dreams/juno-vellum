import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { DetailCard } from "@/components/detail-card";
import {
  configGetOptions,
  configGetSetQueryData,
  useConfigPatchMutation,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { useAssistantCapability } from "@/hooks/use-assistant-capability";
import { useTranslation } from "@/i18n";
import { captureError } from "@/lib/sentry/capture-error";
import { toast } from "@vellumai/design-library/components/toast";
import { Toggle } from "@vellumai/design-library/components/toggle";

/** Turns summarizing a long-lived chat while it is quiet on or off. */
export function IdleCompactionCard() {
  const { t } = useTranslation("settings");
  const assistantId = useActiveAssistantId();
  const queryClient = useQueryClient();
  const isSupported = useAssistantCapability("idleCompaction");
  const { data: config } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 30_000,
    enabled: isSupported,
  });
  const configMutation = useConfigPatchMutation({
    onSuccess: (data, variables) => {
      configGetSetQueryData(queryClient, { path: variables.path }, data);
    },
    onError: (error) => {
      captureError(error, { context: "settings-idle-compaction-toggle" });
      toast.error(t("idleCompactionCard.updateFailedToast"));
    },
  });

  if (!isSupported) {
    return null;
  }

  return (
    <DetailCard
      title={t("idleCompactionCard.title")}
      subtitle={t("idleCompactionCard.subtitle")}
      accessory={
        <Toggle
          // The config response omits settings left at their default, which is on.
          checked={config?.compaction?.idle?.enabled !== false}
          onChange={(enabled) =>
            configMutation.mutate({
              path: { assistant_id: assistantId },
              body: { compaction: { idle: { enabled } } },
            })
          }
          aria-label={t("idleCompactionCard.title")}
          disabled={!config || configMutation.isPending}
        />
      }
      compactAccessory
    />
  );
}
