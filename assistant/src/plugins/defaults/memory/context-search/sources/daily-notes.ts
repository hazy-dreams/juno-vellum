import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

import { safeStringSlice } from "@vellumai/plugin-api";

import { tokenize } from "../../../../../persistence/embeddings/sparse-tokenize.js";
import {
  type BufferEntryLines,
  bufferEntryText,
  splitBufferContent,
} from "../../buffer-format.js";
import { getLogger } from "../../logging.js";
import { isPathInsideRoot } from "../../path-containment.js";
import { queryWords, rareWordScorer } from "../rare-words.js";
import type { RecallEvidence, RecallSearchContext } from "../types.js";

const log = getLogger("context-search-daily-notes");

const DAILY_NOTES_DIR = "memory/archive";
const DAILY_NOTES_PATH = /^memory\/archive\/\d{4}-\d{2}-\d{2}\.md$/;
const EXCERPT_MAX_CHARS = 1_200;

/** Whether this is a day of saved notes, which only this module searches. */
export function isDailyNotesPath(relativePath: string): boolean {
  return DAILY_NOTES_PATH.test(relativePath);
}

/**
 * Searches each saved note on its own. A whole day matches nearly any query,
 * and its excerpt would only show how the day started.
 */
export async function searchDailyNotes(
  query: string,
  context: RecallSearchContext,
  limit: number,
): Promise<RecallEvidence[]> {
  try {
    const notes = await readDailyNotes(context.workingDir);
    const words = notes.map(({ text }) => new Set(tokenize(text)));
    const score = rareWordScorer(queryWords(query), words);
    return notes
      .map((note, i) => ({ ...note, score: score(words[i]) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || b.timestampMs - a.timestampMs)
      .slice(0, limit)
      .map(({ path, line, day, text, timestampMs, score }) => ({
        id: `memory:daily-note:${path}:${line}`,
        source: "memory" as const,
        title: `Daily note, ${day}`,
        locator: `${path}:${line}`,
        excerpt: safeStringSlice(text, 0, EXCERPT_MAX_CHARS),
        timestampMs,
        score,
        metadata: { path, lineNumber: line, retrieval: "daily-note" },
      }));
  } catch (err) {
    log.warn({ err }, "Daily note recall failed");
    return [];
  }
}

interface DailyNote {
  path: string;
  line: number;
  day: string;
  text: string;
  timestampMs: number;
}

async function readDailyNotes(workingDir: string): Promise<DailyNote[]> {
  const root = await realpath(workingDir).catch(() => null);
  const dir =
    root && (await realpath(join(root, DAILY_NOTES_DIR)).catch(() => null));
  if (!dir || !isPathInsideRoot(dir, root)) {
    return [];
  }

  const files = (await readdir(dir, { withFileTypes: true })).filter(
    (entry) =>
      entry.isFile() && isDailyNotesPath(`${DAILY_NOTES_DIR}/${entry.name}`),
  );
  const notesByFile = await Promise.all(
    files.map(async ({ name }) => {
      const day = name.slice(0, "YYYY-MM-DD".length);
      return splitBufferContent(await readFile(join(dir, name), "utf8"))
        .map((entry) => ({
          path: `${DAILY_NOTES_DIR}/${name}`,
          line: entry.firstLine + 1,
          day,
          // The group before the first note opens with the day's own heading.
          text: bufferEntryText(entry).replace(/^# .*/, "").trim(),
          timestampMs: savedAt(entry, day),
        }))
        .filter(({ text }) => text.length > 0);
    }),
  );
  return notesByFile.flat();
}

/** A note's own timestamp leaves out the year. */
function savedAt({ start }: BufferEntryLines, day: string): number {
  return start
    ? Date.parse(start.timestamp.replace(",", `, ${day.slice(0, 4)}`))
    : Date.parse(day);
}
