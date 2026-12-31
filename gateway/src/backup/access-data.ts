/**
 * The contacts and permissions in a backup. The assistant builds and restores
 * backups but doesn't own this data, so the gateway hands it over with each
 * export request and takes it back from the answer to a restore. To the
 * assistant it is an opaque string.
 */

import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { findVellumGuardian } from "../auth/guardian-bootstrap.js";
import { bustGuardianIntegrityCache } from "../auth/guardian-integrity.js";
import { getGatewayDb } from "../db/connection.js";
import {
  autoApproveThresholds,
  channelAdmissionPolicy,
  channelPermissionOverrides,
  contactChannels,
  contacts,
  conversationThresholdOverrides,
  oneTimeMigrations,
  pluginIngressApprovals,
  trustRules,
} from "../db/schema.js";
import { ipcCallAssistant } from "../ipc/assistant-client.js";
import { getLogger } from "../logger.js";
import { invalidateAdmissionPolicyCache } from "../risk/admission-policy-cache.js";
import { invalidateTrustRuleCache } from "../risk/trust-rule-cache.js";

const log = getLogger("backup-access-data");

/**
 * Paired devices, invites and pending requests are left out, so an old backup
 * can't let anyone back in. A table comes after the ones it references.
 */
const TABLES: Record<string, SQLiteTable> = {
  contacts,
  contactChannels,
  trustRules,
  autoApproveThresholds,
  conversationThresholdOverrides,
  channelAdmissionPolicy,
  channelPermissionOverrides,
  pluginIngressApprovals,
  // So the next start updates restored rows from an older version.
  oneTimeMigrations,
};

const AccessDataSchema = z.object({
  ownerPrincipalId: z.string().nullable(),
  tables: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
});
type AccessData = z.infer<typeof AccessDataSchema>;

/** The body of an export request to the assistant. */
export async function exportRequestBody(): Promise<string> {
  const db = getGatewayDb();
  const data: AccessData = {
    ownerPrincipalId: (await findVellumGuardian())?.principalId ?? null,
    tables: Object.fromEntries(
      Object.entries(TABLES).map(([name, table]) => [
        name,
        db.select().from(table).all(),
      ]),
    ),
  };
  return JSON.stringify({ gatewayData: JSON.stringify(data) });
}

const RestoreAnswerSchema = z.looseObject({ gatewayData: z.string() });

/**
 * Restore the contacts and permissions in the assistant's answer to a restore,
 * and return the answer without them. Backups from before they were included
 * leave the current ones alone.
 */
export async function restoreAccessData(answer: unknown): Promise<unknown> {
  const parsed = RestoreAnswerSchema.safeParse(answer);
  if (!parsed.success) {
    return answer;
  }
  const { gatewayData, ...rest } = parsed.data;
  try {
    await replaceAccessData(AccessDataSchema.parse(JSON.parse(gatewayData)));
  } catch (err) {
    log.error({ err }, "Could not restore contacts and permissions");
    throw new Error(
      `The chats, memory and files were restored, but the contacts and permissions were not: ${err instanceof Error ? err.message : err}`,
    );
  }
  return rest;
}

/** {@link restoreAccessData} for a proxied response. */
export async function restoreAccessDataFrom(
  response: Response,
): Promise<Response> {
  if (!response.ok) {
    return response;
  }
  try {
    return Response.json(await restoreAccessData(await response.json()));
  } catch (err) {
    return Response.json(
      {
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      },
      { status: 500 },
    );
  }
}

async function replaceAccessData(data: AccessData): Promise<void> {
  // A new assistant knows its owner by another id than the one in the backup,
  // and the devices paired with it use the new one.
  const owner = (await findVellumGuardian())?.principalId;
  const withCurrentOwner = (value: unknown) =>
    owner && value !== null && value === data.ownerPrincipalId ? owner : value;

  getGatewayDb().transaction((tx) => {
    for (const [name, table] of Object.entries(TABLES)) {
      const rows = data.tables[name];
      if (!rows) {
        continue;
      }
      tx.delete(table).run();
      for (const row of rows) {
        tx.insert(table)
          .values(
            Object.fromEntries(
              Object.entries(row).map(([column, value]) => [
                column,
                withCurrentOwner(value),
              ]),
            ),
          )
          .run();
      }
    }
  });

  invalidateTrustRuleCache();
  invalidateAdmissionPolicyCache();
  bustGuardianIntegrityCache();
  void ipcCallAssistant("emit_event", {
    body: { kind: "contacts_changed" },
  }).catch(() => {});
}
