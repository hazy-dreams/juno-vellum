import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import {
  decryptFile,
  parseRecoveryKey,
} from "@vellumai/environments/backup-crypt";

import type { SnapshotEntry } from "../backup/list-snapshots.js";
import { getAssistantLinePath } from "../runtime/assistant-line.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface FakeFile {
  id: string;
  name: string;
  appProperties: Record<string, string>;
  parents?: string[];
  createdTime: string;
  trashed: boolean;
  content: Buffer;
}

let root: string;
let files: FakeFile[];
let google: ReturnType<typeof Bun.serve>;
let assistant: ReturnType<typeof Bun.serve>;
/** Upload requests to fail: each stores half of its bytes, then answers 503. */
let dropsLeft: number;
let damageUploads: boolean;
let requests: number;
/** The passthrough connection each upload was started through. */
let connections: string[];
const originalSecurityDir = process.env.GATEWAY_SECURITY_DIR;
const deps = () => ({ assistantRuntimeBaseUrl: google.url.origin });

function addFile(file: Partial<FakeFile>): FakeFile {
  const added = {
    id: `file-${files.length}`,
    name: "",
    appProperties: {},
    createdTime: new Date().toISOString(),
    trashed: false,
    content: Buffer.alloc(0),
    ...file,
  };
  files.push(added);
  return added;
}

/** The daemon's passthrough and Google Drive in one. */
async function fakeGoogle(req: Request): Promise<Response> {
  requests++;
  const url = new URL(req.url);
  const id = url.pathname.split("/").pop();
  if (url.pathname === "/session") {
    const file = files.find((f) => f.id === url.searchParams.get("id"))!;
    const range = req.headers.get("content-range")!;
    const total = Number(range.split("/")[1]);
    let bytes = Buffer.from(await req.arrayBuffer());
    if (bytes.length > 0) {
      expect(Number(range.match(/\d+/)![0])).toBe(file.content.length);
      const dropped = dropsLeft > 0 && file.content.length > 0;
      if (dropped) bytes = bytes.subarray(0, bytes.length / 2);
      file.content = Buffer.concat([file.content, bytes]);
      if (dropped) {
        dropsLeft--;
        return new Response("", { status: 503 });
      }
    }
    if (file.content.length < total) {
      const headers: Record<string, string> = file.content.length
        ? { Range: `bytes=0-${file.content.length - 1}` }
        : {};
      return new Response(null, { status: 308, headers });
    }
    file.trashed = false;
    if (damageUploads) file.content[0]! ^= 1;
    return Response.json({ id: file.id });
  }

  if (url.pathname === "/v1/identity") return Response.json({ name: "Ada" });
  const connection = url.pathname.match(/^\/v1\/oauth\/proxy\/([^/]+)\/upload/);
  if (connection) {
    connections.push(connection[1]!);
    // Hidden from listings until it is whole.
    const file = addFile({ ...(await req.json()), trashed: true });
    return new Response(null, {
      headers: { Location: `${google.url.origin}/session?id=${file.id}` },
    });
  }
  if (req.method === "POST") {
    return Response.json({ id: addFile(await req.json()).id });
  }
  if (req.method === "PATCH") {
    Object.assign(files.find((f) => f.id === id)!, await req.json());
    return Response.json({ id });
  }
  if (id !== "files") {
    const { content } = files.find((f) => f.id === id)!;
    return Response.json({
      size: String(content.length),
      sha256Checksum: createHash("sha256").update(content).digest("hex"),
    });
  }
  const wanted = [
    ...url.searchParams
      .get("q")!
      .matchAll(/key='([^']*)' and value='([^']*)'/g),
  ];
  return Response.json({
    files: files
      .filter((f) => !f.trashed)
      .filter((f) => wanted.every(([, k, v]) => f.appProperties[k!] === v))
      .sort((a, b) => b.createdTime.localeCompare(a.createdTime))
      .map(({ id, name, createdTime, content }) => ({
        id,
        name,
        createdTime,
        size: String(content.length),
      })),
  });
}

function snapshot(content: Buffer): SnapshotEntry {
  const createdAt = new Date("2026-12-31T01:06:54.131Z");
  const filename = "backup-20261231-010654-131.vbundle";
  const path = join(root, filename);
  writeFileSync(path, content);
  return {
    path,
    filename,
    createdAt,
    sizeBytes: content.length,
    encrypted: false,
  };
}

const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();
const backupsInDrive = () =>
  files.filter((f) => !f.trashed && f.appProperties.vellumKind === "backup");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "drive-backup-"));
  process.env.GATEWAY_SECURITY_DIR = root;
  files = [];
  dropsLeft = 0;
  damageUploads = false;
  requests = 0;
  connections = [];
  google = Bun.serve({
    port: 0,
    maxRequestBodySize: 2 ** 30,
    fetch: fakeGoogle,
  });
  assistant = Bun.serve({ unix: getAssistantLinePath(), fetch: fakeGoogle });
  mock.module("../auth/token-exchange.js", () => ({
    mintOAuthProxyGrant: () => "grant",
    mintServiceToken: () => "service",
  }));
});

afterEach(async () => {
  await google.stop(true);
  await assistant.stop(true);
  mock.restore();
  rmSync(root, { recursive: true, force: true });
  if (originalSecurityDir === undefined) {
    delete process.env.GATEWAY_SECURITY_DIR;
  } else {
    process.env.GATEWAY_SECURITY_DIR = originalSecurityDir;
  }
});

/** What the app does: show the key, then turn Drive backups on. */
async function turnOn(): Promise<string> {
  const { handleGetRecoveryKey } = await import("../backup/backup-routes.js");
  const { turnOnDriveBackups } = await import("../backup/drive-backup.js");
  const { key } = (await (await handleGetRecoveryKey()).json()) as {
    key: string;
  };
  await turnOnDriveBackups();
  return key;
}

test("an upload that drops partway arrives whole, and the saved key opens it", async () => {
  const drive = await import("../backup/drive-backup.js");
  const key = await turnOn();
  const content = randomBytes(80 * 1024 * 1024);
  dropsLeft = 2;

  await drive.uploadDriveBackupIfDue(deps(), snapshot(content));

  expect(drive.driveUploadState().lastError).toBeNull();
  expect(dropsLeft).toBe(0);
  const [uploaded] = backupsInDrive();
  expect(uploaded!.name).toBe("backup-20261231-010654-131.vbundle.enc");
  const parentOf = (file?: FakeFile) =>
    files.find((f) => f.id === file?.parents?.[0]);
  expect(parentOf(uploaded)!.name).toBe("Ada");
  expect(parentOf(parentOf(uploaded))!.name).toBe("Vellum backups");
  const encrypted = join(root, "downloaded.vbundle.enc");
  const opened = join(root, "opened.vbundle");
  writeFileSync(encrypted, uploaded!.content);
  await decryptFile(encrypted, opened, parseRecoveryKey(key));
  expect(
    Buffer.from(await Bun.file(opened).arrayBuffer()).equals(content),
  ).toBe(true);
}, 30_000);

/** Upload one backup, then make it `days` old. */
async function uploadedDaysAgo(days: number): Promise<FakeFile> {
  const drive = await import("../backup/drive-backup.js");
  const before = files.length;
  await drive.uploadDriveBackupIfDue(deps(), snapshot(Buffer.from("old")));
  const file = files
    .slice(before)
    .find((f) => f.appProperties.vellumKind === "backup")!;
  file.createdTime = daysAgo(days);
  return file;
}

test("uploads every 30 days and keeps the newest two its own key opens", async () => {
  const drive = await import("../backup/drive-backup.js");
  await turnOn();
  const otherAssistants = await uploadedDaysAgo(400);
  const photo = addFile({ name: "holiday.jpg", createdTime: daysAgo(400) });
  rmSync(join(root, "backup.key"));
  await turnOn();
  const oldest = await uploadedDaysAgo(60);
  // The daily backup that checks this can run a few minutes early.
  const older = await uploadedDaysAgo(29.9);

  await drive.uploadDriveBackupIfDue(deps(), snapshot(Buffer.from("new")));
  expect(oldest.trashed).toBe(true);
  expect(older.trashed).toBe(false);
  expect(otherAssistants.trashed).toBe(false);
  expect(photo.trashed).toBe(false);
  expect(await drive.listDriveBackups(deps())).toHaveLength(2);

  const before = files.length;
  files.at(-1)!.createdTime = daysAgo(29);
  await drive.uploadDriveBackupIfDue(deps(), snapshot(Buffer.from("newer")));
  expect(files).toHaveLength(before);
});

test("a backup that arrives damaged never counts, and the next try clears it away", async () => {
  const drive = await import("../backup/drive-backup.js");
  await turnOn();
  const older = [await uploadedDaysAgo(60), await uploadedDaysAgo(30)];
  damageUploads = true;

  await drive.uploadDriveBackupIfDue(deps(), snapshot(Buffer.from("new")));

  expect(backupsInDrive()).toEqual(older);
  expect(drive.driveUploadState().lastError).toContain("damaged");
  const damaged = files.at(-1)!;
  damageUploads = false;

  await drive.uploadDriveBackupIfDue(deps(), snapshot(Buffer.from("new")));

  expect(damaged.trashed).toBe(true);
  expect(backupsInDrive()).toEqual([older[1]!, files.at(-1)!]);
  expect(drive.driveUploadState().lastError).toBeNull();
});

test("changing the account stops the running upload, and the new one gets its own", async () => {
  const drive = await import("../backup/drive-backup.js");
  await turnOn();
  dropsLeft = Infinity;
  const content = snapshot(randomBytes(40 * 1024 * 1024));
  const first = drive.uploadDriveBackupIfDue(deps(), content);
  while (!files.at(-1)?.content.length) await Bun.sleep(5);

  await drive.turnOnDriveBackups("other@example.com");
  await first;
  expect(drive.driveUploadState()).toEqual({
    uploading: false,
    progress: null,
    lastError: null,
  });
  expect(backupsInDrive()).toHaveLength(0);

  dropsLeft = 0;
  await drive.uploadDriveBackupIfDue(deps(), content);
  expect(backupsInDrive()).toHaveLength(1);
  expect(connections).toEqual(["google", "google@other%40example.com"]);
}, 30_000);

test("nothing goes to Drive until the owner has the key and turns it on", async () => {
  const drive = await import("../backup/drive-backup.js");
  const { createDriveSwitchHandler } =
    await import("../backup/backup-routes.js");

  const response = await createDriveSwitchHandler(deps())(
    new Request("http://gateway/v1/backups/drive", {
      method: "PUT",
      body: JSON.stringify({ enabled: true }),
    }),
  );
  await drive.uploadDriveBackupIfDue(deps(), snapshot(Buffer.from("new")));

  expect(response.status).toBe(409);
  expect(requests).toBe(0);
});
