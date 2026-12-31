import { createHash } from "node:crypto";

import { resolveRealPath } from "./path-policy.js";

/**
 * Which version of each file a conversation last saw in full, so a full
 * overwrite can be refused when someone else changed the file since. A file
 * the conversation has not seen is never out of date.
 */
export class FileViews {
  private versions = new Map<string, string>();

  has(path: string): boolean {
    return this.versions.has(resolveRealPath(path));
  }

  /** The conversation now knows `content` as the whole file. */
  saw(path: string, content: string): void {
    this.versions.set(resolveRealPath(path), versionOf(content));
  }

  /**
   * The conversation replaced part of the file. That keeps a current view
   * current, but an edit does not show the rest of the file, so an outdated
   * view stays outdated.
   */
  edited(path: string, before: string, after: string): void {
    const key = resolveRealPath(path);
    if (this.versions.get(key) === versionOf(before)) {
      this.versions.set(key, versionOf(after));
    }
  }

  isOutdated(path: string, current: string): boolean {
    const seen = this.versions.get(resolveRealPath(path));
    return seen !== undefined && seen !== versionOf(current);
  }
}

function versionOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
