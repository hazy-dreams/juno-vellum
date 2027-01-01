/**
 * JWT bearer auth middleware for the runtime HTTP server.
 *
 * Extracts `Authorization: Bearer <token>`, verifies the JWT, and
 * builds an AuthContext from the claims.
 *
 * Only accepts tokens minted for the assistant (`vellum-daemon`). A client's
 * own token (`vellum-gateway`) works at the gateway, which verifies it and
 * mints the one sent here.
 */

import { getLogger } from "../../util/logger.js";
import { extractBearerToken } from "../middleware/auth.js";
import { buildAuthContext } from "./context.js";
import { verifyToken } from "./token-service.js";
import type { AuthContext } from "./types.js";

const log = getLogger("auth-middleware");

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export type AuthenticateResult =
  | { ok: true; context: AuthContext }
  | { ok: false; response: Response };

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Authenticate an incoming HTTP request via JWT bearer token.
 *
 * Returns an AuthContext on success, or an error Response on failure.
 * The caller should return the error Response directly to the client.
 */
export function authenticateRequest(req: Request): AuthenticateResult {
  const rawToken = extractBearerToken(req);
  if (!rawToken) {
    log.warn(
      { reason: "missing_token", path: new URL(req.url).pathname },
      "Auth denied: missing Authorization header",
    );
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: "Missing Authorization header",
          },
        },
        { status: 401 },
      ),
    };
  }

  const path = new URL(req.url).pathname;

  const verifyResult = verifyToken(rawToken, "vellum-daemon");
  if (!verifyResult.ok) {
    // Stale policy epoch gets a specific error code so clients can refresh
    if (verifyResult.reason === "stale_policy_epoch") {
      log.warn(
        { reason: "stale_policy_epoch", path },
        "Auth denied: stale policy epoch",
      );
      return {
        ok: false,
        response: Response.json(
          {
            error: {
              code: "refresh_required",
              message: "Token policy epoch is stale; refresh required",
            },
          },
          { status: 401 },
        ),
      };
    }

    log.warn(
      { reason: verifyResult.reason, path },
      "Auth denied: JWT verification failed",
    );
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: `Invalid token: ${verifyResult.reason}`,
          },
        },
        { status: 401 },
      ),
    };
  }

  // Build normalized AuthContext from verified claims
  const contextResult = buildAuthContext(verifyResult.claims);
  if (!contextResult.ok) {
    log.warn(
      { reason: contextResult.reason, path, sub: verifyResult.claims.sub },
      "Auth denied: invalid JWT claims",
    );
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: `Invalid token claims: ${contextResult.reason}`,
          },
        },
        { status: 401 },
      ),
    };
  }

  return { ok: true, context: contextResult.context };
}
