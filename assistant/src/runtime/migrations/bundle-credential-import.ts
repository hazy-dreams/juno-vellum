/** Saves the logins a `.vbundle` carries into the credential store. */

import { credentialKey } from "../../security/credential-key.js";
import { bulkSetSecureKeysAsync } from "../../security/secure-keys.js";
import { getLogger } from "../../util/logger.js";

const log = getLogger("bundle-credential-import");

/**
 * CES account prefix for platform-identity (`vellum:*`) credentials. These
 * belong to the assistant they were issued to, so a bundle's copies must not
 * overwrite the target's own.
 */
const PLATFORM_CREDENTIAL_PREFIX = credentialKey("vellum", "");

export interface CredentialImportSummary {
  total: number;
  succeeded: number;
  failed: number;
  failedAccounts: string[];
  skippedPlatform: number;
}

/**
 * Save a bundle's credentials, except platform-identity ones, and report how
 * many were saved. Never throws: the workspace is already replaced by now, so
 * the caller reports the failed accounts instead of failing the import.
 */
export async function importBundleCredentialsIntoCes(
  bundleCredentials: Array<{ account: string; value: string }>,
): Promise<CredentialImportSummary | undefined> {
  if (bundleCredentials.length === 0) {
    return undefined;
  }
  const userCredentials = bundleCredentials.filter(
    (c) => !c.account.startsWith(PLATFORM_CREDENTIAL_PREFIX),
  );

  let failedAccounts: string[] = [];
  if (userCredentials.length > 0) {
    try {
      const results = await bulkSetSecureKeysAsync(userCredentials);
      failedAccounts = results.filter((r) => !r.ok).map((r) => r.account);
    } catch (err) {
      log.warn({ err }, "Credential import failed entirely");
      failedAccounts = userCredentials.map((c) => c.account);
    }
  }

  const summary: CredentialImportSummary = {
    total: userCredentials.length,
    succeeded: userCredentials.length - failedAccounts.length,
    failed: failedAccounts.length,
    failedAccounts,
    skippedPlatform: bundleCredentials.length - userCredentials.length,
  };
  log[summary.failed > 0 ? "warn" : "info"](
    summary,
    "Credential import complete",
  );
  return summary;
}
