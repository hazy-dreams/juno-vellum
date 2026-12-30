/**
 * The vellum-self-knowledge skill only points at commands and docs. A renamed
 * command or a moved file would leave it sending the assistant nowhere, with
 * no error, so check that everything it names exists.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { buildCliProgramTree } from "../cli/program.js";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const SKILL = readFileSync(
  join(REPO_ROOT, "skills/vellum-self-knowledge/SKILL.md"),
  "utf-8",
);
const CODE_SPANS = [...SKILL.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);

/** The first word that isn't a known subcommand, or null when all are. */
function unknownSubcommand(span: string): string | null {
  let command = buildCliProgramTree();
  for (const word of span.split(" ").slice(1)) {
    if (/^[-<[]/.test(word) || command.commands.length === 0) {
      return null;
    }
    const next = command.commands.find(
      (c) => c.name() === word || c.aliases().includes(word),
    );
    if (!next) {
      return word;
    }
    command = next;
  }
  return null;
}

describe("vellum-self-knowledge skill", () => {
  test("names only commands that exist", () => {
    const spans = CODE_SPANS.filter((s) => s.startsWith("assistant "));
    expect(spans.length).toBeGreaterThan(0);
    expect(spans.filter((s) => unknownSubcommand(s) !== null)).toEqual([]);
  });

  test("names only files and folders that exist", () => {
    const paths = CODE_SPANS.filter((s) => /^[\w./-]+(\.md|\/)$/.test(s));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => !existsSync(join(REPO_ROOT, p)))).toEqual([]);
  });
});
