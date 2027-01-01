import { describe, expect, test } from "bun:test";

import { CALLER_HEADER } from "@vellumai/ipc-server-utils";

import { callerHeaders } from "../../__tests__/runtime-ws-test-utils.js";
import { readCaller } from "../caller.js";

const read = (headers: Record<string, string>) =>
  readCaller(new Request("http://assistant/v1/x", { headers }));

describe("readCaller", () => {
  test("an actor comes with their principal and scopes", () => {
    const caller = read(callerHeaders("actor:self:ada", "actor_client_v1"));
    expect(caller).toMatchObject({
      subject: "actor:self:ada",
      principalType: "actor",
      assistantId: "self",
      actorPrincipalId: "ada",
      scopeProfile: "actor_client_v1",
    });
    expect(caller?.scopes.has("chat.write")).toBe(true);
  });

  test("an OAuth passthrough grant opens nothing but the passthrough", () => {
    const caller = read(
      callerHeaders("local:self:oauth-proxy.google", "oauth_proxy_v1"),
    );
    expect([...(caller?.scopes ?? [])]).toEqual(["oauth.proxy"]);
  });

  test.each([
    ["no caller", {}],
    ["a client's own token", { authorization: "Bearer some.edge.token" }],
    ["not JSON", { [CALLER_HEADER]: "actor:self:ada" }],
    ["no profile", { [CALLER_HEADER]: '{"subject":"actor:self:ada"}' }],
    [
      "an unknown profile",
      callerHeaders("svc:gateway:self", "everything_v1" as never),
    ],
    ["an unknown kind of subject", callerHeaders("root", "local_v1")],
  ])("refuses %s", (_name, headers) => {
    expect(read(headers as Record<string, string>)).toBeNull();
  });
});
