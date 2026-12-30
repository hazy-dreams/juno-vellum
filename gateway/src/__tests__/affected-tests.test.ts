import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repo = mkdtempSync(join(tmpdir(), "affected-tests-"));
const SCRIPT = "gateway/scripts/affected-tests.ts";

const FILES = {
  "package.json": "{}",
  "gateway/bunfig.toml": '[test]\npreload = ["./src/preload.ts"]',
  "gateway/src/preload.ts": 'import "./preload-helper.js";',
  "gateway/src/preload-helper.ts": "export {};",
  "gateway/src/email.ts": "export const email = 1;",
  "gateway/src/email.test.ts": 'import { email } from "./email.js"; email;',
  "gateway/src/chat.ts": 'export { text } from "@vellumai/text";',
  "gateway/src/chat.test.ts": 'const chat = await import("./chat.js"); chat;',
  "gateway/src/guard.test.ts":
    'import { readFileSync } from "node:fs"; readFileSync("src/chat.ts");',
  "packages/text/package.json":
    '{"name":"@vellumai/text","exports":"./src/index.ts"}',
  "packages/text/src/index.ts": 'export * from "./text.js";',
  "packages/text/src/text.ts": "export const text = 1;",
  "packages/unused/src/index.ts": "export {};",
  "assistant/src/index.ts": "export {};",
};

const EMAIL = "src/email.test.ts";
const CHAT = "src/chat.test.ts";
const GUARD = "src/guard.test.ts";
const ALL = [CHAT, EMAIL, GUARD];

function write(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function git(...args: string[]): void {
  const { exitCode, stderr } = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: repo, windowsHide: true },
  );
  if (exitCode !== 0) {
    throw new Error(stderr.toString());
  }
}

/** The picked tests, or null when the script can't tell and test.sh runs them all. */
function pick(base = "HEAD"): string[] | null {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, join(repo, SCRIPT), base],
    { stdin: Buffer.from(ALL.join("\n")), windowsHide: true },
  );
  return exitCode === 0 ? stdout.toString().split("\n").filter(Boolean) : null;
}

beforeEach(() => {
  rmSync(repo, { recursive: true, force: true });
  for (const [path, content] of Object.entries(FILES)) {
    write(path, content);
  }
  cpSync(
    join(import.meta.dirname, "../../scripts/affected-tests.ts"),
    join(repo, SCRIPT),
    { recursive: true },
  );
  mkdirSync(join(repo, "gateway/node_modules/@vellumai"), { recursive: true });
  symlinkSync(
    join(repo, "packages/text"),
    join(repo, "gateway/node_modules/@vellumai/text"),
    "junction",
  );
  write(".gitignore", "node_modules\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("affected-tests", () => {
  test.each([
    ["a gateway file", "gateway/src/email.ts", [EMAIL, GUARD]],
    [
      "a file inside a shared package",
      "packages/text/src/text.ts",
      [CHAT, GUARD],
    ],
    ["a test", `gateway/${CHAT}`, [CHAT, GUARD]],
    ["something a preload imports", "gateway/src/preload-helper.ts", ALL],
    ["a new file nothing imports", "gateway/src/new.ts", [GUARD]],
    ["a package no test imports", "packages/unused/src/index.ts", [GUARD]],
    [
      "an unused package's package.json",
      "packages/unused/package.json",
      [GUARD],
    ],
    ["docs", "gateway/README.md", [GUARD]],
    ["another part of the repo", "assistant/src/index.ts", [GUARD]],
    ["package.json", "package.json", ALL],
    ["a shared package's package.json", "packages/text/package.json", ALL],
    ["the lockfile", "bun.lock", ALL],
    ["a dependency patch", "patches/some.patch", ALL],
    ["bunfig.toml", "gateway/bunfig.toml", ALL],
    ["the test script", "gateway/scripts/test.sh", ALL],
    ["the picker", SCRIPT, ALL],
    ["the workflow", ".github/workflows/pr-gateway.yaml", ALL],
    ["a data file", "gateway/src/data.json", ALL],
  ])("%s", (_name, path, expected) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    appendFileSync(join(repo, path), "\n");
    expect(pick()).toEqual(expected);
  });

  test("a deleted file that is still imported can't be worked out", () => {
    rmSync(join(repo, "packages/text/src/text.ts"));
    expect(pick()).toBeNull();
  });

  test("a deleted data file runs everything", () => {
    write("gateway/src/data.json", "{}");
    git("add", "-A");
    git("commit", "-q", "--no-verify", "-m", "data");
    rmSync(join(repo, "gateway/src/data.json"));
    expect(pick()).toEqual(ALL);
  });

  test("an unknown commit can't be worked out", () => {
    expect(pick("deadbeef")).toBeNull();
  });
});
