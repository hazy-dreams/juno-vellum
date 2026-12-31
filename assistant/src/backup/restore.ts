/**
 * High-level helpers for restoring and verifying backup snapshots.
 *
 * Both take a plaintext `.vbundle`. An encrypted one is opened by
 * `vellum restore`, which asks its owner for the recovery key.
 *
 * Restore is a thin wrapper around `streamCommitImport` in
 * `runtime/migrations/vbundle-streaming-importer.ts`, which validates the
 * bundle, stages it beside the live files, closes the live SQLite singleton and
 * swaps the workspace. It reads the snapshot as a stream, so a multi-gigabyte
 * backup never has to fit in memory. The saved logins in the backup go back into
 * the credential store.
 */

import { open, readFile } from "node:fs/promises";

import {
  type CredentialImportSummary,
  importBundleCredentialsIntoCes,
} from "../runtime/migrations/bundle-credential-import.js";
import type { PathResolver } from "../runtime/migrations/vbundle-import-analyzer.js";
import { formatRuntimeCompatibilityMessage } from "../runtime/migrations/vbundle-import-policy.js";
import { streamCommitImport } from "../runtime/migrations/vbundle-streaming-importer.js";
import type { ManifestType } from "../runtime/migrations/vbundle-validator.js";
import { validateVBundle } from "../runtime/migrations/vbundle-validator.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

interface RestoreOptions {
  pathResolver: PathResolver;
  workspaceDir: string;
}

export interface RestoreResult {
  manifest: ManifestType;
  restoredFiles: number;
  /** Absent when the backup holds no saved logins. */
  credentialsImported?: CredentialImportSummary;
  /** Contacts and permissions, which the gateway takes out and restores. */
  gatewayData?: string;
}

export interface VerifyResult {
  valid: boolean;
  manifest?: ManifestType;
  error?: string;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Restore a plaintext backup snapshot into the workspace. */
export async function restoreFromSnapshot(
  snapshotPath: string,
  opts: RestoreOptions,
): Promise<RestoreResult> {
  // A missing file fails here, before the import touches anything.
  const source = (await open(snapshotPath)).createReadStream();
  let credentialsImported: CredentialImportSummary | undefined;
  const result = await streamCommitImport({
    source,
    ...opts,
    importCredentials: async (credentials) => {
      credentialsImported = await importBundleCredentialsIntoCes(credentials);
    },
  }).finally(() => source.destroy());

  if (!result.ok) {
    switch (result.reason) {
      case "validation_failed":
        throw new Error(
          `Snapshot failed validation: ${result.errors
            .map((e) => `${e.code}: ${e.message}`)
            .join("; ")}`,
        );
      case "version_incompatible":
        throw new Error(
          `Snapshot restore failed: ${formatRuntimeCompatibilityMessage(
            result.bundle_compat,
            result.runtime_version,
          )}`,
        );
      default:
        throw new Error(`Snapshot restore failed: ${result.message}`);
    }
  }

  return {
    manifest: result.report.manifest,
    restoredFiles: result.report.summary.total_files,
    ...(credentialsImported ? { credentialsImported } : {}),
    gatewayData: result.gatewayData,
  };
}

/** Verify a plaintext backup snapshot without restoring it. */
export async function verifySnapshot(
  snapshotPath: string,
): Promise<VerifyResult> {
  let fileData: Uint8Array;
  try {
    fileData = await readFile(snapshotPath);
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const validation = validateVBundle(fileData);
  if (!validation.is_valid || !validation.manifest) {
    const summary = validation.errors
      .map((e) => `${e.code}: ${e.message}`)
      .join("; ");
    return { valid: false, error: summary };
  }

  return { valid: true, manifest: validation.manifest };
}
