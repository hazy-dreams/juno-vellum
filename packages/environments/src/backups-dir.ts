import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * Where the `vellum` CLI keeps the backups it makes, including the one before
 * each upgrade. The assistant's shell guard makes this folder read-only.
 */
export function getBackupsDir(): string {
  const dataHome =
    process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(dataHome, "vellum", "backups");
}

/**
 * The id of the assistant that a local assistant's processes make backups for.
 * The `vellum` CLI sets it when it starts them. It is unset in a container,
 * where the backup folder belongs to one assistant already.
 */
export const BACKUP_OWNER_ENV = "VELLUM_BACKUP_OWNER";

/**
 * Where this assistant keeps its own automatic backups inside `dir`, a folder
 * that every assistant on the machine may share. The folder's name says whose
 * backups they are, and keeps each assistant's retention to its own files.
 */
export function getOwnBackupsDir(dir: string): string {
  const owner = process.env[BACKUP_OWNER_ENV]?.trim();
  return owner ? join(dir, owner) : dir;
}

/**
 * This assistant's automatic backups in `dir`, newest first. Includes the ones
 * directly in `dir`, which don't say whose they are, so nobody prunes them.
 */
export async function listOwnBackups<T extends { createdAt: Date }>(
  dir: string,
  listDir: (dir: string) => Promise<T[]>,
): Promise<T[]> {
  const pools = await Promise.all(
    [...new Set([getOwnBackupsDir(dir), dir])].map((pool) => listDir(pool)),
  );
  return pools
    .flat()
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/**
 * Matches a backup's filename: `.vbundle`, and what follows it on an encrypted
 * or half-written one. The macOS sandbox reads this too, so it uses only syntax
 * both understand, which leaves out a case-insensitive flag.
 */
export const BACKUP_FILE_PATTERN = String.raw`\.[vV][bB][uU][nN][dD][lL][eE](\.[^/\\]*)?$`;

const BACKUP_FILE_RE = new RegExp(BACKUP_FILE_PATTERN);
const BACKUP_KEY_NAMES = new Set([".backup.key", "backup.key"]);

/**
 * Whether a path names a backup, which holds the saved logins in plain text, or
 * the key to an encrypted one. The assistant's file tools open neither. A link
 * can carry any name, so check the path it leads to as well.
 */
export function isBackupOrKey(path: string): boolean {
  return BACKUP_FILE_RE.test(path) || BACKUP_KEY_NAMES.has(basename(path));
}

/** What a CLI backup was made for. `manual` is `vellum backup`. */
export const CLI_BACKUP_KINDS = ["pre-upgrade", "manual"] as const;
export type CliBackupKind = (typeof CLI_BACKUP_KINDS)[number];

const CLI_BACKUP_SUFFIX_RE =
  /^(?:-(pre-upgrade))?-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.vbundle$/;

/**
 * Read the kind and creation time from a backup filename the CLI wrote for
 * exactly `assistantId`: `<assistantId>[-<kind>]-<timestamp>.vbundle`. Returns
 * null for any other file, including the backups of an assistant whose id only
 * starts with this one (`alpha` and `alpha-prod`).
 */
export function parseCliBackupFilename(
  assistantId: string,
  filename: string,
): { kind: CliBackupKind; createdAt: Date } | null {
  if (!filename.startsWith(assistantId)) {
    return null;
  }
  const match = CLI_BACKUP_SUFFIX_RE.exec(filename.slice(assistantId.length));
  if (!match) {
    return null;
  }
  const [, kind, date, hour, minute, second, millis] = match;
  const createdAt = new Date(`${date}T${hour}:${minute}:${second}.${millis}Z`);
  if (Number.isNaN(createdAt.getTime())) {
    return null;
  }
  return { kind: (kind as CliBackupKind | undefined) ?? "manual", createdAt };
}
