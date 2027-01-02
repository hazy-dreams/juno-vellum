import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setOverridesForTesting } from "../../__tests__/feature-flag-test-helpers.js";
import {
  ASSISTANT_URL,
  type RuntimeTestServer,
  serveRuntime,
} from "./runtime-test-server.js";
import {
  mintActorToken,
  mintGatewayToken,
  upgradeHeaders,
  waitForClose,
} from "./runtime-ws-test-utils.js";

describe("RuntimeHttpServer /v1/desktop/stream upgrade", () => {
  let server: RuntimeTestServer;
  const originalContainerized = process.env.IS_CONTAINERIZED;
  const originalPlatform = process.env.IS_PLATFORM;

  beforeEach(async () => {
    server = await serveRuntime();
    process.env.IS_PLATFORM = "true";
  });

  afterEach(async () => {
    await server.stop();
    if (originalContainerized === undefined) {
      delete process.env.IS_CONTAINERIZED;
    } else {
      process.env.IS_CONTAINERIZED = originalContainerized;
    }
    if (originalPlatform === undefined) {
      delete process.env.IS_PLATFORM;
    } else {
      process.env.IS_PLATFORM = originalPlatform;
    }
    setOverridesForTesting({});
  });

  test("refuses a missing or non-gateway token with 401", async () => {
    const missing = await server.fetch(`${ASSISTANT_URL}/v1/desktop/stream`, {
      headers: upgradeHeaders,
    });
    expect(missing.status).toBe(401);

    const actor = await server.fetch(
      `${ASSISTANT_URL}/v1/desktop/stream?token=${mintActorToken()}`,
      { headers: upgradeHeaders },
    );
    expect(actor.status).toBe(401);
  });

  test("upgrades a gateway request and reports the feature gate as close code 4008", async () => {
    // The test daemon is not containerized, so the socket opens and is then
    // closed by the desktop-stream open handler rather than refused pre-upgrade.
    const ws = server.openWebSocket(
      `/v1/desktop/stream?token=${encodeURIComponent(mintGatewayToken())}`,
    );
    const closed = await waitForClose(ws);
    expect(closed.code).toBe(4008);
    expect(closed.reason).toBe(
      "Virtual desktop is available only on enabled platform-hosted assistants",
    );
  });
  for (const flag of [false, undefined]) {
    test(`refuses a containerized stream with a disabled or missing flag (${flag})`, async () => {
      process.env.IS_CONTAINERIZED = "true";
      setOverridesForTesting(
        flag === undefined ? {} : { "assistant-desktop": flag },
      );
      const ws = server.openWebSocket(
        `/v1/desktop/stream?token=${encodeURIComponent(mintGatewayToken())}`,
      );
      const closed = await waitForClose(ws);
      expect(closed.code).toBe(4008);
      expect(closed.reason).toBe(
        "Virtual desktop is available only on enabled platform-hosted assistants",
      );
    });
  }
});

test("self-hosted containers cannot stream with the feature flag enabled", async () => {
  const originalPlatform = process.env.IS_PLATFORM;
  const originalContainerized = process.env.IS_CONTAINERIZED;
  const server = await serveRuntime();
  try {
    process.env.IS_PLATFORM = "false";
    process.env.IS_CONTAINERIZED = "true";
    setOverridesForTesting({ "assistant-desktop": true });
    const ws = server.openWebSocket(
      `/v1/desktop/stream?token=${encodeURIComponent(mintGatewayToken())}`,
    );
    expect((await waitForClose(ws)).code).toBe(4008);
  } finally {
    await server.stop();
    if (originalPlatform === undefined) {
      delete process.env.IS_PLATFORM;
    } else {
      process.env.IS_PLATFORM = originalPlatform;
    }
    if (originalContainerized === undefined) {
      delete process.env.IS_CONTAINERIZED;
    } else {
      process.env.IS_CONTAINERIZED = originalContainerized;
    }
    setOverridesForTesting({});
  }
});
