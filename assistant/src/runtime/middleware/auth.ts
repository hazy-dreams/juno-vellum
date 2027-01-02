/** Auth middleware: bearer token parsing and the loopback address check. */

/** Unwrap IPv4-mapped IPv6 (e.g. ::ffff:10.0.0.1) to its IPv4 part. */
function unwrapV4Mapped(addr: string): string {
  const v4Mapped = addr.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  return v4Mapped ? v4Mapped[1] : addr;
}

/**
 * Determine whether an IP address string is a loopback address —
 * 127.0.0.0/8, ::1, or their IPv4-mapped IPv6 forms.
 */
export function isLoopbackAddress(addr: string): boolean {
  const normalized = unwrapV4Mapped(addr);

  if (normalized.includes(".")) {
    const parts = normalized.split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
      return false;
    }
    // Loopback: 127.0.0.0/8
    return parts[0] === 127;
  }

  return normalized.toLowerCase() === "::1";
}

/**
 * Extract and validate a bearer token from the Authorization header.
 * Returns the token string if present, or null.
 *
 * The scheme is matched case-insensitively, per RFC 7235 and to match the
 * gateway's own parsing. An empty credential returns null.
 */
export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.get("authorization");
  if (!authHeader?.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  return authHeader.slice(7) || null;
}
