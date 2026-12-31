import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  ChevronRight,
  FolderOpen,
  Laptop,
  LoaderCircle,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { OnboardingLayout } from "@/components/onboarding-layout";
import { SETUP_NAVIGATE } from "@/domains/onboarding/onboarding-navigation";
import { stampAssistantOnboarded } from "@/domains/onboarding/stamp-assistant-onboarded";
import { formatLocale, Trans, useTranslation } from "@/i18n";
import { clearGatewayToken } from "@/lib/auth/gateway-session";
import { hardNavigate } from "@/lib/auth/hard-navigate";
import {
  getLocalAssistants,
  getLockfileAssistant,
  loadLockfile,
} from "@/lib/local-mode";
import { getNativePathForFile } from "@/runtime/file-paths";
import {
  checkRecoveryKeyHost,
  getLocalAssistantStatusHost,
  listBackupsHost,
  restoreBackupHost,
} from "@/runtime/local-mode-host";
import { useAuthStore } from "@/stores/auth-store";
import { formatFriendlyDate, formatTimeOfDay } from "@/utils/format-date";
import { routes } from "@/utils/routes";
import { Button } from "@vellumai/design-library/components/button";
import { Input, Textarea } from "@vellumai/design-library/components/input";
import { Tag } from "@vellumai/design-library/components/tag";

/** What someone types to replace an assistant that is still here. */
const CONFIRM_PHRASE = "restore_my_assistant";

interface Backup {
  path: string;
  /** Whose backup it is, or null when nothing says. */
  ownerId: string | null;
  /** When it was made, or its filename for one chosen by hand. */
  label: string;
  /** Set once it has opened an encrypted backup. */
  recoveryKey?: string;
}

function isEncrypted({ path }: Backup): boolean {
  return path.endsWith(".vbundle.enc");
}

/** `target` is the assistant to replace, or null to add a new one. */
type Step =
  | { at: "pick" }
  | { at: "enter-key"; backup: Backup }
  | { at: "choose-target"; backup: Backup }
  | { at: "confirm"; backup: Backup; target: string | null }
  | { at: "restoring"; backup: Backup }
  | { at: "failed"; backup: Backup; target: string | null; error: string }
  | { at: "done"; backup: Backup; restoredId: string };

/** The name an assistant goes by, or null for one that was never given one. */
function assistantName(assistantId: string): string | null {
  return getLockfileAssistant(assistantId)?.name || null;
}

/** "today at 3:00 AM", or the date for anything before yesterday. */
function useFormatWhen(): (date: Date) => string {
  const { t } = useTranslation("onboarding");
  return (date) => {
    const daysAgo = Math.round(
      (new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) /
        86_400_000,
    );
    const day =
      daysAgo === 0 || daysAgo === 1
        ? new Intl.RelativeTimeFormat(formatLocale(), {
            numeric: "auto",
          }).format(-daysAgo, "day")
        : formatFriendlyDate(date);
    return t("restoreScreen.when", { day, time: formatTimeOfDay(date) });
  };
}

function useRunningAssistants(): ReadonlySet<string> {
  const { data } = useQuery({
    queryKey: ["restore-screen", "running-assistants"],
    queryFn: async () => {
      const ids = getLocalAssistants().map((a) => a.assistantId);
      const statuses = await Promise.all(ids.map(getLocalAssistantStatusHost));
      return ids.filter((_, i) => {
        const status = statuses[i];
        return status?.ok && status.state === "healthy";
      });
    },
  });
  return new Set(data);
}

/**
 * `/assistant/restore`: bring an assistant back from a backup on this computer,
 * over the one that is here or as a new one. Desktop app only, see
 * `canRestoreBackups`.
 */
export function RestoreScreen() {
  const { t } = useTranslation("onboarding");
  const navigate = useNavigate();
  const running = useRunningAssistants();
  const [step, setStep] = useState<Step>({ at: "pick" });
  const pickAgain = () => setStep({ at: "pick" });

  const pick = (backup: Backup) => {
    if (isEncrypted(backup) && !backup.recoveryKey) {
      setStep({ at: "enter-key", backup });
      return;
    }
    const owner = backup.ownerId && getLockfileAssistant(backup.ownerId);
    if (owner) {
      setStep({ at: "confirm", backup, target: owner.assistantId });
    } else if (backup.ownerId || getLocalAssistants().length === 0) {
      setStep({ at: "confirm", backup, target: null });
    } else {
      setStep({ at: "choose-target", backup });
    }
  };

  const restore = async (backup: Backup, target: string | null) => {
    setStep({ at: "restoring", backup });
    const result = await restoreBackupHost(
      backup.path,
      target ?? undefined,
      backup.recoveryKey,
    ).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
    if (!result.ok) {
      setStep({ at: "failed", backup, target, error: result.error });
      return;
    }
    await loadLockfile();
    stampAssistantOnboarded(result.assistantId);
    setStep({ at: "done", backup, restoredId: result.assistantId });
  };

  switch (step.at) {
    case "pick":
      return (
        <PickBackup
          running={running}
          onPick={pick}
          onBack={() => void navigate(routes.welcome, SETUP_NAVIGATE)}
        />
      );
    case "enter-key":
      return (
        <EnterRecoveryKey
          backup={step.backup}
          onOpened={(recoveryKey) => pick({ ...step.backup, recoveryKey })}
          onBack={pickAgain}
        />
      );
    case "choose-target":
      return (
        <Screen
          title={t("restoreScreen.chooseTitle")}
          body={t("restoreScreen.chooseBody")}
        >
          {getLocalAssistants().map(({ assistantId }) => (
            <Row
              key={assistantId}
              icon={<Laptop className="h-5 w-5" />}
              title={assistantName(assistantId) ?? assistantId}
              detail={t("restoreScreen.replaceDetail")}
              running={running.has(assistantId)}
              onClick={() =>
                setStep({
                  at: "confirm",
                  backup: step.backup,
                  target: assistantId,
                })
              }
            />
          ))}
          <Row
            icon={<Plus className="h-5 w-5" />}
            title={t("restoreScreen.addTitle")}
            detail={t("restoreScreen.addDetail")}
            onClick={() =>
              setStep({ at: "confirm", backup: step.backup, target: null })
            }
          />
          <Back onClick={pickAgain} />
        </Screen>
      );
    case "confirm": {
      const { backup, target } = step;
      const onRestore = () => void restore(backup, target);
      return target ? (
        <ConfirmReplace
          backup={backup}
          target={target}
          running={running.has(target)}
          onReplace={onRestore}
          onBack={pickAgain}
        />
      ) : (
        <Screen
          title={t("restoreScreen.confirmAddTitle")}
          body={t("restoreScreen.confirmAddBody")}
        >
          <Button variant="primary" size="large" fullWidth onClick={onRestore}>
            {t("restoreScreen.confirmAdd")}
          </Button>
          <Back onClick={pickAgain} />
        </Screen>
      );
    }
    case "restoring":
      return (
        <Screen
          title={t("restoreScreen.restoringTitle")}
          body={t("restoreScreen.restoringBody")}
        >
          <LoaderCircle
            aria-hidden
            className="h-8 w-8 animate-spin self-center text-[var(--content-tertiary)]"
          />
        </Screen>
      );
    case "failed": {
      const { backup, target, error } = step;
      return (
        <Screen title={t("restoreScreen.failedTitle")}>
          <p
            role="alert"
            className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-2xl bg-[var(--system-negative-weak)] p-4 text-body-small-default"
          >
            {error}
          </p>
          <Button
            variant="primary"
            size="large"
            fullWidth
            onClick={() => void restore(backup, target)}
          >
            {t("actions.tryAgain")}
          </Button>
          {target && (
            <Button
              variant="outlined"
              size="large"
              fullWidth
              onClick={() => setStep({ at: "confirm", backup, target: null })}
            >
              {t("restoreScreen.addInstead")}
            </Button>
          )}
          <Back onClick={pickAgain} />
        </Screen>
      );
    }
    case "done": {
      const name = assistantName(step.restoredId);
      return (
        <Screen
          title={
            name
              ? t("restoreScreen.doneTitle", { name })
              : t("restoreScreen.doneTitleUnnamed")
          }
          body={t("restoreScreen.doneBody", { backup: step.backup.label })}
        >
          <OpenButton
            assistantId={step.restoredId}
            label={
              name
                ? t("restoreScreen.open", { name })
                : t("restoreScreen.openUnnamed")
            }
          />
        </Screen>
      );
    }
  }
}

function PickBackup({
  running,
  onPick,
  onBack,
}: {
  running: ReadonlySet<string>;
  onPick: (backup: Backup) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation("onboarding");
  const formatWhen = useFormatWhen();
  const fileInput = useRef<HTMLInputElement>(null);
  const { data: backups = [], isPending } = useQuery({
    queryKey: ["restore-screen", "backups"],
    queryFn: listBackupsHost,
  });
  // The app only restores over assistants it runs itself, so leave out the
  // backups of one that is here but runs another way, such as in Docker.
  const localIds = new Set(getLocalAssistants().map((a) => a.assistantId));
  const restorable = backups.filter(
    ({ assistantId }) =>
      !assistantId ||
      localIds.has(assistantId) ||
      !getLockfileAssistant(assistantId),
  );

  return (
    <Screen
      title={t("restoreScreen.title")}
      body={
        isPending || restorable.length > 0
          ? t("restoreScreen.body")
          : t("restoreScreen.empty")
      }
    >
      {restorable.map(({ path, assistantId, createdAt }) => {
        const label = formatWhen(createdAt);
        return (
          <Row
            key={path}
            icon={<Archive className="h-5 w-5" />}
            title={
              assistantId
                ? (assistantName(assistantId) ?? assistantId)
                : t("restoreScreen.unknownOwner")
            }
            detail={label}
            running={!!assistantId && running.has(assistantId)}
            onClick={() => onPick({ path, ownerId: assistantId, label })}
          />
        );
      })}
      <Row
        icon={<FolderOpen className="h-5 w-5" />}
        title={t("restoreScreen.chooseFile")}
        detail={t("restoreScreen.chooseFileDetail")}
        onClick={() => fileInput.current?.click()}
      />
      <input
        ref={fileInput}
        type="file"
        accept=".vbundle,.enc"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          const path = file && getNativePathForFile(file);
          event.target.value = "";
          if (path) {
            onPick({ path, ownerId: null, label: file.name });
          }
        }}
      />
      <Back onClick={onBack} />
    </Screen>
  );
}

function EnterRecoveryKey({
  backup,
  onOpened,
  onBack,
}: {
  backup: Backup;
  onOpened: (recoveryKey: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation("onboarding");
  const [typed, setTyped] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = async () => {
    setChecking(true);
    const result = await checkRecoveryKeyHost(backup.path, typed).catch(
      (err: unknown) => ({ ok: false as const, error: String(err) }),
    );
    setChecking(false);
    if (result.ok && result.opens) {
      onOpened(typed);
      return;
    }
    setError(result.ok ? t("restoreScreen.keyWrong") : result.error);
  };

  return (
    <Screen
      title={t("restoreScreen.keyTitle")}
      body={t("restoreScreen.keyBody")}
    >
      <Textarea
        fullWidth
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        rows={3}
        className="resize-none font-mono"
        label={t("restoreScreen.keyLabel")}
        placeholder={t("restoreScreen.keyPlaceholder")}
        errorText={error}
        disabled={checking}
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setError(null);
        }}
      />
      <Button
        variant="primary"
        size="large"
        fullWidth
        disabled={checking || !typed.trim()}
        onClick={() => void check()}
      >
        {checking ? t("restoreScreen.keyChecking") : t("actions.continue")}
      </Button>
      <Back onClick={onBack} disabled={checking} />
    </Screen>
  );
}

function ConfirmReplace({
  backup,
  target,
  running,
  onReplace,
  onBack,
}: {
  backup: Backup;
  target: string;
  running: boolean;
  onReplace: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation("onboarding");
  const [typed, setTyped] = useState("");
  const name = assistantName(target) ?? target;

  return (
    <Screen title={t("restoreScreen.replaceTitle", { name })}>
      <div
        role="alert"
        className="flex flex-col gap-3 rounded-2xl border-2 border-[var(--system-negative-strong)] bg-[var(--system-negative-weak)] p-5"
      >
        <p className="flex items-center gap-2 text-body-large-default">
          <TriangleAlert className="h-5 w-5 shrink-0 text-[var(--system-negative-strong)]" />
          {running
            ? t("restoreScreen.stillHereRunning", { name })
            : t("restoreScreen.stillHere", { name })}
        </p>
        <p className="text-body-medium-lighter">
          {backup.ownerId === target
            ? t("restoreScreen.replaceWarning", { when: backup.label })
            : t("restoreScreen.replaceWarningOther")}
        </p>
        <p className="text-body-medium-default">
          {t("restoreScreen.keepIt", { name })}
        </p>
      </div>
      <Input
        fullWidth
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        className="h-11 px-3 font-mono"
        wrapperClassName="mt-3"
        label={
          <Trans
            ns="onboarding"
            i18nKey="restoreScreen.typeToConfirm"
            values={{ phrase: CONFIRM_PHRASE }}
            components={{
              phrase: (
                <span className="select-none font-mono text-[var(--content-default)]" />
              ),
            }}
          />
        }
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
      />
      <Button
        variant="danger"
        size="large"
        fullWidth
        className="disabled:border-[var(--border-element)]"
        disabled={typed !== CONFIRM_PHRASE}
        onClick={onReplace}
      >
        {t("restoreScreen.replace", { name })}
      </Button>
      <Back onClick={onBack} />
    </Screen>
  );
}

function OpenButton({
  assistantId,
  label,
}: {
  assistantId: string;
  label: string;
}) {
  const [opening, setOpening] = useState(false);

  const open = async () => {
    setOpening(true);
    clearGatewayToken();
    try {
      await useAuthStore.getState().connectLocalAssistant(assistantId);
    } catch (error) {
      console.error("restoreScreen.connectLocalAssistant failed", error);
      // The chooser can repair the connection.
      hardNavigate(`${routes.selectAssistant}?noAutoSkip=1`);
      return;
    }
    // A full load, so nothing from before the restore stays in memory.
    hardNavigate(routes.assistant);
  };

  return (
    <Button
      variant="primary"
      size="large"
      fullWidth
      disabled={opening}
      onClick={() => void open()}
    >
      {label}
    </Button>
  );
}

function Screen({
  title,
  body,
  children,
}: {
  title: string;
  body?: string;
  children: ReactNode;
}) {
  return (
    <OnboardingLayout>
      <div className="electron-prechat-type mx-auto flex min-h-full w-full max-w-xl flex-col items-center px-8 pb-18 pt-21 text-[var(--content-default)]">
        <h1
          className="text-center text-5xl font-normal tracking-tight md:text-4xl lg:text-5xl"
          style={{
            fontFamily: "var(--font-serif)",
            animation: "fadeInUp 0.5s ease-out 0.1s both",
          }}
        >
          {title}
        </h1>
        {body && (
          <p
            className="mt-3 text-center text-body-large-lighter text-[var(--content-tertiary)]"
            style={{ animation: "fadeInUp 0.5s ease-out 0.2s both" }}
          >
            {body}
          </p>
        )}
        <div
          className="mt-8 flex w-full max-w-md flex-col gap-3"
          style={{ animation: "fadeInUp 0.5s ease-out 0.3s both" }}
        >
          {children}
        </div>
      </div>
    </OnboardingLayout>
  );
}

function Row({
  icon,
  title,
  detail,
  running = false,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  detail: string;
  running?: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation("onboarding");
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full cursor-pointer items-center gap-4 rounded-2xl border border-[var(--border-base)] bg-[var(--surface-lift)]/60 px-5 py-4 text-left transition-all duration-200 ease-out hover:border-[var(--border-element)] hover:bg-[var(--surface-lift)]"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-[var(--surface-active)]/40 text-[var(--content-secondary)]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-body-medium-default">
          <span className="truncate">{title}</span>
          {running && (
            <Tag tone="positive">{t("restoreScreen.runningNow")}</Tag>
          )}
        </span>
        <span className="mt-1 block text-body-small-default text-[var(--content-tertiary)] first-letter:uppercase">
          {detail}
        </span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-[var(--content-tertiary)]" />
    </button>
  );
}

function Back({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("onboarding");
  return (
    <Button
      variant="ghost"
      size="compact"
      className="mt-1 self-center text-[var(--content-tertiary)]"
      leftIcon={<ArrowLeft />}
      disabled={disabled}
      onClick={onClick}
    >
      {t("actions.back")}
    </Button>
  );
}
