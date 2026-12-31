/**
 * Encrypted backups in the owner's Google Drive.
 *
 * About once a month, the newest local backup is encrypted, uploaded, checked,
 * and the oldest ones beyond `KEEP` go to Drive's trash. Drive itself says when
 * the last upload was, so nothing about that is stored here.
 *
 * The Google sign-in stays in the daemon, which makes the signed-in requests.
 * Google answers a new upload with a one-time address, and the encrypted bytes
 * go from here straight to that.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { encryptFile } from "@vellumai/environments/backup-crypt";
import { z } from "zod";

import { mintOAuthProxyGrant } from "../auth/token-exchange.js";
import { fetchImpl, type FetchInit } from "../fetch.js";
import { getLogger } from "../logger.js";
import { getGatewaySecurityDir } from "../paths.js";
import { readBackupKey } from "./backup-key.js";
import type { SnapshotEntry } from "./list-snapshots.js";
import { formatBackupFilename, getBackupKeyPath } from "./paths.js";

const log = getLogger("drive-backup");

const UPLOAD_EVERY_MS = 30 * 24 * 60 * 60 * 1000;
const KEEP = 2;

const FOLDER_NAME = "Vellum backups";
const FOLDER_TYPE = "application/vnd.google-apps.folder";

/** Google takes multiples of 256 KiB. */
const CHUNK_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
/** Failures in a row before giving up, which rides out about 25 minutes offline. */
const MAX_FAILURES = 10;
const MAX_WAIT_MS = 5 * 60 * 1000;

const FileListSchema = z.object({
  files: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      createdTime: z.coerce.date(),
      size: z.coerce.number().optional(),
    }),
  ),
});
const CreatedSchema = z.object({ id: z.string() });
const UploadedSchema = z.object({
  size: z.coerce.number(),
  sha256Checksum: z.string(),
});
const GoogleErrorSchema = z.object({
  error: z.object({ message: z.string() }),
});

export type DriveFile = z.infer<typeof FileListSchema>["files"][number];

interface DriveDeps {
  /** Base URL of the assistant daemon (e.g. http://localhost:7821). */
  assistantRuntimeBaseUrl: string;
}

let uploading = false;
let progress: { sentBytes: number; totalBytes: number } | null = null;
let lastError: string | null = null;

/** The upload that is running, and why the last one failed. */
export function driveUploadState() {
  return { uploading, progress, lastError };
}

// ---------------------------------------------------------------------------
// On or off
// ---------------------------------------------------------------------------

/**
 * Next to the key rather than in the config, because a restore brings the
 * config back on a machine whose key nobody has saved yet.
 */
function switchPath(): string {
  return join(getGatewaySecurityDir(), "drive-backups-on");
}

export function driveBackupsOn(): boolean {
  return existsSync(switchPath());
}

export async function setDriveBackupsOn(on: boolean): Promise<void> {
  lastError = null;
  if (on) {
    await writeFile(switchPath(), "", { mode: 0o600 });
  } else {
    await rm(switchPath(), { force: true });
  }
}

// ---------------------------------------------------------------------------
// Drive requests
// ---------------------------------------------------------------------------

async function drive(
  { assistantRuntimeBaseUrl }: DriveDeps,
  path: string,
  query: Record<string, string>,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const response = await fetchImpl(
    `${assistantRuntimeBaseUrl}/v1/oauth/proxy/google${path}?${new URLSearchParams(query)}`,
    {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${mintOAuthProxyGrant("google")}`,
        "Content-Type": "application/json",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) throw await driveError(response);
  return response;
}

async function driveError(response: Response): Promise<Error> {
  const parsed = GoogleErrorSchema.safeParse(
    await response.json().catch(() => null),
  );
  return new Error(
    parsed.success
      ? parsed.data.error.message
      : `Google Drive answered with status ${response.status}`,
  );
}

/** What marks our files in Drive. Nothing without it is listed or touched. */
type Tag =
  | { vellumKind: "folder" }
  | { vellumKind: "backup"; vellumKey: string };

const FOLDER_TAG: Tag = { vellumKind: "folder" };

/**
 * Names the recovery key, so one Google account can hold the backups of several
 * assistants, and each only counts and trashes the ones its own key opens.
 */
function backupTag(key: Buffer): Tag {
  return {
    vellumKind: "backup",
    vellumKey: createHash("sha256").update(key).digest("hex").slice(0, 16),
  };
}

async function readKey(): Promise<Buffer> {
  const key = await readBackupKey(getBackupKeyPath());
  if (!key) throw new Error("The recovery key is missing on this computer");
  return key;
}

async function listTagged(deps: DriveDeps, tag: Tag): Promise<DriveFile[]> {
  const tags = Object.entries(tag).map(
    ([key, value]) => `appProperties has { key='${key}' and value='${value}' }`,
  );
  const response = await drive(deps, "/drive/v3/files", {
    q: [...tags, "trashed = false"].join(" and "),
    orderBy: "createdTime desc",
    fields: "files(id,name,createdTime,size)",
  });
  return FileListSchema.parse(await response.json()).files;
}

/** The backups in Drive that this assistant's key opens, newest first. */
export async function listDriveBackups(deps: DriveDeps): Promise<DriveFile[]> {
  return listTagged(deps, backupTag(await readKey()));
}

async function ensureFolder(deps: DriveDeps): Promise<string> {
  const [folder] = await listTagged(deps, FOLDER_TAG);
  if (folder) return folder.id;
  const response = await drive(
    deps,
    "/drive/v3/files",
    { fields: "id" },
    {
      method: "POST",
      body: {
        name: FOLDER_NAME,
        mimeType: FOLDER_TYPE,
        appProperties: FOLDER_TAG,
      },
    },
  );
  return CreatedSchema.parse(await response.json()).id;
}

async function moveToTrash(deps: DriveDeps, id: string): Promise<void> {
  await drive(
    deps,
    `/drive/v3/files/${id}`,
    { fields: "id" },
    { method: "PATCH", body: { trashed: true } },
  );
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/**
 * Send a file to an upload address and return the new file's id. After any
 * failure it asks Google how much arrived and goes on from there.
 */
async function sendFile(
  address: string,
  path: string,
  totalBytes: number,
): Promise<string> {
  const put = (init: FetchInit) =>
    fetchImpl(address, {
      ...init,
      method: "PUT",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      timeout: false,
    });

  let sentBytes = 0;
  let failures = 0;
  /** After a failure, ask how much arrived before sending more. */
  let unsure = false;
  while (driveBackupsOn()) {
    progress = { sentBytes, totalBytes };
    const end = Math.min(sentBytes + CHUNK_BYTES, totalBytes);
    const response = await put(
      unsure
        ? { headers: { "Content-Range": `bytes */${totalBytes}` } }
        : {
            headers: {
              "Content-Range": `bytes ${sentBytes}-${end - 1}/${totalBytes}`,
            },
            body: Bun.file(path).slice(sentBytes, end),
          },
    ).catch((err: unknown) => {
      log.warn({ err, sentBytes }, "Drive upload interrupted");
      return null;
    });

    if (response?.ok) return CreatedSchema.parse(await response.json()).id;
    if (response?.status === 308) {
      // "bytes=0-41" means 42 bytes arrived. Without the header, none did.
      const last = response.headers.get("range")?.split("-")[1];
      const arrived = last === undefined ? 0 : Number(last) + 1;
      const advanced = arrived > sentBytes;
      sentBytes = arrived;
      if (advanced) failures = 0;
      if (advanced || unsure) {
        unsure = false;
        continue;
      }
    } else if (
      response &&
      response.status < 500 &&
      ![408, 429].includes(response.status)
    ) {
      throw await driveError(response);
    }
    unsure = true;
    failures++;
    if (failures === MAX_FAILURES) {
      throw new Error("The connection to Google Drive kept dropping");
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(1000 * 2 ** failures, MAX_WAIT_MS)),
    );
  }
  throw new Error("Drive backups were turned off during the upload");
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function uploadBackup(
  deps: DriveDeps,
  snapshot: SnapshotEntry,
): Promise<void> {
  const key = await readKey();
  const folder = await ensureFolder(deps);
  const dir = await mkdtemp(join(tmpdir(), "vellum-drive-"));
  try {
    const name = formatBackupFilename(snapshot.createdAt, { encrypted: true });
    const path = join(dir, name);
    await encryptFile(snapshot.path, path, key);
    const { size } = await stat(path);

    const session = await drive(
      deps,
      "/upload/drive/v3/files",
      { uploadType: "resumable" },
      {
        method: "POST",
        body: {
          name,
          mimeType: "application/octet-stream",
          parents: [folder],
          appProperties: backupTag(key),
        },
      },
    );
    const address = session.headers.get("location");
    if (!address) throw new Error("Google Drive gave no upload address");

    const id = await sendFile(address, path, size);
    const response = await drive(deps, `/drive/v3/files/${id}`, {
      fields: "size,sha256Checksum",
    });
    const uploaded = UploadedSchema.parse(await response.json());
    if (
      uploaded.size !== size ||
      uploaded.sha256Checksum !== (await sha256(path))
    ) {
      await moveToTrash(deps, id);
      throw new Error("The backup arrived damaged in Google Drive");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

/**
 * Upload `snapshot` if Drive backups are on and Drive has no recent one. A
 * failed upload is tried again after the next local backup.
 */
export async function uploadDriveBackupIfDue(
  deps: DriveDeps,
  snapshot: SnapshotEntry,
): Promise<void> {
  if (uploading || !driveBackupsOn()) return;
  uploading = true;
  try {
    const [newest] = await listDriveBackups(deps);
    if (!newest || Date.now() - +newest.createdTime >= UPLOAD_EVERY_MS) {
      await uploadBackup(deps, snapshot);
      for (const old of (await listDriveBackups(deps)).slice(KEEP)) {
        await moveToTrash(deps, old.id);
      }
      log.info("Backup uploaded to Google Drive");
    }
    lastError = null;
  } catch (err) {
    log.error({ err }, "Drive backup failed");
    // Turning it off mid-upload ends the upload, which isn't a failure.
    if (driveBackupsOn()) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    uploading = false;
    progress = null;
  }
}
