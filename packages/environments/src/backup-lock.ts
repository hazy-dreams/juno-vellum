import { spawnSync } from "node:child_process";
import { chmodSync, statSync, unlinkSync } from "node:fs";

/** A backup holds the saved logins in plain text, so only its owner reads it. */
export const BACKUP_FILE_MODE = 0o600;

function setLocked(path: string, locked: boolean): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  const result = spawnSync(
    "/usr/bin/chflags",
    [locked ? "uchg" : "nouchg", path],
    { stdio: "ignore", windowsHide: true },
  );
  return result.status === 0;
}

/** Some drives have no file permissions, so failing here is not an error. */
function makePrivate(path: string): void {
  try {
    if (statSync(path).mode & 0o077) {
      unlockBackup(path);
      chmodSync(path, BACKUP_FILE_MODE);
    }
  } catch {
    // Left as it was.
  }
}

/**
 * Make a backup readable only by its owner, then set the macOS "locked" flag,
 * so any program that tries to delete, move or overwrite it fails until it is
 * unlocked. Its owner can still read it. Returns whether the backup is now
 * locked, which is always false on other systems because they have no
 * equivalent an ordinary user can set.
 */
export function lockBackup(path: string): boolean {
  makePrivate(path);
  return setLocked(path, true);
}

/**
 * Clear the lock. Copies need this as well: copying a locked file on macOS
 * makes a locked copy.
 */
export function unlockBackup(path: string): void {
  setLocked(path, false);
}

/** Delete a backup on purpose, locked or not. */
export function deleteBackup(path: string): void {
  unlockBackup(path);
  unlinkSync(path);
}
