/**
 * How a `.vbundle` carries the credential store: each login's value at
 * `credentials/<account>`, and every login's record together in one file next
 * to them. Importers never write anything under `credentials/` to disk.
 */

import {
  type CredentialRecord,
  CredentialRecordSchema,
} from "@vellumai/service-contracts/credential-rpc";
import { z } from "zod";

import { credentialKey } from "../../security/credential-key.js";
import { parseJsonSafe } from "../../util/json.js";
import { getLogger } from "../../util/logger.js";

const log = getLogger("bundle-credentials");

const CREDENTIALS_PREFIX = "credentials/";
const RECORDS_PATH = `${CREDENTIALS_PREFIX}records.json`;

export interface BundleCredential {
  account: string;
  value: string;
  /** Its id, and the tools and domains it may be used with. */
  record?: CredentialRecord;
}

export function bundleCredentialFiles(
  credentials: readonly BundleCredential[],
): Array<{ path: string; data: Uint8Array }> {
  const encoder = new TextEncoder();
  const files = credentials.map(({ account, value }) => ({
    path: `${CREDENTIALS_PREFIX}${account}`,
    data: encoder.encode(value),
  }));
  const records = credentials.flatMap(({ record }) => record ?? []);
  if (records.length > 0) {
    files.push({
      path: RECORDS_PATH,
      data: encoder.encode(JSON.stringify(records)),
    });
  }
  return files;
}

/** Read back what {@link bundleCredentialFiles} wrote, ignoring other paths. */
export function readBundleCredentials(
  files: Iterable<readonly [path: string, data: Uint8Array]>,
): BundleCredential[] {
  const decoder = new TextDecoder();
  const credentials: BundleCredential[] = [];
  let records = new Map<string, CredentialRecord>();
  for (const [path, data] of files) {
    if (path === RECORDS_PATH) {
      records = parseRecords(decoder.decode(data));
    } else if (
      path.startsWith(CREDENTIALS_PREFIX) &&
      path !== CREDENTIALS_PREFIX
    ) {
      credentials.push({
        account: path.slice(CREDENTIALS_PREFIX.length),
        value: decoder.decode(data),
      });
    }
  }
  return credentials.map((credential) => {
    const record = records.get(credential.account);
    return record ? { ...credential, record } : credential;
  });
}

function parseRecords(json: string): Map<string, CredentialRecord> {
  const parsed = z.array(CredentialRecordSchema).safeParse(parseJsonSafe(json));
  if (!parsed.success) {
    log.warn(
      { err: parsed.error },
      "Ignoring unreadable login records in bundle",
    );
    return new Map();
  }
  return new Map(
    parsed.data.map((record) => [
      credentialKey(record.service, record.field),
      record,
    ]),
  );
}
