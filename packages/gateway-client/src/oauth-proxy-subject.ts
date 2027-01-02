/**
 * Who a request through the OAuth passthrough speaks for: one connection,
 * named `provider` or `provider@account` with the account percent-encoded.
 * The gateway names the connection when it signs a grant, and the assistant
 * accepts the grant for that connection only.
 */
export function oauthProxySubject(connection: string): string {
  return `local:self:oauth-proxy.${connection}`;
}

/** The connection `subject` names, or null when it isn't a passthrough grant. */
export function oauthProxyConnection(subject: string): string | null {
  return /^local:[^:]+:oauth-proxy\.([^:]+)$/.exec(subject)?.[1] ?? null;
}
