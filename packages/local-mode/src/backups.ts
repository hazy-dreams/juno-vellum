import { readdirSync } from "node:fs";
import { join } from "node:path";

import {
  getBackupsDir,
  getCliBackupOwner,
  getDefaultBackupRootDir,
  parseBackupTimestamp,
  parseCliBackupFilename,
} from "@vellumai/environments/backups-dir";

export interface LocalBackup {
  path: string;
  /** Whose backup it is. Older automatic backups don't say, so it is null. */
  assistantId: string | null;
  createdAt: Date;
}

function readDir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listAutomaticBackups(
  dir: string,
  assistantId: string | null,
): LocalBackup[] {
  return readDir(dir).flatMap((entry) => {
    const createdAt = parseBackupTimestamp(entry.name);
    return createdAt
      ? [{ path: join(dir, entry.name), assistantId, createdAt }]
      : [];
  });
}

function listCliBackups(dir: string): LocalBackup[] {
  return readDir(dir).flatMap((entry) => {
    const assistantId = getCliBackupOwner(entry.name);
    const parsed =
      assistantId && parseCliBackupFilename(assistantId, entry.name);
    return parsed
      ? [
          {
            path: join(dir, entry.name),
            assistantId,
            createdAt: parsed.createdAt,
          },
        ]
      : [];
  });
}

/**
 * Every backup on this computer that the app can restore, newest first: the
 * ones assistants make on their own, and the ones the CLI makes. Encrypted ones
 * are left out, because the app can't ask for their recovery key.
 */
export function listLocalBackups(
  automaticDir = join(getDefaultBackupRootDir(), "local"),
  cliDir = getBackupsDir(),
): LocalBackup[] {
  return [
    ...listAutomaticBackups(automaticDir, null),
    ...readDir(automaticDir)
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) =>
        listAutomaticBackups(join(automaticDir, name), name),
      ),
    ...listCliBackups(cliDir),
  ]
    .filter(({ path }) => path.endsWith(".vbundle"))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}
