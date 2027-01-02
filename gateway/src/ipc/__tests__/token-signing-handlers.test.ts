import { beforeEach, describe, expect, test } from "bun:test";

import { validateEdgeToken } from "../../auth/token-exchange.js";
import { initSigningKey } from "../../auth/token-service.js";
import { tokenSigningRoutes } from "../token-signing-handlers.js";

function route(method: string) {
  return tokenSigningRoutes.find((r) => r.method === method)!;
}

async function claimsFrom(method: string, params?: Record<string, unknown>) {
  const { token } = (await route(method).handler(params)) as { token: string };
  const result = validateEdgeToken(token);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.claims;
}

beforeEach(() => {
  initSigningKey(Buffer.from("test-signing-key-at-least-32-bytes-long"));
});

describe("tokens the assistant may ask for", () => {
  test("a speech relay token opens the speech relay only", async () => {
    expect(await claimsFrom("sign_speech_relay_token")).toMatchObject({
      sub: "svc:daemon:self",
      scope_profile: "speech_relay_v1",
    });
  });

  test("an OAuth grant names one connection and lives as long as asked", async () => {
    const claims = await claimsFrom("sign_oauth_proxy_grant", {
      connection: "google@user%40example.com",
      ttlSeconds: 60,
    });
    expect(claims).toMatchObject({
      sub: "local:self:oauth-proxy.google@user%40example.com",
      scope_profile: "oauth_proxy_v1",
    });
    expect(claims.exp - claims.iat!).toBe(60);
  });

  test("refuses a connection its subject cannot hold, and a long life", () => {
    const { schema } = route("sign_oauth_proxy_grant");
    for (const params of [
      { connection: "", ttlSeconds: 60 },
      { connection: "a:b", ttlSeconds: 60 },
      { connection: "google", ttlSeconds: 3601 },
    ]) {
      expect(schema!.safeParse(params).success).toBe(false);
    }
  });
});
