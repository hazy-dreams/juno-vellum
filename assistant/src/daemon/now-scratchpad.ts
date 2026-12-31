import { existsSync, readFileSync } from "node:fs";

import { getWorkspacePromptPath } from "../util/platform.js";
import { stripCommentLines } from "../util/strip-comment-lines.js";

interface NowScratchpad {
  path: string;
  /** The file exactly as it is on disk. */
  raw: string;
  /** What a prompt shows: trimmed, with `_`-prefixed comment lines stripped. */
  text: string;
}

/**
 * Read the NOW.md scratchpad from the workspace prompt directory, or `null`
 * if the file is missing, empty, or unreadable.
 */
export function readNowScratchpad(): NowScratchpad | null {
  const nowPath = getWorkspacePromptPath("NOW.md");
  if (!existsSync(nowPath)) {
    return null;
  }
  try {
    const raw = readFileSync(nowPath, "utf-8");
    const text = stripCommentLines(raw).trim();
    return text.length > 0 ? { path: nowPath, raw, text } : null;
  } catch {
    return null;
  }
}
