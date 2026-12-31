import { describe, expect, test } from "bun:test";

import {
  getCliBackupOwner,
  isBackupOrKey,
  parseCliBackupFilename,
} from "../backups-dir.js";

const STAMP = "2026-09-15T14-27-28-123Z";
const CREATED_AT = new Date("2026-09-15T14:27:28.123Z");

describe("parseCliBackupFilename", () => {
  test("reads the kind and time from the CLI's own filenames", () => {
    expect(
      parseCliBackupFilename("alpha", `alpha-pre-upgrade-${STAMP}.vbundle`),
    ).toEqual({ kind: "pre-upgrade", createdAt: CREATED_AT });
    expect(parseCliBackupFilename("alpha", `alpha-${STAMP}.vbundle`)).toEqual({
      kind: "manual",
      createdAt: CREATED_AT,
    });
  });

  test("skips an assistant whose id extends this one, or the reverse", () => {
    for (const name of [
      `alpha-prod-${STAMP}.vbundle`,
      `alpha-prod-pre-upgrade-${STAMP}.vbundle`,
      `alpha-pre-upgrade-prod-pre-upgrade-${STAMP}.vbundle`,
    ]) {
      expect(parseCliBackupFilename("alpha", name)).toBeNull();
    }
    expect(
      parseCliBackupFilename(
        "alpha-prod",
        `alpha-pre-upgrade-${STAMP}.vbundle`,
      ),
    ).toBeNull();
  });

  test("skips files the CLI did not name", () => {
    for (const name of [
      `alpha-before-trip-${STAMP}.vbundle`,
      `alpha-pre-upgrade-${STAMP}.vbundle.enc`,
      "alpha-pre-upgrade.vbundle",
      "alpha-2026-99-99T99-99-99-999Z.vbundle",
      "alpha",
    ]) {
      expect(parseCliBackupFilename("alpha", name)).toBeNull();
    }
  });
});

describe("getCliBackupOwner", () => {
  test.each([
    [`alpha-${STAMP}.vbundle`, "alpha"],
    [`alpha-pre-upgrade-${STAMP}.vbundle`, "alpha"],
    [`alpha-prod-pre-upgrade-${STAMP}.vbundle`, "alpha-prod"],
    [`-${STAMP}.vbundle`, null],
    [`alpha-${STAMP}.vbundle.enc`, null],
    ["alpha.vbundle", null],
  ])("%s", (filename, owner) => {
    expect(getCliBackupOwner(filename)).toBe(owner);
  });
});

describe("isBackupOrKey", () => {
  test.each([
    "/backups/local/backup-20261230-010353-757.vbundle",
    "/Volumes/Disk/backup.vbundle.enc",
    "/backups/.backup.vbundle.tmp.123.ab12",
    "C:\\Users\\me\\BACKUP.VBUNDLE",
    "/workspace/.backup.key",
  ])("matches %s", (path) => {
    expect(isBackupOrKey(path)).toBe(true);
  });

  test.each([
    "/repo/src/vbundle-builder.ts",
    "/notes/my-vbundle",
    "/old.vbundle.d/notes.txt",
    "C:\\old.vbundle.d\\notes.txt",
  ])("doesn't match %s", (path) => {
    expect(isBackupOrKey(path)).toBe(false);
  });
});
