/**
 * Platform route handlers for the shared HTTP/IPC route table.
 *
 *   - platform_status (GET platform/status): aggregates platform context,
 *     credentials, assistant ID, and webhook secret. Velay tunnel status
 *     lives on the gateway (see gateway_status).
 *   - platform_verify_credential (POST platform/verify-credential): asks the
 *     platform whether the stored assistant API key authenticates.
 */

import {
  type PlatformCredentialVerificationStatus,
  type PlatformVerifyCredentialResponse,
  PlatformVerifyCredentialResponseSchema,
} from "@vellumai/service-contracts/platform-credential";
import { z } from "zod";

import {
  resolvePlatformOrganizationId,
  resolvePlatformUserId,
} from "../../config/platform-identity.js";
import { resolvePlatformCallbackRegistrationContext } from "../../inbound/platform-callback-registration.js";
import { credentialKey } from "../../security/credential-key.js";
import { getSecureKeyAsync } from "../../security/secure-keys.js";
import { getExistingDeviceId } from "../../util/device-id.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const PlatformStatusResponseSchema = z.object({
  isPlatform: z.boolean(),
  baseUrl: z.string(),
  assistantId: z.string(),
  hasAssistantApiKey: z
    .boolean()
    .nullable()
    .describe(
      "Whether a managed assistant API key is stored. Null when the credential store could not be read, which is not evidence that no key is stored.",
    ),
  hasWebhookSecret: z.boolean(),
  clientInstallationId: z.string().nullable(),
  available: z.boolean(),
  organizationId: z.string().nullable(),
  userId: z.string().nullable(),
});
type PlatformStatusResponse = z.infer<typeof PlatformStatusResponseSchema>;

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handlePlatformStatus(
  _args: RouteHandlerArgs,
): Promise<PlatformStatusResponse> {
  const context = await resolvePlatformCallbackRegistrationContext();

  const [organizationId, userId, webhookSecretRaw] = await Promise.all([
    resolvePlatformOrganizationId(),
    resolvePlatformUserId(),
    getSecureKeyAsync(credentialKey("vellum", "webhook_secret")),
  ]);

  const hasWebhookSecret = !!webhookSecretRaw;

  return {
    isPlatform: context.isPlatform,
    baseUrl: context.platformBaseUrl,
    assistantId: context.assistantId,
    hasAssistantApiKey: context.hasAssistantApiKey,
    hasWebhookSecret,
    clientInstallationId: getExistingDeviceId(),
    available: context.enabled,
    organizationId: organizationId || null,
    userId: userId || null,
  };
}

/**
 * Ask the platform whether the stored managed credential authenticates.
 * Nothing is stored: each caller that needs the answer asks, so there is no
 * verdict to go stale.
 *
 * Never throws: an unsettled answer is `"unknown"`, which no caller treats as
 * evidence of a dead credential.
 */
async function verifyStoredCredential(): Promise<PlatformCredentialVerificationStatus> {
  try {
    const { checkAssistantApiKey } =
      await import("../../credential-health/credential-health-service.js");
    const result = await checkAssistantApiKey();
    if (result === null) {
      // No platform identity at all, so there is nothing to verify.
      return "unknown";
    }
    if (result.status === "healthy") {
      return "valid";
    }
    if (result.status === "revoked" || result.status === "missing_token") {
      return "rejected";
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

async function handlePlatformVerifyCredential(
  _args: RouteHandlerArgs,
): Promise<PlatformVerifyCredentialResponse> {
  return { status: await verifyStoredCredential() };
}

// ---------------------------------------------------------------------------
// Route definitions
// ---------------------------------------------------------------------------

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "platform_status",
    endpoint: "platform/status",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Get platform deployment context and connection status",
    description:
      "Aggregates platform context, credentials, assistant ID, and webhook secret. Velay tunnel status is reported separately by gateway_status.",
    tags: ["platform"],
    handler: handlePlatformStatus,
    responseBody: PlatformStatusResponseSchema,
  },
  {
    operationId: "platform_verify_credential",
    endpoint: "platform/verify-credential",
    method: "POST",
    // The in-app repair calls this through the gateway with an actor token,
    // the same caller shape as platform_status, so it takes that route's
    // principal bundle. A local-only policy would 403 every browser repair
    // after it had already rotated and stored the replacement. Read scope:
    // the route performs a check and mutates nothing.
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Verify the Vellum-managed credential against the platform",
    description:
      "Asks the platform whether the stored assistant API key authenticates. POST because it performs a check; the result is returned, not stored.",
    tags: ["platform"],
    handler: handlePlatformVerifyCredential,
    responseBody: PlatformVerifyCredentialResponseSchema,
  },
];
