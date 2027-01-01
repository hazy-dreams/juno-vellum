/**
 * Encrypted backups in the owner's Google Drive.
 *
 * Every 30 days, the newest local backup is encrypted, uploaded, checked,
 * and the oldest ones beyond `KEEP` go to Drive's trash. Drive itself says when
 * the last upload was, so nothing about that is stored here.
 *
 * The Google sign-in stays in the daemon, which makes the signed-in requests.
 * Google answers a new upload with a one-time address, and the encrypted bytes
 * go from here straight to that.
 */

import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { encryptFile } from "@vellumai/environments/backup-crypt";
import { z } from "zod";

import {
  mintOAuthProxyGrant,
  mintServiceToken,
} from "../auth/token-exchange.js";
import { fetchImpl, type FetchInit } from "../fetch.js";
import { getLogger } from "../logger.js";
import { getGatewaySecurityDir } from "../paths.js";
import { fetchAssistant } from "../runtime/assistant-line.js";
import { readBackupKey } from "./backup-key.js";
import type { SnapshotEntry } from "./list-snapshots.js";
import { formatBackupFilename, getBackupKeyPath } from "./paths.js";

const log = getLogger("drive-backup");

/**
 * Every 30 days. Checked after each daily backup, and those drift by minutes,
 * so half a day less keeps the upload from slipping to day 31.
 */
const UPLOAD_EVERY_MS = 29.5 * 24 * 60 * 60 * 1000;
const KEEP = 2;

const SHARED_FOLDER_NAME = "Vellum backups";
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
const IdentitySchema = z.object({ name: z.string().min(1) });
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
  /** Stops an upload when the switch changes. */
  signal?: AbortSignal;
}

let running: { done: Promise<void>; stop: AbortController } | null = null;
let progress: { sentBytes: number; totalBytes: number } | null = null;
let lastError: string | null = null;

/** The upload that is running, and why the last one failed. */
export function driveUploadState() {
  return { uploading: running !== null, progress, lastError };
}

// ---------------------------------------------------------------------------
// On or off
// ---------------------------------------------------------------------------

/**
 * Next to the key rather than in the config, because a restore brings the
 * config back on a machine whose key nobody has saved yet. Holds the Google
 * account the backups go to, so connecting another one changes nothing.
 */
function switchPath(): string {
  return join(getGatewaySecurityDir(), "drive-backups-on");
}

export function driveBackupsOn(): boolean {
  return existsSync(switchPath());
}

/** Null when off, or when the connection has no account name. */
export function driveBackupsAccount(): string | null {
  return driveBackupsOn() ? readFileSync(switchPath(), "utf8") || null : null;
}

export async function turnOnDriveBackups(account?: string): Promise<void> {
  await stopUpload();
  writeFileSync(switchPath(), account ?? "", { mode: 0o600 });
}

export async function turnOffDriveBackups(): Promise<void> {
  await stopUpload();
  rmSync(switchPath(), { force: true });
}

/** Before the switch changes, so an upload never moves to another account. */
async function stopUpload(): Promise<void> {
  running?.stop.abort();
  await running?.done;
  lastError = null;
}

// ---------------------------------------------------------------------------
// Drive requests
// ---------------------------------------------------------------------------

function requestSignal({ signal }: DriveDeps): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function drive(
  deps: DriveDeps,
  path: string,
  query: Record<string, string>,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const account = driveBackupsAccount();
  const connection = account
    ? `google@${encodeURIComponent(account)}`
    : "google";
  const response = await fetchAssistant(
    `${deps.assistantRuntimeBaseUrl}/v1/oauth/proxy/${connection}${path}?${new URLSearchParams(query)}`,
    {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${mintOAuthProxyGrant(connection)}`,
        "Content-Type": "application/json",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: requestSignal(deps),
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

/** An `upload` becomes a `backup` once it is known to have arrived whole. */
type OwnKind = "folder" | "upload" | "backup";

/** What marks our files in Drive. Nothing without it is listed or touched. */
type Tag =
  | { vellumKind: "shared-folder" }
  | { vellumKind: OwnKind; vellumKey: string };

/**
 * Names the recovery key, so one Google account can hold the backups of several
 * assistants, and each only counts and trashes the ones its own key opens.
 */
function ownTag(kind: OwnKind, key: Buffer): Tag {
  return {
    vellumKind: kind,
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
  return listTagged(deps, ownTag("backup", await readKey()));
}

async function findFolder(
  deps: DriveDeps,
  tag: Tag,
): Promise<string | undefined> {
  const [folder] = await listTagged(deps, tag);
  return folder?.id;
}

async function createFolder(
  deps: DriveDeps,
  tag: Tag,
  name: string,
  parent?: string,
): Promise<string> {
  const response = await drive(
    deps,
    "/drive/v3/files",
    { fields: "id" },
    {
      method: "POST",
      body: {
        name,
        mimeType: FOLDER_TYPE,
        parents: parent && [parent],
        appProperties: tag,
      },
    },
  );
  return CreatedSchema.parse(await response.json()).id;
}

async function readAssistantName(deps: DriveDeps): Promise<string> {
  const response = await fetchAssistant(
    `${deps.assistantRuntimeBaseUrl}/v1/identity`,
    {
      headers: { Authorization: `Bearer ${mintServiceToken()}` },
      signal: requestSignal(deps),
    },
  );
  const identity = IdentitySchema.safeParse(
    await response.json().catch(() => null),
  );
  return identity.success ? identity.data.name : "Unnamed assistant";
}

/** This assistant's folder, such as "Vellum backups / Ada". */
async function ensureOwnFolder(deps: DriveDeps, key: Buffer): Promise<string> {
  const own = ownTag("folder", key);
  const existing = await findFolder(deps, own);
  if (existing) return existing;

  const shared: Tag = { vellumKind: "shared-folder" };
  const parent =
    (await findFolder(deps, shared)) ??
    (await createFolder(deps, shared, SHARED_FOLDER_NAME));
  return createFolder(deps, own, await readAssistantName(deps), parent);
}

async function updateFile(
  deps: DriveDeps,
  id: string,
  body: { trashed: true } | { appProperties: Tag },
): Promise<void> {
  await drive(
    deps,
    `/drive/v3/files/${id}`,
    { fields: "id" },
    { method: "PATCH", body },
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
  deps: DriveDeps,
  address: string,
  path: string,
  totalBytes: number,
): Promise<string> {
  const put = (init: FetchInit) =>
    fetchImpl(address, {
      ...init,
      method: "PUT",
      redirect: "manual",
      signal: requestSignal(deps),
      timeout: false,
    });

  let sentBytes = 0;
  let failures = 0;
  /** After a failure, ask how much arrived before sending more. */
  let unsure = false;
  while (true) {
    deps.signal?.throwIfAborted();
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
    await sleep(Math.min(1000 * 2 ** failures, MAX_WAIT_MS), undefined, {
      signal: deps.signal,
    });
  }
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
  for (const leftover of await listTagged(deps, ownTag("upload", key))) {
    await updateFile(deps, leftover.id, { trashed: true });
  }
  const folder = await ensureOwnFolder(deps, key);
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
          appProperties: ownTag("upload", key),
        },
      },
    );
    const address = session.headers.get("location");
    if (!address) throw new Error("Google Drive gave no upload address");

    const id = await sendFile(deps, address, path, size);
    const response = await drive(deps, `/drive/v3/files/${id}`, {
      fields: "size,sha256Checksum",
    });
    const uploaded = UploadedSchema.parse(await response.json());
    if (
      uploaded.size !== size ||
      uploaded.sha256Checksum !== (await sha256(path))
    ) {
      throw new Error("The backup arrived damaged in Google Drive");
    }
    await updateFile(deps, id, { appProperties: ownTag("backup", key) });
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
  if (running || !driveBackupsOn()) return;
  const stop = new AbortController();
  const run = async () => {
    try {
      await uploadIfDue({ ...deps, signal: stop.signal }, snapshot);
      lastError = null;
    } catch (err) {
      if (stop.signal.aborted) return;
      log.error({ err }, "Drive backup failed");
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      running = null;
      progress = null;
    }
  };
  running = { done: run(), stop };
  await running.done;
}

async function uploadIfDue(
  deps: DriveDeps,
  snapshot: SnapshotEntry,
): Promise<void> {
  const [newest] = await listDriveBackups(deps);
  if (newest && Date.now() - +newest.createdTime < UPLOAD_EVERY_MS) return;
  await uploadBackup(deps, snapshot);
  for (const old of (await listDriveBackups(deps)).slice(KEEP)) {
    await updateFile(deps, old.id, { trashed: true });
  }
  log.info("Backup uploaded to Google Drive");
}
