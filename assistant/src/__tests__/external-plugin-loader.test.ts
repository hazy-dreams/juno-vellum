/**
 * Tests for reading a plugin's manifest from disk. Loading a plugin's hooks
 * and tools is covered in `user-plugin-loader.test.ts` and
 * `mtime-cache.test.ts`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";

import { parsePluginManifest } from "../plugins/external-plugin-loader.js";

const ROOT = join(
  tmpdir(),
  `vellum-external-plugin-loader-test-${process.pid}-${Date.now()}`,
);

function pluginDir(name: string, files: Record<string, unknown>): string {
  const dir = join(ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) {
    writeFileSync(
      join(dir, file),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  }
  return dir;
}

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("parsePluginManifest", () => {
  test("the directory name is the identity, not the authored name", async () => {
    const dir = pluginDir("installed-as", {
      "package.json": { name: "@someone/authored-name", version: "1.2.3" },
    });

    expect(await parsePluginManifest(dir)).toEqual({
      name: "installed-as",
      version: "1.2.3",
    });
  });

  test("defaults version to 0.0.0", async () => {
    const dir = pluginDir("no-version", {
      "package.json": { name: "no-version" },
    });

    expect((await parsePluginManifest(dir))?.version).toBe("0.0.0");
  });

  test("reads plugin.json when package.json is absent", async () => {
    const dir = pluginDir("standard-only", {
      "plugin.json": {
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "standard-only",
        version: "2.1.0",
      },
    });

    expect((await parsePluginManifest(dir))?.version).toBe("2.1.0");
  });

  test("package.json wins when both are present", async () => {
    const dir = pluginDir("both", {
      "package.json": { name: "both", version: "1.2.3" },
      "plugin.json": "{ foreign and malformed }",
    });

    expect((await parsePluginManifest(dir))?.version).toBe("1.2.3");
  });

  test.each([
    ["unparseable package.json", { "package.json": "{ not json" }],
    ["package.json without a name", { "package.json": { version: "1.0.0" } }],
    ["package.json with an empty name", { "package.json": { name: "" } }],
    ["plugin.json without its schema", { "plugin.json": { name: "x" } }],
    ["no manifest", {}],
  ])("%s gives undefined", async (_case, files) => {
    expect(await parsePluginManifest(pluginDir("bad", files))).toBeUndefined();
  });
});

describe("credentialKeyPatterns manifest field", () => {
  test("a valid declaration is returned as written", async () => {
    const patterns = [
      { label: "Example API token", pattern: "^ex_tkn_[A-Za-z0-9]{24}$" },
      { label: "Example legacy key", pattern: "^ex_key_[0-9a-f]{32}$" },
    ];
    const dir = pluginDir("cred-valid", {
      "package.json": { name: "cred-valid", credentialKeyPatterns: patterns },
    });

    expect((await parsePluginManifest(dir))?.credentialKeyPatterns).toEqual(
      patterns,
    );
  });

  test.each([
    ["a string instead of an array", "not-an-array"],
    [
      "more than 5 entries",
      Array.from({ length: 6 }, (_, i) => ({
        label: `key-${i}`,
        pattern: `^ex_tkn_${i}_[A-Za-z0-9]+$`,
      })),
    ],
    ["an empty label", [{ label: "", pattern: "^ex_tkn_[A-Za-z0-9]+$" }]],
  ])(
    "a malformed declaration (%s) is dropped and the plugin still loads",
    async (_case, credentialKeyPatterns) => {
      const dir = pluginDir("cred-bad", {
        "package.json": { name: "cred-bad", credentialKeyPatterns },
      });

      expect(await parsePluginManifest(dir)).toEqual({
        name: "cred-bad",
        version: "0.0.0",
      });
    },
  );
});
