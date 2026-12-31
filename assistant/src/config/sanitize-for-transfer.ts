import {
  INGRESS_ASSISTANT_ID_KEY,
  INGRESS_LAST_TUNNEL_KEY,
  INGRESS_PAIRING_TUNNEL_KEY,
} from "@vellumai/service-contracts/ingress";
import { z } from "zod";

const JsonObjectSchema = z.record(z.string(), z.unknown());
const DesktopAutoOptOutSchema = z.object({ enabled: z.literal(false) });

/** Edits `parent[key]` if it is an object. Anything else is left as it is. */
function editObject(
  parent: Record<string, unknown>,
  key: string,
  edit: (value: Record<string, unknown>) => void,
): void {
  const parsed = JsonObjectSchema.safeParse(parent[key]);
  if (parsed.success) {
    edit(parsed.data);
    parent[key] = parsed.data;
  }
}

/**
 * Strips environment-specific fields from config JSON before transferring
 * between local and platform environments (teleport/restore).
 *
 * Fields removed or reset:
 * - `ingress.publicBaseUrl` → set to `""`
 * - `ingress.enabled` → deleted
 * - `ingress.publicBaseUrlManagedBy` → deleted
 * - `ingress.lastTunnel` → deleted
 * - `ingress.pairingTunnel` → deleted
 * - `ingress.assistantId` → deleted
 * - `telegram.registeredWebhookUrl` → deleted
 * - `daemon` → deleted entirely
 * - `logFile.dir` → deleted, so the destination logs to its own default
 * - `skills.load.extraDirs` → set to `[]`
 * - `hostBrowser.cdpInspect.desktopAuto` → deleted **only when the source
 *   either relies on the schema default or explicitly sets
 *   `enabled: true`**. An explicit `enabled: false` is preserved so a
 *   platform→local teleport doesn't silently re-enable auto-attach
 *   against the user's opt-out.
 */
export function sanitizeConfigForTransfer(configJson: string): string {
  let json: unknown;
  try {
    json = JSON.parse(configJson);
  } catch {
    return configJson;
  }
  const parsed = JsonObjectSchema.safeParse(json);
  if (!parsed.success) {
    return configJson;
  }
  const config = parsed.data;

  editObject(config, "ingress", (ingress) => {
    ingress.publicBaseUrl = "";
    delete ingress.enabled;
    delete ingress.publicBaseUrlManagedBy;
    // The remembered tunnels and the assistant they fronted belong to the
    // source host; carrying them over makes tunnel-status UIs name the old
    // deployment, and the pairing record would have the destination advertise
    // an address on the source's tailnet.
    delete ingress[INGRESS_LAST_TUNNEL_KEY];
    delete ingress[INGRESS_PAIRING_TUNNEL_KEY];
    delete ingress[INGRESS_ASSISTANT_ID_KEY];
  });

  // Strip the recorded Telegram webhook URL. It records where *this*
  // deployment pointed Telegram, so carrying it across a teleport would have
  // the destination compare its own registration against the source's address
  // and report a mismatch on a channel that is fine. Absent, the health sweep
  // reports unverified until the destination reconciles and records its own.
  editObject(config, "telegram", (telegram) => {
    delete telegram.registeredWebhookUrl;
  });

  delete config.daemon;

  // An absolute path on the source: a copy on the same machine would write
  // into the original's logs.
  editObject(config, "logFile", (logFile) => {
    delete logFile.dir;
  });

  editObject(config, "skills", (skills) => {
    editObject(skills, "load", (load) => {
      load.extraDirs = [];
    });
  });

  // Strip hostBrowser.cdpInspect.desktopAuto: the auto-attach-to-Chrome
  // behavior is gated on a macOS-originated turn; preserving a
  // source-host-derived `enabled: true` inside a Linux managed pod's
  // config is misleading and brittle. Preserve an explicit
  // `enabled: false` opt-out, though. The schema default is `true`,
  // so unconditionally stripping this subobject would re-enable
  // auto-attach after a platform→local teleport.
  editObject(config, "hostBrowser", (hostBrowser) => {
    editObject(hostBrowser, "cdpInspect", (cdpInspect) => {
      if (!DesktopAutoOptOutSchema.safeParse(cdpInspect.desktopAuto).success) {
        delete cdpInspect.desktopAuto;
      }
    });
  });

  return JSON.stringify(config, null, 2) + "\n";
}
