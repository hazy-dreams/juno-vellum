/**
 * Contacts and permissions in backups, through the same requests a backup and a
 * restore make. The assistant is stood in for by handing back what it was sent.
 */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod";

import "./test-preload.js";

const fetchMock = mock(
  async (_input: string | URL | Request, _init?: RequestInit) => new Response(),
);
mock.module("../fetch.js", () => ({ fetchImpl: fetchMock }));

const { initSigningKey } = await import("../auth/token-service.js");
const { getGatewayDb, initGatewayDb, resetGatewayDb } =
  await import("../db/connection.js");
const schema = await import("../db/schema.js");
const { createRestoreBackupHandler } =
  await import("../backup/backup-routes.js");
const { loadConfig } = await import("../config.js");
const { createMigrationExportProxyHandler } =
  await import("../http/routes/migration-proxy.js");
const { seedActorToken, seedContact } =
  await import("./helpers/contact-fixtures.js");

initSigningKey(Buffer.from("test-signing-key-at-least-32-bytes-long"));
const config = loadConfig();

function seedChannel(contactId: string, address: string, status = "active") {
  getGatewayDb()
    .insert(schema.contactChannels)
    .values({
      id: `channel-${contactId}`,
      contactId,
      type: contactId === "owner" ? "vellum" : "telegram",
      address,
      status,
      verifiedAt: 1,
      createdAt: 1,
    })
    .run();
}

/** Everything a restore should bring back, and the paired devices it shouldn't. */
function current() {
  const db = getGatewayDb();
  return {
    contacts: db.select().from(schema.contacts).all(),
    channels: db.select().from(schema.contactChannels).all(),
    rules: db.select().from(schema.trustRules).all(),
    limits: db.select().from(schema.autoApproveThresholds).all(),
    chatLimits: db.select().from(schema.conversationThresholdOverrides).all(),
    admission: db.select().from(schema.channelAdmissionPolicy).all(),
    channelLimits: db.select().from(schema.channelPermissionOverrides).all(),
    plugins: db.select().from(schema.pluginIngressApprovals).all(),
    devices: db.select().from(schema.actorTokenRecords).all(),
  };
}

function clear() {
  const db = getGatewayDb();
  for (const table of [
    schema.contacts,
    schema.trustRules,
    schema.autoApproveThresholds,
    schema.conversationThresholdOverrides,
    schema.channelAdmissionPolicy,
    schema.channelPermissionOverrides,
    schema.pluginIngressApprovals,
    schema.actorTokenRecords,
  ]) {
    db.delete(table).run();
  }
}

/** What the gateway hands the assistant to put in a backup. */
async function backUp(): Promise<string> {
  await createMigrationExportProxyHandler(config)(
    new Request("http://gateway/v1/migrations/export", { method: "POST" }),
  );
  const [url, init] = fetchMock.mock.lastCall!;
  const sent = await new Request(url, init).json();
  return z.object({ gatewayData: z.string() }).parse(sent).gatewayData;
}

function restore(answer: object): Promise<Response> {
  fetchMock.mockResolvedValueOnce(Response.json(answer));
  return createRestoreBackupHandler(config)(
    new Request("http://gateway/v1/backups/restore", {
      method: "POST",
      body: JSON.stringify({ path: "/one.vbundle" }),
    }),
  );
}

beforeEach(async () => {
  await initGatewayDb();
  clear();
  const db = getGatewayDb();
  seedContact({ id: "owner", role: "guardian", principalId: "old-owner" });
  seedChannel("owner", "old-owner");
  seedContact({ id: "friend" });
  seedChannel("friend", "1001");
  seedContact({ id: "pest" });
  seedChannel("pest", "1002", "blocked");
  seedActorToken({ id: "old-mac", principalId: "old-owner" });
  db.insert(schema.trustRules)
    .values({
      id: "rule",
      tool: "bash",
      pattern: "git push",
      risk: "high",
      description: "Pushes",
      origin: "user_defined",
      userModified: true,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    })
    .run();
  db.insert(schema.autoApproveThresholds).values({ interactive: "low" }).run();
  db.insert(schema.conversationThresholdOverrides)
    .values({ conversationId: "chat", threshold: "none" })
    .run();
  db.insert(schema.channelAdmissionPolicy)
    .values({ channelType: "telegram", policy: "guardian_only", updatedAt: 1 })
    .run();
  db.insert(schema.channelPermissionOverrides)
    .values({
      scope: "adapter",
      adapter: "telegram",
      contactType: "guardian",
      threshold: "low",
      updatedAt: 1,
    })
    .run();
  db.insert(schema.pluginIngressApprovals)
    .values({
      plugin: "orbit",
      digest: "abc",
      approvedAt: 1,
      approvedBy: "old-owner",
    })
    .run();
});

afterEach(() => {
  resetGatewayDb();
});

/** What a new assistant holds: another owner id, its own device, nobody else. */
function becomeNewAssistant() {
  clear();
  seedContact({ id: "owner", role: "guardian", principalId: "new-owner" });
  seedChannel("owner", "new-owner");
  seedActorToken({ id: "new-mac", principalId: "new-owner" });
}

test("a new assistant gets everyone and everything back, and knows its owner", async () => {
  const before = current();
  const gatewayData = await backUp();
  becomeNewAssistant();
  const { devices } = current();

  const response = await restore({ restoredFiles: 3, gatewayData });

  expect(await response.json()).toEqual({ restoredFiles: 3 });
  const asNewOwner = JSON.parse(
    JSON.stringify(before).replaceAll("old-owner", "new-owner"),
  );
  expect(current()).toEqual({ ...asNewOwner, devices });
});

test("restoring over an assistant undoes what changed since the backup", async () => {
  const before = current();
  const gatewayData = await backUp();
  const db = getGatewayDb();
  db.delete(schema.contacts).where(eq(schema.contacts.id, "friend")).run();
  db.update(schema.contactChannels)
    .set({ status: "active" })
    .where(eq(schema.contactChannels.contactId, "pest"))
    .run();
  seedContact({ id: "newcomer" });
  db.update(schema.autoApproveThresholds).set({ interactive: "high" }).run();
  db.delete(schema.conversationThresholdOverrides).run();

  await restore({ gatewayData });

  expect(current()).toEqual(before);
});

test("a backup without contacts and permissions leaves them alone", async () => {
  const before = current();
  const response = await restore({ restoredFiles: 3 });
  expect(await response.json()).toEqual({ restoredFiles: 3 });
  expect(current()).toEqual(before);
});

test("contacts and permissions that can't be restored change nothing, and it says so", async () => {
  const before = current();
  const data = JSON.parse(await backUp());
  // Fails on the last table, after the others were replaced.
  data.tables.pluginIngressApprovals = [{ plugin: "orbit" }];

  const response = await restore({ gatewayData: JSON.stringify(data) });

  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    message: expect.stringContaining("contacts and permissions were not"),
  });
  expect(current()).toEqual(before);
});
