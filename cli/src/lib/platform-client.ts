import {
  chmodSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  existsSync,
  mkdirSync,
} from "fs";
import { join, dirname } from "path";

import { getLockfilePlatformBaseUrl } from "./assistant-config.js";
import { getConfigDir, getConfigDirs } from "./environments/paths.js";
import { getCurrentEnvironment } from "./environments/resolve.js";
import { loopbackSafeFetch } from "./loopback-fetch.js";

function getPlatformTokenPath(): string {
  return join(getConfigDir(getCurrentEnvironment()), "platform-token");
}

/**
 * Resolve the platform API base URL. Resolution order:
 *   1. `platformBaseUrl` persisted on the lockfile by
 *      {@link syncConfigToLockfile} when the active assistant was last
 *      hatched/waked. This is the source of truth for "what URL does the
 *      currently-active assistant target" — reading the workspace
 *      `config.json` directly is incorrect for multi-instance and
 *      non-production XDG layouts because the CLI process has no way to
 *      know which instance to read from without first consulting the
 *      lockfile anyway.
 *   2. `VELLUM_PLATFORM_URL` env var (explicit override, e.g. in CI).
 *   3. The current environment's seed URL (e.g. `https://dev-platform.vellum.ai`
 *      for `VELLUM_ENVIRONMENT=dev`, `https://platform.vellum.ai` for prod).
 *      This makes the CLI environment-aware when no lockfile entry exists yet.
 */
export function getPlatformUrl(): string {
  const lockfileUrl = getLockfilePlatformBaseUrl();
  return (
    lockfileUrl ||
    process.env.VELLUM_PLATFORM_URL?.trim() ||
    getCurrentEnvironment().platformUrl
  );
}

/**
 * Resolve the web app (Next.js) base URL for browser-facing pages like
 * `/account/login`. Mirrors `VellumEnvironment.resolvedWebURL` on the
 * Swift side.
 *
 * Resolution order:
 *   1. `VELLUM_WEB_URL` env var (explicit override)
 *   2. The current environment's seed web URL
 */
export function getWebUrl(): string {
  return process.env.VELLUM_WEB_URL?.trim() || getCurrentEnvironment().webUrl;
}

export function readPlatformToken(): string | null {
  for (const dir of getConfigDirs(getCurrentEnvironment())) {
    try {
      return readFileSync(join(dir, "platform-token"), "utf-8").trim();
    } catch {
      // Try the next compatible location.
    }
  }
  return null;
}

export function savePlatformToken(token: string): void {
  const tokenPath = getPlatformTokenPath();
  const dir = dirname(tokenPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
}

export function clearPlatformToken(): void {
  try {
    unlinkSync(getPlatformTokenPath());
  } catch {
    // already doesn't exist
  }
}

const VAK_PREFIX = "vak_";

/**
 * Sync helper – returns only the token-based auth header.
 *
 * Used internally by {@link fetchOrganizationId} (which cannot call the
 * async {@link authHeaders} without creating a cycle) and by functions
 * that already have an org ID in hand.
 */
function tokenAuthHeader(token: string): Record<string, string> {
  if (token.startsWith(VAK_PREFIX)) {
    return { Authorization: `Bearer ${token}` };
  }
  return { "X-Session-Token": token };
}

export function authHeadersForKnownOrganization(
  token: string,
  organizationId: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...tokenAuthHeader(token),
  };
  if (!token.startsWith(VAK_PREFIX)) {
    headers["Vellum-Organization-Id"] = organizationId;
  }
  return headers;
}

/** Module-level cache for org IDs to avoid redundant fetches in polling loops. */
const orgIdCache = new Map<string, { orgId: string; expiresAt: number }>();
const ORG_ID_CACHE_TTL_MS = 60_000;

/**
 * Returns the full set of headers needed for an authenticated platform
 * API request:
 *
 * - `Content-Type: application/json`
 * - The appropriate auth header (`Authorization: Bearer` for `vak_`
 *   API keys, `X-Session-Token` for session tokens).
 * - `Vellum-Organization-Id` – fetched from the platform.  Only
 *   included for session-token callers; API keys are already org-scoped.
 *
 * The org ID is cached per (token, platformUrl) for 60 seconds to avoid
 * redundant HTTP requests in tight polling loops.
 *
 * Auth errors (401 / 403) from the org-ID fetch are wrapped in a
 * user-friendly Error message before re-throwing, so callers can surface
 * a useful message without doing their own classification.
 */
export async function authHeaders(
  token: string,
  platformUrl?: string,
): Promise<Record<string, string>> {
  const base: Record<string, string> = {
    "Content-Type": "application/json",
    ...tokenAuthHeader(token),
  };

  if (token.startsWith(VAK_PREFIX)) {
    // API keys are org-scoped – no need to fetch the org ID.
    return base;
  }

  const cacheKey = `${token}::${platformUrl ?? ""}`;
  const cached = orgIdCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { ...base, "Vellum-Organization-Id": cached.orgId };
  }

  try {
    const orgId = await fetchOrganizationId(token, platformUrl);
    orgIdCache.set(cacheKey, {
      orgId,
      expiresAt: Date.now() + ORG_ID_CACHE_TTL_MS,
    });
    return { ...base, "Vellum-Organization-Id": orgId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("401") || msg.includes("403")) {
      throw new Error(
        "Authentication failed. The saved platform token is invalid or expired.",
      );
    }
    throw new Error(`Failed to fetch organization: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// Credential reading from running assistant via gateway
// ---------------------------------------------------------------------------

export interface GatewayCredentialResult {
  /** The credential value, if found. */
  value: string | null;
  /** True when the gateway/daemon was unreachable (network error, timeout, etc.). */
  unreachable: boolean;
}

/**
 * Read an existing credential from the assistant's secret store via the
 * gateway-proxied `POST /v1/secrets/read` endpoint (with `reveal: true`).
 *
 * Returns a result distinguishing "key not found" (`value: null,
 * unreachable: false`) from "gateway unreachable" (`value: null,
 * unreachable: true`). Callers should only reprovision when the gateway
 * is reachable: the platform keeps the outgoing key valid for a grace
 * period, so reprovisioning while the gateway is down does not break the
 * assistant immediately, but it starts a clock on a key the caller cannot
 * yet replace.
 *
 * Never throws.
 */
export async function readGatewayCredential(
  gatewayUrl: string,
  name: string,
  bearerToken?: string,
): Promise<GatewayCredentialResult> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (bearerToken) {
      headers["Authorization"] = `Bearer ${bearerToken}`;
    }

    const response = await loopbackSafeFetch(`${gatewayUrl}/v1/secrets/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "credential", name, reveal: true }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      // 5xx means the gateway/daemon backend is down — treat as unreachable
      // so callers don't rotate away from a working key they cannot replace.
      return { value: null, unreachable: response.status >= 500 };
    }

    const json = (await response.json()) as {
      found: boolean;
      value?: string;
      unreachable?: boolean;
    };
    // The daemon's /v1/secrets/read returns `unreachable: true` when the
    // credential backend (CES) can't be reached. Respect that signal.
    if (json.unreachable) {
      return { value: null, unreachable: true };
    }
    return {
      value: json.found && json.value ? json.value : null,
      unreachable: false,
    };
  } catch {
    // Network error, timeout, or gateway down
    return { value: null, unreachable: true };
  }
}

const PLATFORM_FETCH_TIMEOUT_MS = 10_000;

interface OrganizationListResponse {
  results: { id: string; name: string }[];
}

export async function fetchOrganizationId(
  token: string,
  platformUrl?: string,
): Promise<string> {
  const resolvedUrl = platformUrl || getPlatformUrl();
  const url = `${resolvedUrl}/v1/organizations/`;

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    PLATFORM_FETCH_TIMEOUT_MS,
  );

  try {
    const response = await loopbackSafeFetch(url, {
      signal: controller.signal,
      headers: { ...tokenAuthHeader(token) },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch organizations from ${resolvedUrl} (${response.status}). Try logging in again.`,
      );
    }

    const body = (await response.json()) as OrganizationListResponse;
    const orgId = body.results?.[0]?.id;
    if (!orgId) {
      throw new Error("No organization found for this account.");
    }
    return orgId;
  } finally {
    clearTimeout(timeoutId);
  }
}
