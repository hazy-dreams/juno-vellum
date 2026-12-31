import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";

import { assistantBackupsRecoveryKeyOptions } from "@/generated/gateway/@tanstack/react-query.gen";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useTranslation } from "@/i18n";
import { saveFile } from "@/runtime/native-file";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";
import { Button } from "@vellumai/design-library/components/button";
import { Checkbox } from "@vellumai/design-library/components/checkbox";
import { Modal } from "@vellumai/design-library/components/modal";
import { Notice } from "@vellumai/design-library/components/notice";

interface RecoveryKeyModalProps {
  assistantId: string;
  onClose: () => void;
  /** Asks to save the key before going on. Without it, only shows the key. */
  onSaved?: () => void;
  isPending?: boolean;
  /** Shown between the key and the checkbox. */
  children?: ReactNode;
}

/** The key that opens this assistant's encrypted backups, to copy or save as a file. */
export function RecoveryKeyModal({
  assistantId,
  onClose,
  onSaved,
  isPending = false,
  children,
}: RecoveryKeyModalProps) {
  const { t } = useTranslation("settings");
  const name = useAssistantIdentityStore.use.name();
  const [saved, setSaved] = useState(false);
  const { copied, copy } = useCopyToClipboard({
    errorMessage: t("recoveryKeyModal.copyFailed"),
  });
  const { data, isError } = useQuery({
    ...assistantBackupsRecoveryKeyOptions({
      path: { assistant_id: assistantId },
    }),
    // Forgotten as soon as this closes.
    gcTime: 0,
  });

  return (
    <Modal.Root open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content size="sm">
        <Modal.Header>
          <Modal.Title>
            {t(
              onSaved ? "recoveryKeyModal.saveTitle" : "recoveryKeyModal.title",
            )}
          </Modal.Title>
          <Modal.Description className="mt-1 text-body-medium-lighter text-[var(--content-secondary)]">
            {t("recoveryKeyModal.body")}
          </Modal.Description>
        </Modal.Header>
        <Modal.Body className="space-y-4">
          {isError ? (
            <Notice tone="error">{t("recoveryKeyModal.loadFailed")}</Notice>
          ) : !data ? (
            <Loader2 className="h-4 w-4 animate-spin text-[var(--content-tertiary)]" />
          ) : (
            <>
              <div className="grid grid-cols-4 gap-x-2 gap-y-2.5 rounded-lg border border-[var(--border-base)] bg-[var(--surface-base)] p-4 text-center font-mono text-body-medium-default text-[var(--content-default)]">
                {data.key.split(" ").map((group, index) => (
                  <span key={index}>{group}</span>
                ))}
              </div>
              <div className="flex gap-2">
                <Button
                  variant="outlined"
                  fullWidth
                  onClick={() => copy(data.key)}
                >
                  {t(
                    copied
                      ? "recoveryKeyModal.copied"
                      : "recoveryKeyModal.copy",
                  )}
                </Button>
                <Button
                  variant="outlined"
                  fullWidth
                  onClick={() =>
                    void saveFile(
                      new Blob([data.key], { type: "text/plain" }),
                      t("recoveryKeyModal.filename", {
                        name: name ?? "",
                      }).trim(),
                    )
                  }
                >
                  {t("recoveryKeyModal.saveFile")}
                </Button>
              </div>
              {children}
              {onSaved ? (
                <Checkbox
                  checked={saved}
                  onCheckedChange={(checked) => setSaved(checked === true)}
                  label={t("recoveryKeyModal.confirm")}
                />
              ) : null}
            </>
          )}
        </Modal.Body>
        {onSaved ? (
          <Modal.Footer>
            <Button
              variant="primary"
              fullWidth
              disabled={!data || !saved || isPending}
              onClick={onSaved}
            >
              {t("recoveryKeyModal.turnOn")}
            </Button>
          </Modal.Footer>
        ) : null}
      </Modal.Content>
    </Modal.Root>
  );
}
