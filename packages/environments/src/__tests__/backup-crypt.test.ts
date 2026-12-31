import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decryptFile,
  encryptFile,
  opensBackup,
  parseRecoveryKey,
} from "../backup-crypt.js";

const KEY_HEX = "00112233445566778899aabbccddeeff".repeat(2);
const KEY = Buffer.from(KEY_HEX, "hex");

/** A backup as it sits in storage, built without the code under test. */
function storedBackup(content: Buffer): Buffer {
  const iv = Buffer.alloc(12, 7);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  const body = Buffer.concat([cipher.update(content), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

let dir: string;
let encrypted: string;
let opened: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backup-crypt-test-"));
  encrypted = join(dir, "backup.vbundle.enc");
  opened = join(dir, "backup.vbundle");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("encrypted backups", () => {
  test("a backup already in storage opens with the key its owner wrote down", async () => {
    const content = Buffer.alloc(300_000, "backup data ");
    writeFileSync(encrypted, storedBackup(content));

    const written = KEY_HEX.toUpperCase().replace(/(.{4})/g, "$1-");
    expect(await opensBackup(encrypted, ` ${written}\n`)).toBe(true);
    await decryptFile(encrypted, opened, parseRecoveryKey(` ${written}\n`));

    expect(readFileSync(opened).equals(content)).toBe(true);
  });

  test("what encryptFile writes opens again", async () => {
    const content = Buffer.alloc(300_000, "backup data ");
    const source = join(dir, "source");
    writeFileSync(source, content);

    await encryptFile(source, encrypted, KEY);
    await decryptFile(encrypted, opened, KEY);

    expect(readFileSync(encrypted).includes("backup data")).toBe(false);
    expect(readFileSync(opened).equals(content)).toBe(true);
  });

  const stored = storedBackup(Buffer.from("backup data"));
  const changed = Buffer.from(stored);
  changed[15]! ^= 1;
  test.each([
    ["the wrong key", stored, Buffer.alloc(32, 1)],
    ["a changed byte", changed, KEY],
    ["a missing end", stored.subarray(0, -1), KEY],
    ["almost nothing in it", stored.subarray(0, 10), KEY],
  ])("%s leaves no opened copy behind", async (_case, bytes, key) => {
    writeFileSync(encrypted, bytes);

    await expect(decryptFile(encrypted, opened, key)).rejects.toThrow(
      /damaged/,
    );

    expect(await opensBackup(encrypted, key.toString("hex"))).toBe(false);
    expect(readdirSync(dir)).toEqual(["backup.vbundle.enc"]);
  });

  test("a disk problem isn't reported as a wrong key", async () => {
    await expect(decryptFile(encrypted, opened, KEY)).rejects.toThrow("ENOENT");
    await expect(opensBackup(encrypted, KEY_HEX)).rejects.toThrow("ENOENT");
  });

  test.each(["", KEY_HEX.slice(1), `${KEY_HEX}0`, KEY_HEX.replace("0", "g")])(
    "refuses an incomplete recovery key: %p",
    async (text) => {
      expect(() => parseRecoveryKey(text)).toThrow("64 characters");
      expect(await opensBackup(encrypted, text)).toBe(false);
    },
  );
});
