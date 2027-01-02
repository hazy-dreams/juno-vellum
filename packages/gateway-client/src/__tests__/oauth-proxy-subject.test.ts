import { describe, expect, test } from "bun:test";

import {
  oauthProxyConnection,
  oauthProxySubject,
} from "../oauth-proxy-subject.js";

describe("oauthProxyConnection", () => {
  test.each(["google", "google@user%40example.com"])(
    "reads back the connection a grant was signed for: %s",
    (connection) => {
      expect(oauthProxyConnection(oauthProxySubject(connection))).toBe(
        connection,
      );
    },
  );

  test.each([
    "actor:self:user-123",
    "actor:self:oauth-proxy.google",
    "local:self:conv-xyz",
    "local:self:oauth-proxy.",
    "local:self:oauth-proxy.google:extra",
  ])("%s is not a grant", (subject) => {
    expect(oauthProxyConnection(subject)).toBeNull();
  });
});
