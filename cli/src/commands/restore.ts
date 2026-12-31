import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  decryptFile,
  parseRecoveryKey,
} from "@vellumai/environments/backup-crypt";
import { isEncryptedBackup } from "@vellumai/environments/backups-dir";

import {
  findAssistantByName,
  formatAssistantLookupError,
  formatAssistantReference,
  getActiveAssistant,
  getDaemonPidPath,
  getGatewayPidPath,
  lookupAssistantByIdentifier,
  removeAssistantEntry,
  setActiveAssistant,
} from "../lib/assistant-config.js";
import type { AssistantEntry } from "../lib/assistant-config.js";
import { parseAssistantTargetArg } from "../lib/assistant-target-args.js";
import {
  bundleFileSizeBytes,
  formatBundleSizeMb,
  importStagedBundle,
  preflightStagedBundle,
  stageBundleForRestore,
  stagingTargetFromEntry,
} from "../lib/bundle-staging.js";
import {
  canPromptForConfirmation,
  confirmAction,
} from "../lib/confirm-action.js";
import {
  deleteGuardianToken,
  leaseGuardianToken,
  resolveGuardianAccessToken,
} from "../lib/guardian-token.js";
import { hatchLocal } from "../lib/hatch-local.js";
import {
  type DaemonReadiness,
  waitForDaemonMigrationsReady,
} from "../lib/http-client.js";
import { stopLocalProcesses } from "../lib/local.js";
import { loopbackSafeFetch } from "../lib/loopback-fetch.js";
import { isProcessAlive } from "../lib/process.js";
import { promptLine, promptSecret } from "../lib/provider-secrets.js";
import { generateInstanceName } from "../lib/random-name.js";
import { restartAssistant, startAssistant } from "../lib/restart-assistant.js";
import { validateAssistantName } from "../lib/retire-archive.js";
import { assertOutsideShellGuard } from "../lib/shell-guard.js";
import { performDockerRollback } from "../lib/upgrade-lifecycle.js";

/** Updating a large database from an older version can take many minutes. */
const READY_TIMEOUT_MS = 15 * 60_000;
const LIVENESS_INTERVAL_MS = 5_000;

function printUsage(): void {
  console.log(`Usage: vellum restore <name> --from <path> [--version <version>] [--dry-run] [--yes]
       vellum restore --new [<name>] --from <path>

Restore a .vbundle backup, or an encrypted .vbundle.enc one.

An encrypted backup asks for its recovery key, and is opened before anything
else happens. Without a terminal, the key is read from standard input. While the
restore runs, the opened backup is kept in a private temporary folder.

Without --new, the backup replaces the data of an existing assistant, after
asking for confirmation. The replaced data can't be brought back. A local
assistant is started first if it is stopped, and restarted afterwards. Its ID
and paired devices are kept.

With --new, a new local assistant is created and the backup is restored into it.
Existing assistants are left alone. If the restore fails, the new assistant is
removed again.

Arguments:
  <name>               Display name or ID of the assistant to restore into.
                       With --new, the ID for the new assistant (default: generated)

Options:
  --from <path>        Path to the .vbundle or .vbundle.enc file (required)
  --new                Restore into a new local assistant
  --version <version>  Roll back to this version before importing data (Docker only)
  --dry-run            Show what would change without applying it. The assistant
                       must be running
  --yes                Skip the confirmation prompt

Examples:
  vellum restore my-assistant --from backup.vbundle
  vellum restore --new --from backup.vbundle
  vellum restore --new --from backup.vbundle.enc
  vellum restore my-assistant --from backup.vbundle --version v1.2.3
  vellum restore my-assistant --from backup.vbundle --dry-run`);
}

interface RestoreArgs {
  name: string | undefined;
  fromPath: string | undefined;
  version: string | undefined;
  isNew: boolean;
  dryRun: boolean;
  yes: boolean;
}

function parseArgs(args: string[]): RestoreArgs {
  const valueOf = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    if (index === -1) return undefined;
    const value = args[index + 1];
    if (!value || value.startsWith("-")) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };
  return {
    name: parseAssistantTargetArg(args, ["--from", "--version"]),
    fromPath: valueOf("--from"),
    version: valueOf("--version"),
    isNew: args.includes("--new"),
    dryRun: args.includes("--dry-run"),
    yes: args.includes("--yes"),
  };
}

function cloudOf(entry: AssistantEntry): string {
  return (
    entry.cloud || (entry.project ? "gcp" : entry.sshUser ? "custom" : "local")
  );
}

function isConnectionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes("ECONNREFUSED") ||
    message.includes("fetch failed") ||
    message.includes("Unable to connect")
  );
}

function notRunningError(entry: AssistantEntry): Error {
  return new Error(
    `Could not connect to ${formatAssistantReference(entry)}. Is it running?\nTry: vellum wake ${JSON.stringify(entry.assistantId)}`,
  );
}

async function getAccessToken(entry: AssistantEntry): Promise<string> {
  const token = await resolveGuardianAccessToken(
    entry.runtimeUrl,
    entry.assistantId,
  );
  if (token) return token;
  try {
    const leased = await leaseGuardianToken(
      entry.runtimeUrl,
      entry.assistantId,
      entry.guardianBootstrapSecret,
    );
    return leased.accessToken;
  } catch (err) {
    throw isConnectionError(err) ? notRunningError(entry) : err;
  }
}

/**
 * Waits for a local assistant to accept requests. `failed` means its database
 * could not be updated: it stays up, but only for repairs such as a restore.
 */
async function waitUntilReady(
  entry: AssistantEntry,
): Promise<Extract<DaemonReadiness, "ready" | "failed">> {
  const { resources } = entry;
  if (!resources) {
    throw new Error(
      `${formatAssistantReference(entry)} is missing its resource configuration.`,
    );
  }
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const readiness = await waitForDaemonMigrationsReady(
      resources.gatewayPort,
      Date.now() + LIVENESS_INTERVAL_MS,
    );
    if (readiness === "ready" || readiness === "failed") return readiness;
    if (!isProcessAlive(getDaemonPidPath(resources)).alive) {
      throw new Error("the assistant stopped while it was starting.");
    }
    if (!isProcessAlive(getGatewayPidPath(resources)).alive) {
      throw new Error("its gateway stopped while it was starting.");
    }
  }
  throw new Error(
    `the assistant was still not ready after ${READY_TIMEOUT_MS / 60_000} minutes.`,
  );
}

/**
 * Runs `restoreFrom` on a backup that can be read as it is. An encrypted one is
 * opened into a temporary copy first, which holds the saved logins in plain
 * text, so it is deleted however the restore ends. Some steps end the process
 * themselves, which skips `finally`.
 */
async function withReadableBackup(
  fromPath: string,
  restoreFrom: (readablePath: string) => Promise<void>,
): Promise<void> {
  if (!isEncryptedBackup(fromPath)) return restoreFrom(fromPath);

  const ask = process.stdin.isTTY ? promptSecret : promptLine;
  const key = parseRecoveryKey(
    await ask("This backup is encrypted. Recovery key: "),
  );
  const dir = mkdtempSync(join(tmpdir(), "vellum-restore-"));
  const removeCopy = () => rmSync(dir, { recursive: true, force: true });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = () => process.exit(1);
  process.once("exit", removeCopy);
  for (const signal of signals) process.once(signal, onSignal);
  try {
    console.log("Opening the backup...");
    const readablePath = join(dir, "backup.vbundle");
    await decryptFile(fromPath, readablePath, key);
    await restoreFrom(readablePath);
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    process.off("exit", removeCopy);
    removeCopy();
  }
}

/** The import drops the current data for good, so it is never done by accident. */
async function confirmReplacement(
  entry: AssistantEntry,
  yes: boolean,
): Promise<boolean> {
  console.log(
    `This replaces the chats, memory, files, settings, contacts and permissions of ${formatAssistantReference(entry)} with the backup. They can't be brought back.`,
  );
  if (yes) return true;
  console.log(
    `To keep a copy, cancel and run: vellum backup ${JSON.stringify(entry.assistantId)}`,
  );
  if (!canPromptForConfirmation()) {
    throw new Error(
      "Refusing to replace an assistant's data without confirmation in a non-interactive terminal. Re-run with --yes to confirm.",
    );
  }
  return confirmAction("Press Enter to replace it, or Esc/q to cancel: ");
}

/** Starts a stopped assistant, so it can take a restore. */
async function ensureRunning(entry: AssistantEntry): Promise<AssistantEntry> {
  console.log(`Starting ${formatAssistantReference(entry)} if needed...`);
  try {
    const started = await startAssistant(entry.assistantId);
    if (!started.ok) throw new Error(started.error.trim());
    await waitUntilReady(entry);
  } catch (err) {
    throw new Error(
      `${formatAssistantReference(entry)} could not be started, so nothing was restored: ${err instanceof Error ? err.message : err}\nTo restore into a new assistant instead, use: vellum restore --new --from <path>`,
    );
  }
  // Starting can fill in missing keys on the saved entry.
  return findAssistantByName(entry.assistantId) ?? entry;
}

/** Restored data from an older version is only updated when the assistant starts. */
async function restartOnRestoredData(entry: AssistantEntry): Promise<void> {
  console.log("Restarting on the restored data...");
  const errors = await restartAssistant(entry.assistantId);
  const problem =
    errors.length > 0
      ? errors.join("\n")
      : await waitUntilReady(entry).then(
          (readiness) =>
            readiness === "failed"
              ? "its database could not be updated to this version."
              : undefined,
          (err: Error) => err.message,
        );
  if (problem) {
    throw new Error(
      `The backup was restored into ${formatAssistantReference(entry)}, but it did not come back up: ${problem}`,
    );
  }
}

async function restoreIntoNew(
  name: string | undefined,
  fromPath: string,
): Promise<void> {
  if (name) validateAssistantName(name);
  const assistantId = generateInstanceName("vellum", name);
  if (findAssistantByName(assistantId)) {
    throw new Error(
      `'${assistantId}' already exists. Choose another name, or leave it out to have one generated.`,
    );
  }

  let instanceDir: string | undefined;
  let previouslyActive: string | null = null;
  let entry: AssistantEntry | null = null;
  try {
    await hatchLocal(
      "vellum",
      assistantId,
      false,
      false,
      {},
      {},
      {
        setupProviderCredentials: false,
        onNewDir: (dir) => {
          instanceDir = dir;
          previouslyActive = getActiveAssistant();
        },
      },
    );
    entry = findAssistantByName(assistantId);
    if (!entry) throw new Error("The new assistant was not saved.");
    await waitUntilReady(entry);
    await restoreData(entry, fromPath, { dryRun: false });
  } catch (err) {
    // Nothing was created, so whatever has this name belongs to someone else.
    if (!instanceDir) throw err;
    console.error("The restore failed. Removing the new assistant...");
    if (entry) await stopLocalProcesses(entry.resources);
    removeAssistantEntry(assistantId);
    if (previouslyActive) setActiveAssistant(previouslyActive);
    deleteGuardianToken(assistantId);
    // Not `retire`: it archives by name, which could overwrite the archive of
    // an older assistant with the same one.
    rmSync(instanceDir, { recursive: true, force: true });
    throw err;
  }
  await restartOnRestoredData(entry);
  console.log(`✅ Restored into new assistant ${assistantId}.`);
}

interface PreflightFileEntry {
  path: string;
  action: string;
}

interface StructuredError {
  code: string;
  message: string;
  path?: string;
}

function formatErrors(errors: StructuredError[]): string {
  return errors
    .map((err) => `\n  - ${err.message}${err.path ? ` (${err.path})` : ""}`)
    .join("");
}

interface PreflightResponse {
  can_import: boolean;
  validation?: {
    is_valid: false;
    errors: StructuredError[];
  };
  files?: PreflightFileEntry[];
  summary?: {
    files_to_create: number;
    files_to_overwrite: number;
    files_unchanged: number;
    total_files: number;
  };
  conflicts?: StructuredError[];
}

interface ImportResponse {
  success: boolean;
  reason?: string;
  errors?: StructuredError[];
  message?: string;
  warnings?: string[];
  summary?: {
    total_files: number;
    files_created: number;
    files_overwritten: number;
    files_skipped: number;
    backups_created: number;
  };
}

export async function restore(): Promise<void> {
  const args = process.argv.slice(3);
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  assertOutsideShellGuard();

  const { name, fromPath, version, isNew, dryRun, yes } = parseArgs(args);
  if (!fromPath || (!name && !isNew)) {
    console.error(
      "Error: --from <path> and either <name> or --new are required.",
    );
    console.error("");
    printUsage();
    process.exit(1);
  }
  if (version && dryRun) {
    throw new Error("--dry-run can't be combined with --version.");
  }
  if (isNew && (version || dryRun)) {
    throw new Error("--new can't be combined with --version or --dry-run.");
  }
  if (!existsSync(fromPath)) {
    throw new Error(`File not found: ${fromPath}`);
  }

  if (isNew) {
    await withReadableBackup(fromPath, (path) => restoreIntoNew(name, path));
    return;
  }

  const lookup = lookupAssistantByIdentifier(name!);
  if (lookup.status !== "found") {
    throw new Error(
      `${formatAssistantLookupError(name!, lookup)}\nRun 'vellum ps' to see available assistants, or use --new to restore into a new one.`,
    );
  }
  const entry = lookup.entry;
  const cloud = cloudOf(entry);
  if (cloud === "apple-container") {
    throw new Error(
      `${formatAssistantReference(entry)} uses the Apple Containers runtime. Restore is not yet supported for this topology.`,
    );
  }
  if (version && cloud !== "docker") {
    throw new Error(
      "Restore with --version is only supported for Docker assistants.",
    );
  }

  await withReadableBackup(fromPath, async (path) => {
    if (!dryRun && !(await confirmReplacement(entry, yes))) {
      console.log("Restore cancelled.");
      process.exitCode = 1;
      return;
    }

    if (cloud !== "local" || dryRun) {
      await restoreData(entry, path, { version, dryRun });
      return;
    }
    const running = await ensureRunning(entry);
    await restoreData(running, path, { dryRun });
    await restartOnRestoredData(running);
    console.log(`✅ Restored ${formatAssistantReference(entry)}.`);
  });
}

async function restoreData(
  entry: AssistantEntry,
  fromPath: string,
  opts: { version?: string; dryRun: boolean },
): Promise<void> {
  const sizeMB = formatBundleSizeMb(bundleFileSizeBytes(fromPath));
  console.log(`Reading the backup (${sizeMB} MB)...`);
  const accessToken = await getAccessToken(entry);

  const staging = stagingTargetFromEntry(entry);
  const staged = staging && (await stageBundleForRestore(staging, fromPath));
  try {
    await importOrPreview({
      entry,
      ...opts,
      accessToken,
      stagedRelativePath: staged?.relativePath,
      bundleData: staged ? undefined : readFileSync(fromPath),
    });
  } finally {
    await staged?.cleanup();
  }
}

async function importOrPreview(opts: {
  entry: AssistantEntry;
  version?: string;
  dryRun: boolean;
  accessToken: string;
  stagedRelativePath: string | undefined;
  bundleData: Buffer | undefined;
}): Promise<void> {
  const { entry, version, dryRun, stagedRelativePath, bundleData } = opts;
  let accessToken = opts.accessToken;

  if (dryRun) {
    // Preflight check
    console.log("Running preflight analysis...\n");

    let response: Response;
    try {
      response = stagedRelativePath
        ? await preflightStagedBundle(
            entry.runtimeUrl,
            accessToken,
            stagedRelativePath,
          )
        : await loopbackSafeFetch(
            `${entry.runtimeUrl}/v1/migrations/import-preflight`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/octet-stream",
              },
              body: bundleData ? new Uint8Array(bundleData) : undefined,
              signal: AbortSignal.timeout(120_000),
            },
          );
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new Error("Preflight request timed out after 2 minutes.");
      }
      throw isConnectionError(err) ? notRunningError(entry) : err;
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Preflight check failed (${response.status}): ${body}`);
    }

    const result = (await response.json()) as PreflightResponse;

    if (!result.can_import) {
      throw new Error(
        `The backup can't be imported:${formatErrors([...(result.validation?.errors ?? []), ...(result.conflicts ?? [])])}`,
      );
    }

    // Print summary table
    const summary = result.summary ?? {
      files_to_create: 0,
      files_to_overwrite: 0,
      files_unchanged: 0,
      total_files: 0,
    };
    console.log("Preflight analysis:");
    console.log(`  Files to create:    ${summary.files_to_create}`);
    console.log(`  Files to overwrite: ${summary.files_to_overwrite}`);
    console.log(`  Files unchanged:    ${summary.files_unchanged}`);
    console.log(`  Total:              ${summary.total_files}`);
    console.log("");

    const conflicts = result.conflicts ?? [];
    console.log(
      `Conflicts: ${conflicts.length > 0 ? conflicts.map((c) => c.message).join(", ") : "none"}`,
    );

    // List individual files with their action
    if (result.files && result.files.length > 0) {
      console.log("");
      console.log("Files:");
      for (const file of result.files) {
        console.log(`  [${file.action}] ${file.path}`);
      }
    }
  } else {
    // Version rollback (when --version is specified)
    if (version) {
      console.log(`Rolling back to version ${version}...`);
      await performDockerRollback(entry, { targetVersion: version });
      console.log("");

      // Re-acquire auth token since containers were restarted during rollback
      accessToken = await getAccessToken(entry);
    }

    // Data import
    console.log("Importing backup data...\n");

    let result: ImportResponse;
    try {
      const response = stagedRelativePath
        ? await importStagedBundle(
            entry.runtimeUrl,
            accessToken,
            stagedRelativePath,
          )
        : await loopbackSafeFetch(`${entry.runtimeUrl}/v1/migrations/import`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/octet-stream",
            },
            body: bundleData ? new Uint8Array(bundleData) : undefined,
            signal: AbortSignal.timeout(120_000),
          });
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`Import failed (${response.status}): ${body}`);
      }
      result = (await response.json()) as ImportResponse;
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new Error("Import request timed out after 2 minutes.");
      }
      throw isConnectionError(err) ? notRunningError(entry) : err;
    }

    if (!result.success) {
      throw new Error(
        `Import failed: ${result.message ?? result.reason ?? "unknown reason"}${formatErrors(result.errors ?? [])}`,
      );
    }

    // Print import report
    const summary = result.summary ?? {
      total_files: 0,
      files_created: 0,
      files_overwritten: 0,
      files_skipped: 0,
      backups_created: 0,
    };
    console.log("Backup data imported.");
    console.log(`  Files created:     ${summary.files_created}`);
    console.log(`  Files overwritten: ${summary.files_overwritten}`);
    console.log(`  Files skipped:     ${summary.files_skipped}`);
    console.log(`  Backups created:   ${summary.backups_created}`);

    if (cloudOf(entry) !== "local") {
      console.log(
        "Restart the assistant so data from an older version is updated.",
      );
    }

    // Print warnings if any
    const warnings = result.warnings ?? [];
    if (warnings.length > 0) {
      console.log("");
      console.log("Warnings:");
      for (const warning of warnings) {
        console.log(`  ⚠️  ${warning}`);
      }
    }
  }
}
