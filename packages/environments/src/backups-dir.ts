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

/** Where assistants keep the backups they make on their own, by default. */
export function getDefaultBackupRootDir(): string {
  return join(homedir(), ".vellum", "backups");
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

/** Whether a backup needs its recovery key before it can be restored. */
export function isEncryptedBackup(path: string): boolean {
  return path.endsWith(".vbundle.enc");
}

// Matches `backup-YYYYMMDD-HHMMSS` with an optional `-SSS` milliseconds
// segment (legacy backups written before ms precision was added omit it) and
// an optional `-<hex>` collision suffix that `writeLocalSnapshot` appends when
// the canonical name is already taken. Followed by `.vbundle` or
// `.vbundle.enc`. Kept as a module-level constant so repeated parsing doesn't
// rebuild the RegExp.
const BACKUP_FILENAME_RE =
  /^backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d{3})(?:-[0-9a-f]+)?)?\.vbundle(?:\.enc)?$/;

/**
 * Parses the filename of an automatic backup (with either `.vbundle` or
 * `.vbundle.enc` suffix) and returns the encoded UTC timestamp.
 * Accepts legacy filenames without the `-SSS` milliseconds segment (treated
 * as `.000`). Returns `null` when the filename doesn't match the expected
 * pattern, when a component is out of range, or when the parsed date is
 * invalid.
 */
export function parseBackupTimestamp(filename: string): Date | null {
  const match = BACKUP_FILENAME_RE.exec(filename);
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second, millis] = match;
  const ms = millis ?? "000";
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  // `new Date()` silently normalizes out-of-range calendar values (e.g. Feb 31
  // → March 3). Verify round-trip so malformed filenames can't be accepted and
  // reordered in retention/restore flows.
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) ||
    date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second) ||
    date.getUTCMilliseconds() !== Number(ms)
  ) {
    return null;
  }
  return date;
}

/** What a CLI backup was made for. `manual` is `vellum backup`. */
export const CLI_BACKUP_KINDS = ["pre-upgrade", "manual"] as const;
export type CliBackupKind = (typeof CLI_BACKUP_KINDS)[number];

const CLI_BACKUP_SUFFIX = String.raw`(?:-(pre-upgrade))?-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.vbundle$`;
const CLI_BACKUP_SUFFIX_RE = new RegExp(`^${CLI_BACKUP_SUFFIX}`);

/** The id of the assistant a CLI backup belongs to, or null for another file. */
export function getCliBackupOwner(filename: string): string | null {
  const suffixStart = filename.search(new RegExp(CLI_BACKUP_SUFFIX));
  return suffixStart > 0 ? filename.slice(0, suffixStart) : null;
}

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
