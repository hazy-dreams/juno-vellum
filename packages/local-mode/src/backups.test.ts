import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "bun:test";

import { listLocalBackups } from "./backups";

const root = mkdtempSync(join(tmpdir(), "local-backups-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

test("lists nothing when there are no backup folders yet", () => {
  expect(listLocalBackups(join(root, "none"), join(root, "none"))).toEqual([]);
});

test("lists every backup restore can read, newest first, with its owner", () => {
  const automatic = "automatic";
  const cli = "cli";
  const ownerless = write(automatic, "backup-20261228-080000-000.vbundle");
  const owned = write(automatic, "alpha", "backup-20261230-080000-000.vbundle");
  const encrypted = write(
    automatic,
    "alpha",
    "backup-20261231-080000-000.vbundle.enc",
  );
  const preUpgrade = write(
    cli,
    "beta-pre-upgrade-2026-12-29T08-00-00-000Z.vbundle",
  );
  write(automatic, "alpha", "backup-20261231-080000-000.vbundle.tmp");
  write(cli, "notes.txt");

  expect(listLocalBackups(join(root, automatic), join(root, cli))).toEqual([
    {
      path: encrypted,
      assistantId: "alpha",
      createdAt: new Date("2026-12-31T08:00:00Z"),
    },
    {
      path: owned,
      assistantId: "alpha",
      createdAt: new Date("2026-12-30T08:00:00Z"),
    },
    {
      path: preUpgrade,
      assistantId: "beta",
      createdAt: new Date("2026-12-29T08:00:00Z"),
    },
    {
      path: ownerless,
      assistantId: null,
      createdAt: new Date("2026-12-28T08:00:00Z"),
    },
  ]);
});
