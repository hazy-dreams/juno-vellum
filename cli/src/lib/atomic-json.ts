import { randomBytes } from "node:crypto";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/**
 * Replace a JSON file in one step, keeping its permissions. Other processes
 * read either the old content or the new, never a mix of the two.
 */
export function writeJsonFileAtomic(path: string, data: unknown): void {
  const tmpPath = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
      mode: statSync(path, { throwIfNoEntry: false })?.mode,
    });
    renameSync(tmpPath, path);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}
