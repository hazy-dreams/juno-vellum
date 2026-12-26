/**
 * Centralized filesystem helpers — single source of truth for common
 * existence-check and stat patterns scattered across the codebase.
 *
 * Modules should import from here instead of using raw existsSync/statSync
 * from 'node:fs' for these patterns.
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Check whether a path (file or directory) exists on disk. */
export function pathExists(path: string): boolean {
  return existsSync(path);
}

/** Create a directory (and parents) if it doesn't already exist. */
export function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/** Read a UTF-8 text file, returning null if it doesn't exist or is unreadable. */
export function readTextFileSync(path: string): string | null {
  try {
    if (!existsSync(path)) {
      return null;
    }
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Replace a UTF-8 text file in one step, keeping its permissions. Other
 * processes read either the old content or the new, never a mix of the two.
 */
export function writeTextFileAtomicSync(path: string, content: string): void {
  const tmpPath = join(dirname(path), `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, content, { mode: safeStatSync(path)?.mode });
    renameSync(tmpPath, path);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** Get file stats, returning null if the path doesn't exist or is inaccessible. */
export function safeStatSync(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}
