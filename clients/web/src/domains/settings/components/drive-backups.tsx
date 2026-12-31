import { useQueries, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";

import { RecoveryKeyModal } from "@/domains/settings/components/recovery-key-modal";
import { formatBackupTime } from "@/domains/settings/utils/format-backup-time";
import {
  backupStatusGetOptions,
  oauthAppsByAppIdConnectionsGetOptions,
  oauthAppsGetOptions,
} from "@/generated/daemon/@tanstack/react-query.gen";
import {
  assistantBackupsDriveGetOptions,
  useAssistantBackupsDrivePutMutation,
} from "@/generated/gateway/@tanstack/react-query.gen";
import type { AssistantBackupsDriveGetResponse } from "@/generated/gateway/types.gen";
import { Trans, useTranslation } from "@/i18n";
import { ApiError } from "@/utils/api-errors";
import { formatFileSize } from "@/utils/format-file-size";
import { routes } from "@/utils/routes";
import { Button } from "@vellumai/design-library/components/button";
import { Notice } from "@vellumai/design-library/components/notice";
import { ProgressBar } from "@vellumai/design-library/components/progress-bar";
import { Select } from "@vellumai/design-library/components/select";
import { TextLink } from "@vellumai/design-library/components/text-link";
import { toast } from "@vellumai/design-library/components/toast";
import { Toggle } from "@vellumai/design-library/components/toggle";

const UPLOAD_REFRESH_MS = 5_000;
/** Notices an upload that starts by itself after a backup. */
const IDLE_REFRESH_MS = 60_000;

/** Either one lets the assistant put files in Drive. */
const DRIVE_SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/drive.file",
];

/** Encrypted backups of a self-hosted assistant in the owner's Google Drive. */
export function DriveBackups({ assistantId }: { assistantId: string }) {
  const { t } = useTranslation("settings");
  const path = { assistant_id: assistantId };
  const drive = useQuery({
    ...assistantBackupsDriveGetOptions({ path }),
    refetchInterval: ({ state: { data } }) =>
      data?.enabled
        ? data.uploading
          ? UPLOAD_REFRESH_MS
          : IDLE_REFRESH_MS
        : false,
  });
  const automatic = useQuery(backupStatusGetOptions({ path }));
  const google = useDriveAccounts(assistantId);
  const [dialog, setDialog] = useState<"turn-on" | "show-key" | null>(null);
  const [accountId, setAccountId] = useState<string>();
  const save = useAssistantBackupsDrivePutMutation({
    onSuccess: async () => {
      await drive.refetch();
      setDialog(null);
    },
    onError: () => {
      toast.error(t("driveBackups.saveFailedToast"));
    },
  });

  // An assistant from before Drive backups has nothing to show here.
  if (drive.error instanceof ApiError && drive.error.status === 404) {
    return null;
  }
  const isOn = drive.data?.enabled === true;
  if (drive.isPending || automatic.isPending || (!isOn && google.isPending)) {
    return (
      <Loader2 className="h-4 w-4 animate-spin text-[var(--content-tertiary)]" />
    );
  }
  if (!drive.data || !automatic.data || (!isOn && google.isError)) {
    return <Notice tone="error">{t("driveBackups.loadFailed")}</Notice>;
  }

  const automaticOn = automatic.data.enabled;
  const { accounts } = google;
  const account = accounts.find(({ id }) => id === accountId) ?? accounts[0];
  const canTurnOn = automaticOn && account !== undefined;
  return (
    <div className="space-y-3">
      <Toggle
        checked={isOn}
        disabled={save.isPending || (!isOn && !canTurnOn)}
        onChange={(on) =>
          on
            ? setDialog("turn-on")
            : save.mutate({ path, body: { enabled: false } })
        }
        label={t("driveBackups.toggleLabel")}
        helperText={
          isOn || canTurnOn ? (
            t("driveBackups.toggleHelper")
          ) : !automaticOn ? (
            t("driveBackups.needsAutomatic")
          ) : (
            <Trans
              ns="settings"
              i18nKey="driveBackups.needsGoogle"
              components={{ googleLink: <GoogleLink /> }}
            />
          )
        }
      />
      {isOn ? (
        <>
          {automaticOn ? null : (
            <Notice tone="warning">{t("driveBackups.automaticOff")}</Notice>
          )}
          <DriveState drive={drive.data} />
          <Button
            variant="outlined"
            size="compact"
            onClick={() => setDialog("show-key")}
          >
            {t("driveBackups.showKey")}
          </Button>
        </>
      ) : null}
      {dialog === "show-key" ? (
        <RecoveryKeyModal
          assistantId={assistantId}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "turn-on" ? (
        <RecoveryKeyModal
          assistantId={assistantId}
          onClose={() => setDialog(null)}
          isPending={save.isPending}
          onSaved={() =>
            save.mutate({
              path,
              body: { enabled: true, account: account?.email ?? undefined },
            })
          }
        >
          {accounts.length > 1 ? (
            <Select
              label={t("driveBackups.account")}
              value={account?.id ?? ""}
              options={accounts.map(({ id, email }) => ({
                value: id,
                label: email ?? id,
              }))}
              onChange={setAccountId}
            />
          ) : null}
        </RecoveryKeyModal>
      ) : null}
    </div>
  );
}

function DriveState({ drive }: { drive: AssistantBackupsDriveGetResponse }) {
  const { t } = useTranslation("settings");
  const { account, backups, uploading, sent_bytes, total_bytes } = drive;
  // While it uploads again, the reason the last try failed is old news.
  const error = uploading ? null : drive.error;
  const uploadText =
    sent_bytes === null || total_bytes === null
      ? t("driveBackups.preparing")
      : t("driveBackups.uploading", {
          sent: formatFileSize(sent_bytes),
          total: formatFileSize(total_bytes),
        });
  const totalSize = backups.reduce(
    (sum, { size_bytes }) => sum + (size_bytes ?? 0),
    0,
  );
  return (
    <>
      {error === null ? null : (
        <Notice tone="error" title={t("driveBackups.errorTitle")}>
          <p className="[overflow-wrap:anywhere]">{error}</p>
          <p>{t("driveBackups.errorRetry")}</p>
        </Notice>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-medium-lighter">
        {account === null ? null : (
          <Row label={t("driveBackups.account")} value={account} />
        )}
        {/* An empty list can also mean Drive couldn't be read. */}
        {drive.error !== null && backups.length === 0 ? null : (
          <>
            <Row
              label={t("driveBackups.lastUpload")}
              value={
                backups[0]
                  ? formatBackupTime(backups[0].created_at)
                  : t("backupSchedule.never")
              }
            />
            <Row
              label={t("driveBackups.inDrive")}
              value={t("driveBackups.inDriveCount", {
                count: backups.length,
                size: formatFileSize(totalSize),
              })}
            />
          </>
        )}
      </dl>
      {uploading ? (
        <div className="max-w-xs space-y-1">
          <ProgressBar
            value={total_bytes ? (sent_bytes ?? 0) / total_bytes : null}
            aria-label={uploadText}
          />
          <p className="text-body-small-default text-[var(--content-tertiary)]">
            {uploadText}
          </p>
        </div>
      ) : null}
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-[var(--content-secondary)]">{label}</dt>
      <dd className="[overflow-wrap:anywhere] text-[var(--content-default)]">
        {value}
      </dd>
    </>
  );
}

function GoogleLink({ children }: { children?: ReactNode }) {
  return (
    <TextLink asChild>
      <Link to={`${routes.settings.integrations}?provider=google`}>
        {children}
      </Link>
    </TextLink>
  );
}

/** The connected Google accounts that may put files in Drive. */
function useDriveAccounts(assistantId: string) {
  const apps = useQuery(
    oauthAppsGetOptions({
      path: { assistant_id: assistantId },
      query: { provider_key: "google" },
    }),
  );
  const connections = useQueries({
    queries: (apps.data?.apps ?? []).map((app) =>
      oauthAppsByAppIdConnectionsGetOptions({
        path: { assistant_id: assistantId, appId: app.id },
      }),
    ),
  });
  return {
    isPending: apps.isPending || connections.some((query) => query.isPending),
    isError: apps.isError || connections.some((query) => query.isError),
    accounts: connections
      .flatMap((query) => query.data?.connections ?? [])
      .filter(
        ({ status, granted_scopes }) =>
          status === "active" &&
          granted_scopes.some((scope) => DRIVE_SCOPES.includes(scope)),
      )
      .map(({ id, account_info }) => ({ id, email: account_info })),
  };
}
