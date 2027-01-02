import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const gatewayCalls: string[] = [];

mock.module("../../../ipc/gateway-client.js", () => ({
  ipcCallPersistent: async (method: string) => {
    gatewayCalls.push(method);
    return { token: `token-${gatewayCalls.length}` };
  },
}));

import {
  mapVelayError,
  probeVelayRejection,
  resolveSpeechRelayConnection,
} from "../vellum-speech-relay-connection.js";

describe("resolveSpeechRelayConnection", () => {
  const originalEnv = process.env.GATEWAY_INTERNAL_URL;

  beforeEach(() => {
    gatewayCalls.length = 0;
    delete process.env.GATEWAY_INTERNAL_URL;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.GATEWAY_INTERNAL_URL;
    } else {
      process.env.GATEWAY_INTERNAL_URL = originalEnv;
    }
  });

  test("resolves the gateway origin and asks it for a token per dial", async () => {
    process.env.GATEWAY_INTERNAL_URL = "http://gateway:7822/";

    const connection = resolveSpeechRelayConnection();
    expect(connection.httpBaseUrl).toBe("http://gateway:7822");
    expect(connection.wsBaseUrl).toBe("ws://gateway:7822");
    expect(await connection.getToken()).toBe("token-1");
    expect(await connection.getToken()).toBe("token-2");
    expect(gatewayCalls).toEqual([
      "sign_speech_relay_token",
      "sign_speech_relay_token",
    ]);
  });
});

describe("mapVelayError", () => {
  test("maps the relay contract's codes onto categories", () => {
    expect(mapVelayError({ code: "invalid_key" })).toMatchObject({
      category: "auth",
      message: expect.stringContaining("VELAY_BASE_URL"),
    });
    expect(
      mapVelayError({ code: "missing_platform_connection" }),
    ).toMatchObject({
      category: "auth",
      message: expect.stringContaining("another speech provider"),
    });
    expect(mapVelayError({ code: "invalid_token" })).toMatchObject({
      category: "auth",
      message: expect.stringContaining("restart the assistant"),
    });
    expect(mapVelayError({ code: "insufficient_balance" })).toMatchObject({
      category: "provider-error",
      message: expect.stringContaining("credits"),
    });
    expect(mapVelayError({ code: "provider_unreachable" }).category).toBe(
      "provider-error",
    );
    expect(mapVelayError({ code: "upstream_error" }).category).toBe(
      "provider-error",
    );
    expect(mapVelayError({ code: "novel_code", detail: "what" })).toMatchObject(
      {
        category: "provider-error",
        message: expect.stringContaining("novel_code"),
      },
    );
  });
});

describe("probeVelayRejection", () => {
  const connection = {
    httpBaseUrl: "http://gateway.test",
    wsBaseUrl: "ws://gateway.test",
    getToken: async () => "a key",
  };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns the JSON rejection body", async () => {
    let probed = "";
    globalThis.fetch = (async (url: string) => {
      probed = url;
      return new Response(
        JSON.stringify({ code: "invalid_key", detail: "nope" }),
        { status: 401 },
      );
    }) as unknown as typeof fetch;

    expect(
      await probeVelayRejection(connection, "/x", { model: "aura" }),
    ).toEqual({ code: "invalid_key", detail: "nope" });
    expect(probed).toBe("http://gateway.test/x?key=a+key&model=aura");
  });

  test("returns null on the gateway's gate-passed 426", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ code: "upgrade_required", detail: "connect via WS" }),
        { status: 426 },
      )) as unknown as typeof fetch;

    expect(await probeVelayRejection(connection, "/x")).toBeNull();
  });

  test("returns null when the gateway signs no token", async () => {
    const getToken = async () => {
      throw new Error("gateway down");
    };

    expect(
      await probeVelayRejection({ ...connection, getToken }, "/x"),
    ).toBeNull();
  });

  test("returns null when the probe itself fails", async () => {
    globalThis.fetch = (async () => {
      throw new Error("refused");
    }) as unknown as typeof fetch;

    expect(await probeVelayRejection(connection, "/x")).toBeNull();
  });
});
