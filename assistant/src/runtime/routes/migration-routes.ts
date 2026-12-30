/**
 * Route handlers for migration endpoints.
 *
 * POST /v1/migrations/validate        — validate a .vbundle archive upload.
 * POST /v1/migrations/export          — generate and download a .vbundle archive.
 * POST /v1/migrations/import-preflight — dry-run import analysis of a .vbundle archive.
 * POST /v1/migrations/import          — commit a .vbundle archive import to disk.
 *
 * Accepts raw binary body (Content-Type: application/octet-stream),
 * multipart form data with a "file" field, or a JSON body of shape
 * `{ "path": "<staged>" }` (import and import-preflight). The path form
 * streams a file the CLI staged under `${workspace}/.restore-staging/`.
 * Returns structured validation results with is_valid flag and detailed
 * error descriptions.
 */

import { createReadStream, existsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";

import { z } from "zod";

import { invalidateConfigCache } from "../../config/loader.js";
import { resolvePlatformAssistantId } from "../../config/platform-identity.js";
import { trackDaemonActivity } from "../../daemon/activity-trail.js";
import { getAssistantName } from "../../daemon/identity-helpers.js";
import { runAsyncSqlite } from "../../persistence/db-async-query.js";
import { getDb, resetDb } from "../../persistence/db-connection.js";
import { validateMigrationState } from "../../persistence/migrations/validate-migration-state.js";
import { migrationSteps } from "../../persistence/steps.js";
import { credentialKey } from "../../security/credential-key.js";
import {
  bulkSetSecureKeysAsync,
  getSecureKeyAsync,
  getSecureKeyResultAsync,
  listSecureKeysAsync,
} from "../../security/secure-keys.js";
import {
  getCredentialMetadata,
  upsertCredentialMetadata,
} from "../../tools/credentials/metadata-store.js";
import { getLogger } from "../../util/logger.js";
import { getLogsDbPath } from "../../util/logs-db-path.js";
import { getMemoryDbPath } from "../../util/memory-db-path.js";
import {
  getDbPath,
  getWorkspaceDir,
  getWorkspaceHooksDir,
} from "../../util/platform.js";
import { getTelemetryDbPath } from "../../util/telemetry-db-path.js";
import { APP_VERSION } from "../../version.js";
import { DAEMON_INTERNAL_ASSISTANT_ID } from "../assistant-scope.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { getOriginMode } from "../migrations/origin-mode.js";
import {
  resolveStagedImportPath,
  StagedImportPathError,
} from "../migrations/staged-import-path.js";
import type {
  VBundleAssistantInfo,
  VBundleCompatibility,
  VBundleExportOptions,
  VBundleOriginInfo,
} from "../migrations/vbundle-builder.js";
import { streamExportVBundle } from "../migrations/vbundle-builder.js";
import {
  analyzeImport,
  DefaultPathResolver,
} from "../migrations/vbundle-import-analyzer.js";
import {
  evaluateRuntimeCompatibility,
  formatRuntimeCompatibilityMessage,
} from "../migrations/vbundle-import-policy.js";
import {
  commitImport,
  extractCredentialsFromBundle,
  type ImportCommitReport,
  type ImportCommitResult,
} from "../migrations/vbundle-importer.js";
import { streamCommitImport } from "../migrations/vbundle-streaming-importer.js";
import {
  readAndValidateManifest,
  StreamingValidationError,
} from "../migrations/vbundle-streaming-validator.js";
import { parseVBundleStream } from "../migrations/vbundle-tar-stream.js";
import { validateVBundle } from "../migrations/vbundle-validator.js";
import {
  BadRequestError,
  InternalError,
  RouteError,
  UnprocessableEntityError,
} from "./errors.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";
import { RouteResponse } from "./types.js";

/**
 * CES account prefix for platform-identity (`vellum:*`) credentials. Entries
 * with an account that starts with this string are filtered out of any
 * imported bundle so they don't overwrite the target's own Django-provisioned
 * platform identity (most notably `assistant_api_key`).
 *
 * Derived from `credentialKey("vellum", "")` so the prefix automatically
 * tracks the real CES account format — the literal string `"credential/vellum/"`.
 */
const PLATFORM_CREDENTIAL_PREFIX = credentialKey("vellum", "");

/**
 * Platform-identity fields that the managed runtime expects to see in CES.
 * On a managed assistant the platform provisions these after hatch (most via
 * `POST /v1/secrets`), including `platform_organization_id` and
 * `platform_user_id`, which it resolves from the hatching user and
 * organization. Those writes can race with the import: the CES write survives
 * (separate volume), but the metadata upsert may be clobbered by the in-place
 * clear / atomic swap. After every import we reconcile metadata.json against
 * CES so any field CES already holds a value for gets a matching metadata entry.
 */
const VELLUM_PLATFORM_IDENTITY_FIELDS = [
  "platform_base_url",
  "assistant_api_key",
  "platform_assistant_id",
  "platform_organization_id",
  "platform_user_id",
  "webhook_secret",
] as const;

/**
 * Idempotent post-import reconciliation: for each vellum:* field, if CES
 * has a value but metadata.json doesn't list it, upsert the entry. Pure
 * add-only — never deletes anything. Safe to run whether or not Django's
 * post-hatch provisioning has completed (missing CES values are skipped).
 *
 * Exported for direct unit-testing.
 */
export async function reconcileVellumMetadataFromCes(warningSink: {
  warnings: string[];
}): Promise<void> {
  for (const field of VELLUM_PLATFORM_IDENTITY_FIELDS) {
    try {
      const value = await getSecureKeyAsync(credentialKey("vellum", field));
      if (!value) {
        continue;
      }
      if (getCredentialMetadata("vellum", field)) {
        continue;
      }
      upsertCredentialMetadata("vellum", field, {});
      log.info(
        { field },
        "Reconciled vellum:* metadata entry from CES after import",
      );
    } catch (err) {
      warningSink.warnings.push(
        `Failed to reconcile vellum:${field} metadata: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

const log = getLogger("migration-routes");

/**
 * Copy each database into `dir` for an export, returning live path to copy.
 *
 * `VACUUM INTO` reads inside one transaction, so the copy is complete and
 * consistent while the assistant and its workers keep writing. It runs in a
 * sqlite3 subprocess where available, which keeps a multi-GB copy off the event
 * loop.
 */
async function snapshotDbsForExport(dir: string): Promise<Map<string, string>> {
  const snapshots = new Map<string, string>();
  for (const dbPath of [
    getDbPath(),
    getLogsDbPath(),
    getMemoryDbPath(),
    getTelemetryDbPath(),
  ]) {
    if (!existsSync(dbPath)) {
      continue;
    }
    const name = basename(dbPath);
    const snapshotPath = join(dir, name);
    const result = await runAsyncSqlite(
      `VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`,
      `export-snapshot:${name}`,
      { dbPath },
    );
    if (!result.ok) {
      throw new Error(`Could not copy ${name} for export: ${result.error}`);
    }
    snapshots.set(dbPath, snapshotPath);
  }
  return snapshots;
}

/**
 * Fields the export pipeline must populate on the v1 manifest.
 *
 * Kept apart from the handler so the values are computed in one place.
 */
interface ExportManifestInputs {
  assistant: VBundleAssistantInfo;
  origin: VBundleOriginInfo;
  compatibility: VBundleCompatibility;
  exportOptions: VBundleExportOptions;
}

/**
 * Resolve the `assistant.id` for an export.
 *
 * In-memory identity (validate rehydration or secret-routes). The schema
 * requires `id` to be non-empty, so we fall back to
 * `DAEMON_INTERNAL_ASSISTANT_ID` rather than the empty string.
 */
async function resolveAssistantId(): Promise<string> {
  const resolved = await resolvePlatformAssistantId();
  if (resolved) {
    return resolved;
  }
  return DAEMON_INTERNAL_ASSISTANT_ID;
}

/**
 * Decide the truthful `secrets_redacted` flag for an export.
 *
 * The export handler passes every collected credential through to the
 * builder unfiltered, so the bundle is NOT redacted whenever any
 * credentials made it in. Only flip to true when the credential list is
 * empty AND every credential read succeeded — i.e. there genuinely are
 * no secrets in the bundle.
 *
 * Two failure modes both force `false`:
 *   - `storeUnreachable`: the top-level `listSecureKeysAsync()` call
 *     failed, so we never even discovered which accounts exist.
 *   - `perAccountUnreachable`: the LIST call succeeded but one or more
 *     individual `getSecureKeyResultAsync(account)` reads returned
 *     `unreachable: true`. Those accounts were silently skipped from the
 *     `credentials` array, so a `credentialCount === 0` outcome could
 *     reflect "we couldn't read them" rather than "no secrets exist".
 *     Claiming a clean redaction in that case would be a lie.
 *
 * Managed-mode exports never reach this with credentials: the export
 * handler skips credential collection entirely when `origin.mode` is
 * "managed" (the validator's cross-field refine rejects a managed bundle
 * with `secrets_redacted: false`).
 */
export function computeSecretsRedacted(
  credentialCount: number,
  storeUnreachable: boolean,
  perAccountUnreachable: boolean,
): boolean {
  return credentialCount === 0 && !storeUnreachable && !perAccountUnreachable;
}

/**
 * Compute the v1 manifest inputs that aren't tied to per-call options.
 *
 * `walkDirectoryForMetadata` skips `embedding-models`, `data/qdrant`,
 * `signals`, and `deprecated` — `logs` is NOT in the skip list, so log
 * files end up in `manifest.contents`. Browser state and memory vectors
 * (qdrant) are skipped, so those flags are false.
 */
async function buildExportManifestInputs(): Promise<ExportManifestInputs> {
  const assistantId = await resolveAssistantId();
  const assistantName = getAssistantName() ?? "Assistant";
  const originMode = await getOriginMode();
  return {
    assistant: {
      id: assistantId,
      name: assistantName,
      runtime_version: APP_VERSION,
    },
    origin: {
      mode: originMode,
      hostname: hostname(),
    },
    compatibility: {
      min_runtime_version: APP_VERSION,
      max_runtime_version: null,
    },
    exportOptions: {
      include_logs: true,
      include_browser_state: false,
      include_memory_vectors: false,
    },
  };
}

/**
 * POST /v1/migrations/validate
 *
 * Validates a .vbundle archive. The file can be sent as:
 * - Raw binary body with Content-Type: application/octet-stream
 * - Multipart form data with a "file" field
 *
 * Returns:
 *   200: { is_valid: true, manifest: { ... } }
 *   200: { is_valid: false, errors: [{ code, message, path? }] }
 *   400: Standard error envelope for missing/empty body
 *   422: Standard error envelope for completely unparseable input
 */
export async function handleMigrationValidate({
  rawBody,
  headers,
}: RouteHandlerArgs) {
  const fileData = await extractFileData(rawBody, headers);

  try {
    const result = validateVBundle(fileData);

    return {
      is_valid: result.is_valid,
      errors: result.errors,
      ...(result.manifest ? { manifest: result.manifest } : {}),
    };
  } catch (err) {
    log.error({ err }, "Unexpected error during vbundle validation");
    throw new InternalError(
      err instanceof Error ? err.message : "Unexpected validation error",
    );
  }
}

/**
 * POST /v1/migrations/export
 *
 * Exports the assistant's real data as a .vbundle archive. The archive
 * contains the SQLite database (all conversations, messages, memory
 * segments, embeddings) and the config file.
 *
 * Accepts an optional JSON body:
 *   { "description": "Human-readable export description" }
 *
 * Returns:
 *   200: Binary .vbundle archive (Content-Type: application/octet-stream)
 *        with Content-Disposition header for download.
 *   500: Standard error envelope for unexpected failures.
 *
 * Auth: Requires settings.write scope. Allowed for actor, svc_gateway, svc_daemon, local.
 */
export async function handleMigrationExport(
  _args: RouteHandlerArgs,
): Promise<RouteResponse> {
  // The legacy `description` field is no longer carried on the v1
  // manifest. Older clients still POST it; we silently ignore it.
  let cleanup: (() => Promise<void>) | undefined;

  try {
    const manifestInputs = await buildExportManifestInputs();

    // Managed deployments never ship credentials in bundles — the manifest
    // schema forbids it (`secrets_redacted` must be true when `origin.mode`
    // is "managed"). Redact instead of emitting a bundle
    // the importer is guaranteed to reject.
    let credentials: Array<{ account: string; value: string }> = [];
    let secretsRedacted = true;
    if (manifestInputs.origin.mode !== "managed") {
      // Read all stored credentials to include in the export bundle
      const credentialList = await listSecureKeysAsync();
      credentials = [];
      // Track per-account read failures separately from the top-level LIST
      // failure. A single skipped account means we cannot truthfully claim
      // the bundle is fully redacted — we don't know what we missed.
      let perAccountUnreachable = false;
      if (credentialList.unreachable) {
        log.warn(
          "Credential store is unreachable — export will not include credentials",
        );
      } else {
        for (const account of credentialList.accounts) {
          const result = await getSecureKeyResultAsync(account);
          if (result.unreachable) {
            perAccountUnreachable = true;
            log.warn(
              { account },
              "Credential store unreachable when reading credential — skipping",
            );
          } else if (result.value != null) {
            credentials.push({ account, value: result.value });
          }
        }
      }
      secretsRedacted = computeSecretsRedacted(
        credentials.length,
        credentialList.unreachable,
        perAccountUnreachable,
      );
    }

    const result = await streamExportVBundle({
      workspaceDir: getWorkspaceDir(),
      ...manifestInputs,
      secretsRedacted,
      credentials,
      snapshotDatabases: snapshotDbsForExport,
    });

    cleanup = result.cleanup;
    const { tempPath, size, manifest } = result;

    const timestamp = manifest.created_at.replace(/[:.]/g, "-");
    const filename = `export-${timestamp}.vbundle`;

    const fileStream = createReadStream(tempPath);
    fileStream.on("close", () => {
      cleanup?.();
      cleanup = undefined;
    });

    const streamBody = Readable.toWeb(fileStream) as unknown as ReadableStream;

    return new RouteResponse(streamBody, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(size),
      // `schema_version` is now an integer; clients that parse this header
      // continue to work, but the value flips from "1.0" to "1".
      "X-Vbundle-Schema-Version": String(manifest.schema_version),
      // Header name preserved for cross-version client compat; populated
      // from the renamed manifest `checksum` field.
      "X-Vbundle-Manifest-Sha256": manifest.checksum,
      "X-Vbundle-Credentials-Included": String(credentials.length),
    });
  } catch (err) {
    await cleanup?.();
    log.error({ err }, "Failed to build export bundle");
    throw new InternalError(
      err instanceof Error ? err.message : "Unexpected export error",
    );
  }
}

/**
 * Extract file data from a request body, supporting both raw binary
 * and multipart form data uploads.
 *
 * Shared between validate and import-preflight handlers.
 */
async function extractFileData(
  rawBody: Uint8Array | undefined,
  headers: Record<string, string> | undefined,
): Promise<Uint8Array> {
  const contentType = headers?.["content-type"] ?? "";

  if (contentType.includes("multipart/form-data")) {
    if (!rawBody) {
      throw new BadRequestError("Request body is empty");
    }
    try {
      const syntheticReq = new Request("http://localhost", {
        method: "POST",
        headers: { "content-type": contentType },
        body: rawBody.buffer as ArrayBuffer,
      });
      const formData = await syntheticReq.formData();
      const file = formData.get("file");
      if (!file || !(file instanceof Blob)) {
        throw new BadRequestError('Multipart upload requires a "file" field');
      }
      return new Uint8Array(await file.arrayBuffer());
    } catch (err) {
      if (err instanceof BadRequestError) {
        throw err;
      }
      log.error({ err }, "Failed to parse multipart form data");
      throw new BadRequestError("Invalid multipart form data");
    }
  }

  // Raw binary body — already provided as rawBody by the adapter
  if (!rawBody || rawBody.length === 0) {
    throw new BadRequestError(
      "Request body is empty — a .vbundle file is required",
    );
  }
  return rawBody;
}

/**
 * POST /v1/migrations/import-preflight
 *
 * Dry-run import analysis. Accepts a .vbundle archive upload, validates it,
 * and returns a detailed report of what would change if the bundle were
 * actually imported — without modifying any data on disk.
 *
 * The file can be sent as:
 * - Raw binary body with Content-Type: application/octet-stream
 * - Multipart form data with a "file" field
 * - JSON body `{ "path": "<staged-relative-or-absolute>" }` pointing at a
 *   `.vbundle` the caller placed under `${workspace}/.restore-staging/`
 *
 * Returns:
 *   200: {
 *     can_import: boolean,
 *     summary: { total_files, files_to_create, files_to_overwrite, files_unchanged },
 *     files: [{ path, action, bundle_size, current_size, bundle_sha256, current_sha256 }],
 *     conflicts: [{ code, message, path? }],
 *     manifest: { ... }
 *   }
 *   200: { can_import: false, validation: { is_valid: false, errors: [...] } }
 *        (when the bundle itself is invalid)
 *   400: Standard error envelope for missing/empty body
 *   500: Standard error envelope for unexpected failures
 *
 * Auth: Requires settings.write scope. Allowed for actor, svc_gateway, svc_daemon, local.
 */
export async function handleMigrationImportPreflight({
  rawBody,
  headers,
  body,
}: RouteHandlerArgs) {
  const contentType = headers?.["content-type"] ?? "";
  if (contentType.includes("application/json")) {
    return handleMigrationPreflightFromPath(body);
  }

  const fileData = await extractFileData(rawBody, headers);

  try {
    const validationResult = validateVBundle(fileData);

    if (!validationResult.is_valid || !validationResult.manifest) {
      return {
        can_import: false,
        validation: {
          is_valid: false,
          errors: validationResult.errors,
        },
      };
    }

    const pathResolver = new DefaultPathResolver(
      getWorkspaceDir(),
      getWorkspaceHooksDir(),
    );

    return analyzeImport({
      manifest: validationResult.manifest,
      pathResolver,
    });
  } catch (err) {
    log.error({ err }, "Unexpected error during import preflight analysis");
    throw new InternalError(
      err instanceof Error ? err.message : "Unexpected import preflight error",
    );
  }
}

/**
 * POST /v1/migrations/import
 *
 * Commits a .vbundle archive import to disk. This is a destructive operation
 * that writes bundle files to their target locations, replacing existing data.
 *
 * The import process:
 * 1. Validates the bundle (validation before any state mutation)
 * 2. Extracts files from the archive
 * 3. Backs up existing files before overwriting
 * 4. Writes bundle files to disk
 * 5. Verifies post-write integrity (SHA-256 check)
 * 6. Returns a detailed report of what was imported
 *
 * The bundle can be supplied as:
 * - Raw binary body with Content-Type: application/octet-stream
 * - Multipart form data with a "file" field
 * - JSON body `{ "path": "<staged>" }` pointing at a `.vbundle` the
 *   caller placed under `${workspace}/.restore-staging/`. The daemon
 *   streams that file through `streamCommitImport`, so peak memory stays
 *   bounded by a single tar entry rather than bundle size.
 *
 * Returns:
 *   200: {
 *     success: true,
 *     summary: { total_files, files_created, files_overwritten, files_skipped, backups_created },
 *     files: [{ path, disk_path, action, size, sha256, backup_path }],
 *     manifest: { ... },
 *     warnings: [...]
 *   }
 *   200: { success: false, reason: "validation_failed", errors: [...] }
 *   400: Standard error envelope for missing/empty body or invalid staged path
 *   500: Standard error envelope for unexpected failures
 *
 * Auth: Requires settings.write scope. Allowed for actor, svc_gateway, svc_daemon, local.
 */
export async function handleMigrationImport(
  args: RouteHandlerArgs,
): Promise<unknown> {
  const { body, rawBody, headers } = args;
  // A JSON body names a staged local file to stream.
  const contentType = headers?.["content-type"] ?? "";
  if (contentType.includes("application/json")) {
    return handleMigrationImportFromPath(body);
  }

  const fileData = await extractFileData(rawBody, headers);

  try {
    // Validate the bundle before closing the DB to avoid an unnecessary
    // close/reopen cycle when the bundle is invalid. Pass the validated
    // manifest and entries to commitImport so it skips re-validation
    // (avoids holding two copies of decompressed data in memory).
    const validation = validateVBundle(fileData);
    if (!validation.is_valid) {
      return {
        success: false,
        reason: "validation_failed",
        errors: validation.errors,
      };
    }

    // Pre-check runtime-version compat before the DB close/reopen cycle.
    // commitImport runs the same gate as defense-in-depth for callers that
    // don't pre-check; we run it here too so an incompatible bundle short-
    // circuits before resetDb().
    const compatResult = evaluateRuntimeCompatibility(
      validation.manifest!.compatibility,
      APP_VERSION,
    );
    if (!compatResult.ok) {
      throwImportCommitFailure({
        ok: false,
        reason: "version_incompatible",
        bundle_compat: compatResult.bundle_compat,
        runtime_version: compatResult.runtime_version,
      });
    }

    const pathResolver = new DefaultPathResolver(
      getWorkspaceDir(),
      getWorkspaceHooksDir(),
    );

    // Close the live SQLite connection before overwriting assistant.db on disk.
    // The singleton will be lazily reopened on the next getDb() call.
    resetDb();

    const result = commitImport({
      archiveData: fileData,
      pathResolver,
      preValidatedManifest: validation.manifest,
      preValidatedEntries: validation.entries,
      workspaceDir: getWorkspaceDir(),
    });

    if (!result.ok) {
      throwImportCommitFailure(result);
    }

    // Import credentials from the bundle into CES (non-blocking — failures
    // are logged as warnings but do not fail the overall import).
    let credentialsImported: CredentialImportSummary | undefined;

    if (validation.entries) {
      const bundleCredentials = extractCredentialsFromBundle(
        validation.entries,
        validation.manifest!,
      );
      credentialsImported = await importBundleCredentialsIntoCes(
        bundleCredentials,
        result.report,
      );
    }

    // Reconcile vellum:* metadata against CES so the gateway's
    // readServiceCredentials can still find platform identity values even
    // if Django's post-hatch provisioning raced with the import.
    await reconcileVellumMetadataFromCes(result.report);

    // Invalidate in-process config cache so imported settings.json takes effect
    invalidateConfigCache();

    // Check whether the imported database contains migration checkpoints from
    // a newer version. This is non-blocking — the import has already
    // succeeded — but we surface a warning so the caller knows some data may
    // not be fully compatible with this daemon's schema.
    appendNewerMigrationWarningsIfAny(result.report);

    return importCommitSuccessResult(result.report, credentialsImported);
  } catch (err) {
    // Preserve typed RouteError instances (e.g. UnprocessableEntityError for
    // version_incompatible, BadRequestError for validation_failed) — only
    // wrap genuinely unexpected errors as 500 InternalError.
    if (err instanceof RouteError) {
      throw err;
    }
    log.error({ err }, "Unexpected error during import commit");
    throw new InternalError(
      err instanceof Error ? err.message : "Unexpected import error",
    );
  }
}

const MigrationImportPathBody = z.object({ path: z.string().min(1) });

async function handleMigrationImportFromPath(
  body: Record<string, unknown> | undefined,
): Promise<unknown> {
  const parsed = MigrationImportPathBody.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      "Request body must be { path: string } with a non-empty path",
    );
  }

  let resolvedPath: string;
  try {
    resolvedPath = resolveStagedImportPath(parsed.data.path, getWorkspaceDir());
  } catch (err) {
    if (err instanceof StagedImportPathError) {
      throw new BadRequestError(err.message);
    }
    throw err;
  }

  const source = createReadStream(resolvedPath);
  const pathResolver = new DefaultPathResolver(
    getWorkspaceDir(),
    getWorkspaceHooksDir(),
  );
  let credentialsImported: CredentialImportSummary | undefined;
  const credentialImportWarningSink: CredentialWarningSink = { warnings: [] };

  try {
    const result = await streamCommitImport({
      source,
      pathResolver,
      workspaceDir: getWorkspaceDir(),
      importCredentials: async (bundleCredentials) => {
        credentialsImported = await importBundleCredentialsIntoCes(
          bundleCredentials,
          credentialImportWarningSink,
        );
      },
    });

    if (!result.ok) {
      throwImportCommitFailure(result);
    }

    if (credentialImportWarningSink.warnings.length > 0) {
      result.report.warnings.push(...credentialImportWarningSink.warnings);
    }

    await reconcileVellumMetadataFromCes(result.report);
    appendNewerMigrationWarningsIfAny(result.report);
    return importCommitSuccessResult(result.report, credentialsImported);
  } catch (err) {
    if (err instanceof RouteError) {
      throw err;
    }
    log.error({ err }, "Unexpected error during staged-path import");
    throw new InternalError(
      err instanceof Error ? err.message : "Unexpected import error",
    );
  } finally {
    source.destroy();
  }
}

async function handleMigrationPreflightFromPath(
  body: Record<string, unknown> | undefined,
): Promise<unknown> {
  const parsed = MigrationImportPathBody.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      "Request body must be { path: string } with a non-empty path",
    );
  }

  let resolvedPath: string;
  try {
    resolvedPath = resolveStagedImportPath(parsed.data.path, getWorkspaceDir());
  } catch (err) {
    if (err instanceof StagedImportPathError) {
      throw new BadRequestError(err.message);
    }
    throw err;
  }

  const source = createReadStream(resolvedPath);
  try {
    const entries = parseVBundleStream(source);
    const first = await entries.next();
    if (first.done) {
      return {
        can_import: false,
        validation: {
          is_valid: false as const,
          errors: [
            {
              code: "empty_archive",
              message: "Bundle archive is empty",
            },
          ],
        },
      };
    }

    let manifest;
    try {
      ({ manifest } = await readAndValidateManifest(first.value));
    } catch (err) {
      if (err instanceof StreamingValidationError) {
        return {
          can_import: false,
          validation: {
            is_valid: false as const,
            errors: [
              {
                code: err.code,
                message: err.message,
                ...(err.archivePath !== undefined && { path: err.archivePath }),
              },
            ],
          },
        };
      }
      throw err;
    }

    for await (const entry of entries) {
      entry.body.resume();
    }

    const pathResolver = new DefaultPathResolver(
      getWorkspaceDir(),
      getWorkspaceHooksDir(),
    );
    return analyzeImport({ manifest, pathResolver });
  } catch (err) {
    if (err instanceof RouteError) {
      throw err;
    }
    log.error({ err }, "Unexpected error during staged-path preflight");
    throw new InternalError(
      err instanceof Error ? err.message : "Unexpected import preflight error",
    );
  } finally {
    source.destroy();
  }
}

interface CredentialImportSummary {
  total: number;
  succeeded: number;
  failed: number;
  failedAccounts: string[];
  skippedPlatform: number;
}

/**
 * Minimal surface the credential-import helper needs to stash warnings —
 * either a full `ImportCommitReport` (raw-bytes path, after commitImport
 * returns) or an ephemeral per-request collector (streaming path, where the
 * report doesn't exist yet when the callback fires).
 */
interface CredentialWarningSink {
  warnings: string[];
}

/**
 * Filter platform-identity (vellum:*) credentials out of the bundle, push
 * user credentials into CES via `bulkSetSecureKeysAsync`, and return a
 * structured summary. Never throws — CES failures become report warnings.
 */
async function importBundleCredentialsIntoCes(
  bundleCredentials: Array<{ account: string; value: string }>,
  warningSink: CredentialWarningSink,
): Promise<CredentialImportSummary | undefined> {
  // Filter out platform-identity credentials (vellum:*) — these are
  // environment-specific and must not overwrite the target's own identity.
  const userCredentials = bundleCredentials.filter(
    (c) => !c.account.startsWith(PLATFORM_CREDENTIAL_PREFIX),
  );
  const skippedPlatform = bundleCredentials.length - userCredentials.length;
  if (skippedPlatform > 0) {
    log.info(`Skipped ${skippedPlatform} platform credential(s) from import`);
  }

  if (userCredentials.length === 0) {
    if (skippedPlatform > 0) {
      // All credentials in the bundle were platform credentials — report
      // the skip count even though nothing was sent to CES.
      return {
        total: 0,
        succeeded: 0,
        failed: 0,
        failedAccounts: [],
        skippedPlatform,
      };
    }
    return undefined;
  }

  try {
    const credResults = await bulkSetSecureKeysAsync(userCredentials);
    const failedResults = credResults.filter((r) => !r.ok);
    if (failedResults.length > 0) {
      log.warn(
        { failed: failedResults.map((f) => f.account) },
        "Some credentials failed to import",
      );
    }
    log.info(
      { total: userCredentials.length, failed: failedResults.length },
      "Credential import complete",
    );
    const succeeded = userCredentials.length - failedResults.length;
    if (failedResults.length > 0) {
      warningSink.warnings.push(
        `Imported ${succeeded} credential(s), ${failedResults.length} failed`,
      );
    }
    return {
      total: userCredentials.length,
      succeeded,
      failed: failedResults.length,
      failedAccounts: failedResults.map((f) => f.account),
      skippedPlatform,
    };
  } catch (err) {
    log.warn({ err }, "Credential import failed entirely");
    warningSink.warnings.push(
      `Credential import failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      total: userCredentials.length,
      succeeded: 0,
      failed: userCredentials.length,
      failedAccounts: userCredentials.map((c) => c.account),
      skippedPlatform,
    };
  }
}

/**
 * Append a warning to `report` when the newly-imported database contains
 * migration checkpoints from a daemon version newer than this one. Silent
 * on any validation error — the import has already succeeded.
 *
 * Gated on the report's own file counts: if the import didn't create or
 * overwrite any workspace files (no-swap success — e.g. credentials-only
 * bundle, all-skipped legacy bundle), the live DB is unchanged and any
 * "newer migrations" detected there came from the existing workspace,
 * NOT from the imported bundle. Attributing them to the bundle would be a
 * false positive, so skip the check entirely in that case.
 */
function appendNewerMigrationWarningsIfAny(report: ImportCommitReport): void {
  if (report.summary.files_created + report.summary.files_overwritten === 0) {
    return;
  }
  try {
    const migrationValidation = validateMigrationState(getDb(), migrationSteps);
    if (migrationValidation.unknownCheckpoints.length > 0) {
      report.warnings.push(
        `Imported data contains ${migrationValidation.unknownCheckpoints.length} migration(s) from a newer version. Some data may not be fully compatible.`,
      );
    }
  } catch {
    // Don't fail the import if validation itself errors
  }
}

/**
 * Build a success result from an ImportCommitReport.
 */
function importCommitSuccessResult(
  report: ImportCommitReport,
  credentialsImported: CredentialImportSummary | undefined,
): unknown {
  return {
    ...report,
    ...(credentialsImported ? { credentialsImported } : {}),
  };
}

/**
 * Map an `ImportCommitResult` failure to a thrown error or a plain-object
 * error body. Status codes and body shapes are part of the public contract
 * and must remain stable.
 */
function throwImportCommitFailure(
  result: Extract<ImportCommitResult, { ok: false }>,
): never {
  if (result.reason === "validation_failed") {
    // Validation failure uses 400 — structured body with error details
    throw new BadRequestError(
      JSON.stringify({
        success: false,
        reason: "validation_failed",
        errors: result.errors,
      }),
    );
  }

  if (result.reason === "extraction_failed") {
    throw new InternalError(result.message);
  }

  if (result.reason === "version_incompatible") {
    // Returned by commitImport / streamCommitImport when the runtime falls
    // outside the bundle's compat range. The platform-side gate is the
    // primary check; this catches legacy bundles whose ExportJob row
    // predates PR #5470 (compat columns NULL → platform gate skipped).
    //
    // 422 (not 500) — the bundle is structurally valid but cannot be
    // imported on this runtime; the caller can act on it (upgrade the
    // runtime, choose a different bundle). Body mirrors the platform's
    // PR #5470 response shape.
    throw new UnprocessableEntityError(
      formatRuntimeCompatibilityMessage(
        result.bundle_compat,
        result.runtime_version,
      ),
      {
        reason: "version_incompatible" as const,
        bundle_compat: result.bundle_compat,
        runtime_version: result.runtime_version,
      },
    );
  }

  // write_failed
  throw new InternalError(result.message);
}

// ---------------------------------------------------------------------------
// Route definitions
// ---------------------------------------------------------------------------

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "migrations_validate_post",
    endpoint: "migrations/validate",
    method: "POST",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Validate a .vbundle archive",
    description:
      "Upload a .vbundle archive for validation. Accepts raw binary or multipart form data.",
    tags: ["migrations"],
    responseBody: z.object({
      is_valid: z.boolean(),
      errors: z.array(z.unknown()),
      manifest: z.object({}).passthrough(),
    }),
    handler: handleMigrationValidate,
  },
  {
    operationId: "migrations_export_post",
    endpoint: "migrations/export",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Export a .vbundle archive",
    description:
      "Generate and download a .vbundle archive of the assistant's data. Optional JSON body for metadata.",
    tags: ["migrations"],
    requestBody: z.object({
      description: z.string().describe("Human-readable export description"),
    }),
    handler: handleMigrationExport,
  },
  {
    operationId: "migrations_importpreflight_post",
    endpoint: "migrations/import-preflight",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Dry-run import analysis",
    description:
      "Validate a .vbundle archive and return a report of what would change on import without modifying data. Accepts raw bytes, multipart form data, or JSON `{ path }` pointing at a file staged under the workspace `.restore-staging` directory.",
    tags: ["migrations"],
    requestBody: z.object({
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Workspace-relative or absolute path to a staged .vbundle under .restore-staging (JSON body path only).",
        ),
    }),
    responseBody: z.object({
      can_import: z.boolean(),
      summary: z.object({}).passthrough(),
      files: z.array(z.unknown()),
      conflicts: z.array(z.unknown()),
      manifest: z.object({}).passthrough(),
    }),
    handler: handleMigrationImportPreflight,
  },
  {
    operationId: "migrations_import_post",
    endpoint: "migrations/import",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Import a .vbundle archive",
    description:
      "Commit a .vbundle archive import to disk — destructive. Accepts the bundle as raw bytes (application/octet-stream), multipart/form-data, or a JSON body with `{ path }` pointing at a file staged under the workspace `.restore-staging` directory.",
    tags: ["migrations"],
    requestBody: z.object({
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Workspace-relative or absolute path to a staged .vbundle under .restore-staging (JSON body path only).",
        ),
    }),
    responseBody: z.object({
      success: z.boolean(),
      summary: z.object({}).passthrough(),
      files: z.array(z.unknown()),
      manifest: z.object({}).passthrough(),
      warnings: z.array(z.unknown()),
    }),
    handler: (args) =>
      trackDaemonActivity({ kind: "vbundle_import" }, () =>
        handleMigrationImport(args),
      ),
  },
];
