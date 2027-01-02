/**
 * Edge tokens: checking the ones clients send, minting the ones the gateway
 * hands out itself, and naming a token's owner to the assistant.
 */

import { oauthProxySubject } from "@vellumai/gateway-client";

import { getLogger } from "../logger.js";
import type { AssistantCaller } from "../runtime/assistant-line.js";

import { CURRENT_POLICY_EPOCH } from "./policy.js";
import { parseSub } from "./subject.js";
import { mintToken, verifyToken, type VerifyResult } from "./token-service.js";
import type { TokenClaims } from "./types.js";

const log = getLogger("token-exchange");

// ---------------------------------------------------------------------------
// Edge token validation
// ---------------------------------------------------------------------------

/**
 * Validate a JWT edge token intended for the gateway (aud=vellum-gateway).
 *
 * Returns the verified claims on success, or a structured error on failure.
 * Pass `allowExpired: true` to accept expired-but-otherwise-valid tokens
 * (signature, audience, and policy epoch are still checked). This is used
 * by the refresh endpoint so clients can obtain new credentials even after
 * the access token has expired.
 */
export function validateEdgeToken(
  token: string,
  opts?: { allowExpired?: boolean },
): VerifyResult {
  return verifyToken(token, "vellum-gateway", opts);
}

// ---------------------------------------------------------------------------
// Callers
// ---------------------------------------------------------------------------

/**
 * Rewrite an edge sub's assistant segment to 'self', the daemon's internal
 * scope constant. Service and unparseable subs become the gateway service sub.
 */
export function toDaemonSubject(edgeSub: string): string {
  const parsed = parseSub(edgeSub);

  if (!parsed.ok) {
    log.warn(
      { sub: edgeSub, reason: parsed.reason },
      "Failed to parse edge token sub, using gateway service sub",
    );
    return "svc:gateway:self";
  }

  switch (parsed.principalType) {
    case "actor":
      return `actor:self:${parsed.actorPrincipalId}`;
    case "local":
      return `local:self:${parsed.conversationId}`;
    default:
      return "svc:gateway:self";
  }
}

/** The owner of a checked edge token, as the assistant knows them. */
export function callerFromClaims(claims: TokenClaims): AssistantCaller {
  return {
    subject: toDaemonSubject(claims.sub),
    scopeProfile: claims.scope_profile,
  };
}

/**
 * The caller the daemon's OAuth passthrough answers to. It sends the request
 * signed in as the connected account, so the gateway never holds that account's
 * own token. `connection` is the passthrough's path segment: a provider, or
 * `provider@account` with the account percent-encoded.
 */
export function oauthProxyCaller(connection: string): AssistantCaller {
  return {
    subject: oauthProxySubject(connection),
    scopeProfile: "oauth_proxy_v1",
  };
}

// ---------------------------------------------------------------------------
// Gateway-minted edge tokens
// ---------------------------------------------------------------------------

/**
 * Mint a relay token for Twilio WebSocket connections.
 *
 * The gateway's relay/media-stream WS handlers validate these tokens via
 * {@link validateEdgeToken} (aud=vellum-gateway). Previously minted by the
 * daemon and embedded in TwiML; now minted by the gateway and injected into
 * the TwiML response before it reaches Twilio.
 *
 * sub=svc:gateway:self, scope_profile=gateway_service_v1
 */
export function mintRelayToken(): string {
  return mintToken({
    aud: "vellum-gateway",
    sub: "svc:gateway:self",
    scope_profile: "gateway_service_v1",
    policy_epoch: CURRENT_POLICY_EPOCH,
    ttlSeconds: 60,
  });
}

/**
 * Mint a JWT for embedding in browser-served UI pages (brain-graph).
 *
 * The daemon returns HTML containing a placeholder; the gateway replaces it
 * with this token before serving the page. Uses the ui_page_v1 scope profile
 * which grants only settings.read — the minimum needed for the brain-graph
 * data endpoint. 1-hour TTL gives users time to interact with the page.
 */
export function mintUiPageToken(): string {
  return mintToken({
    aud: "vellum-gateway",
    sub: "svc:gateway:self",
    scope_profile: "ui_page_v1",
    policy_epoch: CURRENT_POLICY_EPOCH,
    ttlSeconds: 3600,
  });
}

/** The only principal the speech relay accepts: the assistant itself. */
export const SPEECH_RELAY_SUB = "svc:daemon:self";

/**
 * Mint the token the assistant opens the speech relay with. It travels in the
 * URL, so it opens nothing else and is good for one dial.
 */
export function mintSpeechRelayToken(): string {
  return mintToken({
    aud: "vellum-gateway",
    sub: SPEECH_RELAY_SUB,
    scope_profile: "speech_relay_v1",
    policy_epoch: CURRENT_POLICY_EPOCH,
    ttlSeconds: 300,
  });
}

/**
 * Mint the grant a third-party CLI presents to the OAuth passthrough. It acts
 * as {@link oauthProxyCaller} for that one connection.
 */
export function mintOAuthProxyGrant(
  connection: string,
  ttlSeconds: number,
): string {
  const { subject, scopeProfile } = oauthProxyCaller(connection);
  return mintToken({
    aud: "vellum-gateway",
    sub: subject,
    scope_profile: scopeProfile,
    policy_epoch: CURRENT_POLICY_EPOCH,
    ttlSeconds,
  });
}
