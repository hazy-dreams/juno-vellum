import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { DetailCard } from "@/components/detail-card";
import { SaveButton } from "@/components/service-form-controls";
import {
  configGetOptions,
  configGetSetQueryData,
  useConfigPatchMutation,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { useAssistantCapability } from "@/hooks/use-assistant-capability";
import { useDraftOverride } from "@/hooks/use-draft-override";
import { useTranslation } from "@/i18n";
import { captureError } from "@/lib/sentry/capture-error";
import { Slider } from "@vellumai/design-library/components/slider";
import { toast } from "@vellumai/design-library/components/toast";
import { Toggle } from "@vellumai/design-library/components/toggle";

const DEFAULT_THRESHOLD = 0.65;

/** Whether a quiet long-lived chat is summarized, and how full it has to be. */
export function IdleCompactionCard() {
  const { t } = useTranslation("settings");
  const assistantId = useActiveAssistantId();
  const queryClient = useQueryClient();
  const isSupported = useAssistantCapability("idleCompaction");
  const hasThreshold = useAssistantCapability("idleCompactionThreshold");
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
      captureError(error, { context: "settings-idle-compaction" });
      toast.error(t("idleCompactionCard.updateFailedToast"));
    },
  });

  // The config response omits settings left at their default.
  const idle = config?.compaction?.idle;
  const enabled = idle?.enabled ?? true;
  const savedPercent = Math.round((idle?.threshold ?? DEFAULT_THRESHOLD) * 100);
  const [percent, setPercent] = useDraftOverride(savedPercent);

  const save = (idle: { enabled?: boolean; threshold?: number }) =>
    configMutation.mutate({
      path: { assistant_id: assistantId },
      body: { compaction: { idle } },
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
          checked={enabled}
          onChange={(enabled) => save({ enabled })}
          aria-label={t("idleCompactionCard.title")}
          disabled={!config || configMutation.isPending}
        />
      }
      compactAccessory
    >
      {config && hasThreshold && enabled ? (
        <div className="space-y-4">
          <Slider
            label={t("idleCompactionCard.thresholdLabel")}
            value={percent}
            onValueChange={(next) =>
              setPercent(typeof next === "number" ? next : next[0])
            }
            min={30}
            max={80}
            step={5}
            showValue
            formatValue={(value) => `${value}%`}
          />
          <SaveButton
            onClick={() => save({ threshold: percent / 100 })}
            disabled={percent === savedPercent || configMutation.isPending}
          />
        </div>
      ) : null}
    </DetailCard>
  );
}
