import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { AssistantConfig } from "../config/schema.js";
import { searchDailyNotes } from "../plugins/defaults/memory/context-search/sources/daily-notes.js";

let root: string;
let archive: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "context-search-daily-notes-"));
  archive = join(root, "memory", "archive");
  mkdirSync(archive, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function search(query: string, limit = 5) {
  return searchDailyNotes(
    query,
    { workingDir: root, conversationId: "conv", config: {} as AssistantConfig },
    limit,
  );
}

describe("searchDailyNotes", () => {
  test("returns the note that matches, not the day around it", async () => {
    const filler = Array.from(
      { length: 200 },
      (_, i) => `- [Apr 2, 9:00 AM] Filler note number ${i}.`,
    );
    writeFileSync(
      join(archive, "2026-04-02.md"),
      [
        "# Apr 2, 2026",
        "",
        ...filler,
        "- [Apr 2, 3:15 PM] Flight:",
        "  Oslo to Rome at 8:20 AM.",
        "- [Apr 2, 4:00 PM] Bought new curtains.",
        "",
      ].join("\n"),
    );

    const evidence = await search("when is the flight to Rome");

    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      source: "memory",
      locator: "memory/archive/2026-04-02.md:203",
      excerpt: "- [Apr 2, 3:15 PM] Flight:\n  Oslo to Rome at 8:20 AM.",
      timestampMs: new Date(2026, 3, 2, 15, 15).getTime(),
    });
  });

  test("counts rare words for more, and puts the newer of two equal notes first", async () => {
    writeFileSync(
      join(archive, "2026-04-01.md"),
      [
        "- [Apr 1, 9:00 AM] The couch arrived.",
        ...Array.from(
          { length: 20 },
          (_, i) => `- [Apr 1, 9:05 AM] The color of wall ${i}.`,
        ),
      ].join("\n"),
    );
    writeFileSync(
      join(archive, "2026-05-01.md"),
      "- [May 1, 9:00 AM] The couch arrived.\n",
    );

    const evidence = await search("color couch", 2);

    expect(evidence.map((item) => item.locator)).toEqual([
      "memory/archive/2026-05-01.md:1",
      "memory/archive/2026-04-01.md:1",
    ]);
  });

  test("finds text written by hand above the first note, but not a bare heading", async () => {
    writeFileSync(
      join(archive, "2026-04-02.md"),
      "# Falcon day\n\n- [Apr 2, 9:00 AM] Nothing here.\n",
    );
    writeFileSync(
      join(archive, "2026-04-03.md"),
      "# Apr 3, 2026\n\nFalcon plans, typed by hand.\n",
    );

    const evidence = await search("falcon");

    expect(evidence.map((item) => item.excerpt)).toEqual([
      "Falcon plans, typed by hand.",
    ]);
  });

  test("does not read notes outside the workspace", async () => {
    const outside = mkdtempSync(join(tmpdir(), "context-search-outside-"));
    try {
      const day = join(outside, "2026-04-02.md");
      writeFileSync(day, "- [Apr 2, 9:00 AM] Falcon secret.\n");
      symlinkSync(day, join(archive, "2026-04-02.md"));
      expect(await search("falcon")).toEqual([]);

      rmSync(archive, { recursive: true });
      symlinkSync(outside, archive);
      expect(await search("falcon")).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("is empty for a workspace without saved notes", async () => {
    rmSync(archive, { recursive: true });
    expect(await search("falcon")).toEqual([]);
  });
});
