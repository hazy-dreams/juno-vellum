/**
 * The export runs against a workspace the assistant is still using. Files may
 * vanish or be rewritten at any moment, and the bundle must stay importable.
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// The config is sanitized after the workspace is listed and before any listed
// file is read, which makes it the point to change the workspace from.
let onWorkspaceListed = (): void => {};
const realSanitize = await import("../../../config/sanitize-for-transfer.js");
const { sanitizeConfigForTransfer } = realSanitize;
mock.module("../../../config/sanitize-for-transfer.js", () => ({
  ...realSanitize,
  sanitizeConfigForTransfer: (json: string) => {
    onWorkspaceListed();
    return sanitizeConfigForTransfer(json);
  },
}));

// Called after each chunk the export reads, so a test can change a file at the
// moment the export is partway through it.
let onChunkRead = (_path: string): void => {};
const realFs = { ...(await import("node:fs/promises")) };
mock.module("node:fs/promises", () => ({
  ...realFs,
  open: async (path: string, flags: string) => {
    const handle = await realFs.open(path, flags);
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      onChunkRead(path);
      return result;
    }) as typeof handle.read;
    return handle;
  },
}));

const { streamExportVBundle } = await import("../vbundle-builder.js");
const { validateVBundle } = await import("../vbundle-validator.js");
const { defaultV1Options } = await import("./v1-test-helpers.js");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vbundle-live-"));
  mkdirSync(join(dir, "data", "db"), { recursive: true });
  writeFileSync(join(dir, "data", "db", "assistant.db"), "db");
  writeFileSync(join(dir, "config.json"), "{}");
});

afterEach(() => {
  onWorkspaceListed = () => {};
  onChunkRead = () => {};
  rmSync(dir, { recursive: true, force: true });
});

async function exportAndValidate(): Promise<{
  paths: string[];
  errors: unknown[];
}> {
  const result = await streamExportVBundle({
    workspaceDir: dir,
    ...defaultV1Options(),
  });
  try {
    const { errors } = validateVBundle(
      new Uint8Array(readFileSync(result.tempPath)),
    );
    return { paths: result.manifest.contents.map((f) => f.path), errors };
  } finally {
    await result.cleanup();
  }
}

describe("streamExportVBundle on a workspace in use", () => {
  test("leaves out a file deleted after the workspace was listed", async () => {
    writeFileSync(join(dir, "kept.txt"), "kept");
    writeFileSync(join(dir, "pruned.txt"), "pruned");
    onWorkspaceListed = () => unlinkSync(join(dir, "pruned.txt"));

    const { paths, errors } = await exportAndValidate();

    expect(errors).toEqual([]);
    expect(paths).toContain("workspace/kept.txt");
    expect(paths).not.toContain("workspace/pruned.txt");
  });

  test("leaves out process IDs and other state of this machine", async () => {
    for (const path of [
      "vellum.pid",
      "schedule-worker.pid",
      "procs/routes/routes.pid",
      "data/ingress/nginx.pid",
      "data/monitoring/monitoring.pid",
      "notes/vellum.pid",
    ]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), "4242");
    }

    const { paths, errors } = await exportAndValidate();

    expect(errors).toEqual([]);
    expect(paths.filter((path) => path.endsWith(".pid"))).toEqual([
      "workspace/notes/vellum.pid",
    ]);
  });

  test("stays valid when files change while they are being read", async () => {
    const changes = new Map<string, (path: string) => void>([
      ["grown.txt", (path) => appendFileSync(path, "more")],
      ["shortened.txt", (path) => truncateSync(path, 10)],
      ["rewritten.txt", (path) => writeFileSync(path, "b".repeat(256 * 1024))],
      ["deleted.txt", (path) => unlinkSync(path)],
    ]);
    const names = [...changes.keys()];
    for (const name of names) {
      writeFileSync(join(dir, name), "a".repeat(256 * 1024));
    }
    onChunkRead = (path) => {
      const name = basename(path);
      changes.get(name)?.(path);
      changes.delete(name);
    };

    const { paths, errors } = await exportAndValidate();

    expect(changes.size).toBe(0);
    expect(errors).toEqual([]);
    expect(paths).toEqual(
      expect.arrayContaining(names.map((name) => `workspace/${name}`)),
    );
  });

  test("archives the database snapshots and removes its working files", async () => {
    const dbPath = join(dir, "data", "db", "assistant.db");
    let workDir = "";
    const result = await streamExportVBundle({
      workspaceDir: dir,
      ...defaultV1Options(),
      snapshotDatabases: async (target) => {
        workDir = target;
        const copy = join(target, "assistant.db");
        writeFileSync(copy, "consistent snapshot");
        return new Map([[dbPath, copy]]);
      },
    });
    try {
      const entry = result.manifest.contents.find(
        (f) => f.path === "workspace/data/db/assistant.db",
      );
      expect(entry?.size_bytes).toBe("consistent snapshot".length);
      expect(() => readdirSync(workDir)).toThrow("ENOENT");
    } finally {
      await result.cleanup();
    }
  });
});
