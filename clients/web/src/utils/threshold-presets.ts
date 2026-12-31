import {
  Lock,
  Shield,
  ShieldCheck,
  ShieldOff,
  type LucideIcon,
} from "lucide-react";

import type { AssistantPermissionsThresholdsGetResponse } from "@/generated/gateway/types.gen";

// The gateway schema repeats this enum inline on every thresholds field;
// the interactive threshold is the anchor the app derives it from.
export type RiskThreshold =
  AssistantPermissionsThresholdsGetResponse["interactive"];

type PresetId = "strict" | "cautious" | "relaxed" | "fullAccess";

/** `labelKey` and `descriptionKey` live in the `common` catalog. */
export interface ThresholdPreset {
  id: PresetId;
  labelKey: `thresholdPresets.${PresetId}.label`;
  riskThreshold: RiskThreshold;
  descriptionKey: `thresholdPresets.${PresetId}.description`;
  icon: LucideIcon;
}

export const THRESHOLD_PRESETS: ThresholdPreset[] = [
  {
    id: "strict",
    labelKey: "thresholdPresets.strict.label",
    riskThreshold: "none",
    descriptionKey: "thresholdPresets.strict.description",
    icon: Lock,
  },
  {
    id: "cautious",
    labelKey: "thresholdPresets.cautious.label",
    riskThreshold: "low",
    descriptionKey: "thresholdPresets.cautious.description",
    icon: ShieldCheck,
  },
  {
    id: "relaxed",
    labelKey: "thresholdPresets.relaxed.label",
    riskThreshold: "medium",
    descriptionKey: "thresholdPresets.relaxed.description",
    icon: Shield,
  },
  {
    id: "fullAccess",
    labelKey: "thresholdPresets.fullAccess.label",
    riskThreshold: "high",
    descriptionKey: "thresholdPresets.fullAccess.description",
    icon: ShieldOff,
  },
];

export function presetFromThreshold(threshold: string): ThresholdPreset {
  const match = THRESHOLD_PRESETS.find((p) => p.riskThreshold === threshold);
  return match ?? THRESHOLD_PRESETS[1]!;
}

/**
 * Determine whether selecting a preset in the per-conversation picker should
 * set an explicit override or clear the existing one (falling back to the
 * global interactive threshold).
 *
 * Any preset whose riskThreshold matches the global interactive threshold
 * means "no override", so it triggers a clear, not a set.
 */
export function overrideAction(
  preset: ThresholdPreset,
  globalInteractive: string,
): { action: "set"; threshold: RiskThreshold } | { action: "clear" } {
  if (preset.riskThreshold === globalInteractive) {
    return { action: "clear" };
  }
  return { action: "set", threshold: preset.riskThreshold };
}
