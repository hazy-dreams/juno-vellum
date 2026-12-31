import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { unlockBackup } from "@vellumai/environments/backup-lock";
import { BACKUP_OWNER_ENV } from "@vellumai/environments/backups-dir";
import { z } from "zod";

import { initGatewayDb, resetGatewayDb } from "../db/connection.js";
import type { FetchInit } from "../fetch.js";

let root: string;
let localDir: string;
let offsiteDir: string;
let offsiteEnabled: boolean;
let cliDir: string;
let forwarded: { url: string; body: unknown; timeout: unknown } | null = null;
const originalDataHome = process.env.XDG_DATA_HOME;
const deps = { assistantRuntimeBaseUrl: "http://127.0.0.1:7821" };

const PoolSchema = z.object({
  directory: z.string(),
  snapshots: z.array(z.object({ path: z.string(), filename: z.string() })),
});

const ListSchema = z.object({
  local: PoolSchema,
  offsite: z.array(PoolSchema),
  cli: z.object({
    directory: z.string(),
    snapshots: z.array(
      z.object({
        filename: z.string(),
        kind: z.string(),
        created_at: z.string(),
        size_bytes: z.number(),
      }),
    ),
  }),
});

beforeEach(async () => {
  await initGatewayDb();
  root = mkdtempSync(join(tmpdir(), "backup-routes-"));
  localDir = join(root, "local");
  offsiteDir = join(root, "offsite");
  offsiteEnabled = false;
  process.env.XDG_DATA_HOME = join(root, "data");
  cliDir = join(root, "data", "vellum", "backups");
  mkdirSync(localDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  forwarded = null;

  mock.module("../config-file-utils.js", () => ({
    readConfigFileOrEmpty: () => ({
      backup: {
        retention: 2,
        offsite: {
          enabled: offsiteEnabled,
          destinations: [{ path: offsiteDir, encrypt: false }],
        },
        localDirectory: localDir,
      },
    }),
  }));
  mock.module("../auth/token-exchange.js", () => ({
    mintOAuthProxyGrant: () => "test-grant",
    mintServiceToken: () => "test-service-token",
  }));
  mock.module("../fetch.js", () => ({
    fetchImpl: async (input: string | URL | Request, init?: FetchInit) => {
      const request = new Request(input, init);
      const text = await request.text();
      forwarded = {
        url: request.url,
        body: text && JSON.parse(text),
        timeout: init?.timeout,
      };
      return Response.json({ restoredFiles: 1 });
    },
  }));
});

afterEach(() => {
  resetGatewayDb();
  mock.restore();
  delete process.env[BACKUP_OWNER_ENV];
  if (originalDataHome === undefined) {
    delete process.env.XDG_DATA_HOME;
  } else {
    process.env.XDG_DATA_HOME = originalDataHome;
  }
  for (const path of readdirSync(localDir, { recursive: true })) {
    unlockBackup(join(localDir, String(path)));
  }
  rmSync(root, { recursive: true, force: true });
});

test("lists this assistant's CLI backups, newest first, and nobody else's", async () => {
  for (const name of [
    "alpha-pre-upgrade-2026-12-24T04-05-07-972Z.vbundle",
    "alpha-2026-12-25T04-05-07-972Z.vbundle",
    "beta-pre-upgrade-2026-12-24T04-05-07-972Z.vbundle",
    "alpha-prod-pre-upgrade-2026-12-24T04-05-07-972Z.vbundle",
    "notes.txt",
  ]) {
    writeFileSync(join(cliDir, name), "12345");
  }
  const { createListBackupsHandler } =
    await import("../backup/backup-routes.js");

  const response = await createListBackupsHandler(deps)(
    new Request("http://gateway/v1/assistants/alpha/backups"),
    "alpha",
  );

  const { cli } = ListSchema.parse(await response.json());
  expect(cli.directory).toBe(cliDir);
  expect(cli.snapshots).toMatchObject([
    {
      filename: "alpha-2026-12-25T04-05-07-972Z.vbundle",
      kind: "manual",
      created_at: "2026-12-25T04:05:07.972Z",
      size_bytes: 5,
    },
    {
      filename: "alpha-pre-upgrade-2026-12-24T04-05-07-972Z.vbundle",
      kind: "pre-upgrade",
    },
  ]);
});

test("a new backup locks what it keeps and still deletes the oldest", async () => {
  const oldest = join(localDir, "backup-20260101-000000-000.vbundle");
  const older = join(localDir, "backup-20260102-000000-000.vbundle");
  writeFileSync(oldest, "a");
  writeFileSync(older, "b");
  const { createBackupSnapshotHandler } =
    await import("../backup/backup-routes.js");

  const response = await createBackupSnapshotHandler(deps)(
    new Request("http://gateway/v1/backups/create", { method: "POST" }),
  );

  expect(response.status).toBe(200);
  expect(existsSync(oldest)).toBe(false);
  expect(existsSync(older)).toBe(true);
  expect(readdirSync(localDir)).toHaveLength(2);
  if (process.platform === "darwin") {
    expect(() => rmSync(older)).toThrow(/EPERM/);
  }
});

test("an assistant prunes and lists its own backups, not another's", async () => {
  process.env[BACKUP_OWNER_ENV] = "alpha";
  offsiteEnabled = true;
  const names = [1, 2, 3].map(
    (day) => `backup-2026010${day}-000000-000.vbundle`,
  );
  const [oldest, , newest] = names;
  for (const pool of [localDir, offsiteDir]) {
    // Directly in the pool: backups that don't say whose they are.
    for (const dir of [pool, join(pool, "alpha"), join(pool, "alpha-prod")]) {
      mkdirSync(dir, { recursive: true });
      names.forEach((name) => writeFileSync(join(dir, name), "a"));
    }
  }
  const { createBackupSnapshotHandler, createListBackupsHandler } =
    await import("../backup/backup-routes.js");

  const created = await createBackupSnapshotHandler(deps)(
    new Request("http://gateway/v1/backups/create", { method: "POST" }),
  );

  expect(created.status).toBe(200);
  const response = await createListBackupsHandler(deps)(
    new Request("http://gateway/v1/assistants/alpha/backups"),
    "alpha",
  );
  const { local, offsite } = ListSchema.parse(await response.json());
  for (const [pool, listed] of [
    [localDir, local],
    [offsiteDir, offsite[0]!],
  ] as const) {
    const own = join(pool, "alpha");
    // Retention is 2: the new backup and the newest old one.
    expect(readdirSync(own)).toHaveLength(2);
    expect(existsSync(join(own, newest!))).toBe(true);
    expect(existsSync(join(own, oldest!))).toBe(false);
    expect(readdirSync(join(pool, "alpha-prod")).sort()).toEqual(names);
    expect(names.every((name) => existsSync(join(pool, name)))).toBe(true);

    expect(listed.directory).toBe(own);
    expect(listed.snapshots).toHaveLength(5);
    expect(listed.snapshots[0]!.path.startsWith(own)).toBe(true);
    expect(listed.snapshots.some((s) => s.path.includes("alpha-prod"))).toBe(
      false,
    );
  }
});

test("restore is forwarded to the daemon with its path", async () => {
  const { createRestoreBackupHandler } =
    await import("../backup/backup-routes.js");

  const response = await createRestoreBackupHandler(deps)(
    new Request("http://gateway/v1/assistants/alpha/backups/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/backups/one.vbundle" }),
    }),
  );

  expect(response.status).toBe(200);
  expect(forwarded).toEqual({
    url: "http://127.0.0.1:7821/v1/backups/restore",
    body: { path: "/backups/one.vbundle" },
    timeout: false,
  });
});
