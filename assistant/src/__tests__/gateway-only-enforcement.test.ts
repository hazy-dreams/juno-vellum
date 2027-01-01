/**
 * Tests for gateway-only ingress enforcement in the runtime HTTP server.
 *
 * Verifies:
 * - Runtime does not expose any Telegram webhook ingress routes
 * - Direct Twilio webhook routes return 410
 * - Internal forwarding routes (gateway→runtime) still work
 * - Stream WebSocket upgrades need a gateway service token
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

const logMessages: { level: string; msg: string; args?: unknown }[] = [];

mock.module("../util/logger.js", () => ({
  getLogger: () =>
    new Proxy({} as Record<string, unknown>, {
      get: (_target, prop: string) => {
        if (prop === "child") {
          return () =>
            new Proxy({} as Record<string, unknown>, {
              get: () => () => {},
            });
        }
        return (...args: unknown[]) => {
          if (typeof args[0] === "string") {
            logMessages.push({ level: prop, msg: args[0] });
          } else if (typeof args[1] === "string") {
            logMessages.push({ level: prop, msg: args[1], args: args[0] });
          }
        };
      },
    }),
}));

// Mock Twilio provider
class MockTwilioVoiceProvider {
  static getAuthToken() {
    return "mock-auth-token";
  }
  static verifyWebhookSignature() {
    return true;
  }
  async initiateCall() {
    return { callSid: "CA_mock_sid" };
  }
  async endCall() {
    return;
  }
}
mock.module("../calls/twilio-provider.js", () => ({
  TwilioVoiceProvider: MockTwilioVoiceProvider,
}));

mock.module("../security/secure-keys.js", () => ({
  getProviderKeyAsync: () => Promise.resolve(null),
}));

// NOTE: Do NOT mock '../inbound/public-ingress-urls.js' here.
// Those are pure functions that derive URLs from the config object returned by
// loadConfig(). Mocking them at the module level leaks into other test files
// (e.g. ingress-url-consistency.test.ts) that need the real implementations,
// causing cross-test contamination.

// Mock the oauth callback registry
mock.module("../security/oauth-callback-registry.js", () => ({
  consumeCallback: () => true,
  consumeCallbackError: () => true,
}));

// Mock call-store so WebSocket close handlers don't hit the real DB
mock.module("../calls/call-store.js", () => ({
  getCallSession: () => null,
  getCallSessionByCallSid: () => null,
  updateCallSession: () => {},
  recordCallEvent: () => {},
  expirePendingQuestions: () => {},
}));

import {
  ASSISTANT_URL,
  type RuntimeTestServer,
  serveRuntime,
} from "../runtime/__tests__/runtime-test-server.js";
import { mintToken } from "../runtime/auth/token-service.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Legacy shared secret — used only for pairing routes and non-JWT purposes. */

/** Actor JWT for standard authenticated requests. */
const TEST_JWT = mintToken({
  aud: "vellum-daemon",
  sub: "actor:self:test",
  scope_profile: "actor_client_v1",
  policy_epoch: 1,
  ttlSeconds: 3600,
});
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_JWT}` };

/** Gateway JWT for routes that require svc_gateway principal type. */
const GATEWAY_JWT = mintToken({
  aud: "vellum-daemon",
  sub: "svc:gateway:self",
  scope_profile: "gateway_ingress_v1",
  policy_epoch: 1,
  ttlSeconds: 3600,
});
const GATEWAY_AUTH_HEADERS = { Authorization: `Bearer ${GATEWAY_JWT}` };

function makeFormBody(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("gateway-only ingress enforcement", () => {
  let server: RuntimeTestServer;

  // Share a single server across all tests to avoid EADDRINUSE flakes from
  // rapid port allocation/deallocation when creating a server per test.
  // All tests are read-only (HTTP requests checking status codes) so sharing is safe.
  beforeAll(async () => {
    server = await serveRuntime();
  });

  afterAll(async () => {
    await server.stop();
  });

  // ── Runtime does not expose Telegram webhook ingress ─────────────

  describe("runtime has no Telegram webhook routes", () => {
    test("POST /webhooks/telegram is rejected (not handled by runtime)", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/webhooks/telegram`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1, message: { text: "hello" } }),
      });
      // The runtime has no route for /webhooks/telegram. Without auth, the
      // request is rejected with 401 (auth middleware fires before 404).
      // With auth, it would 404. Either way, no Telegram handler runs.
      expect(res.status).toBe(401);
    });

    test("GET /webhooks/telegram is rejected", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/webhooks/telegram`);
      expect(res.status).toBe(401);
    });

    test("POST /webhooks/telegram/test is rejected", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/webhooks/telegram/test`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      expect(res.status).toBe(401);
    });

    test("POST /webhooks/telegram returns 404 when authenticated (no handler exists)", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/webhooks/telegram`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1, message: { text: "hello" } }),
      });
      // With valid auth, the request passes the auth middleware and reaches
      // route matching — confirming no Telegram webhook handler exists.
      expect(res.status).toBe(404);
    });

    test("POST /webhooks/telegram/test returns 404 when authenticated (no handler exists)", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/webhooks/telegram/test`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      // With valid auth, the request passes the auth middleware and reaches
      // route matching — confirming no Telegram subpath handler exists.
      expect(res.status).toBe(404);
    });
  });

  // ── Direct Twilio webhook routes blocked in gateway_only mode ──────

  describe("direct webhook routes are blocked", () => {
    test("POST /webhooks/twilio/voice returns 410", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/webhooks/twilio/voice`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: makeFormBody({ CallSid: "CA123", AccountSid: "AC_test" }),
      });
      expect(res.status).toBe(410);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("GONE");
      expect(body.error.message).toContain("Direct webhook access disabled");
    });

    test("POST /webhooks/twilio/status returns 410", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/webhooks/twilio/status`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: makeFormBody({ CallSid: "CA123", CallStatus: "completed" }),
        },
      );
      expect(res.status).toBe(410);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("GONE");
    });

    test("POST /v1/calls/twilio/voice-webhook returns 410", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/calls/twilio/voice-webhook`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: makeFormBody({ CallSid: "CA123" }),
        },
      );
      expect(res.status).toBe(410);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("GONE");
    });

    test("POST /v1/calls/twilio/status returns 410", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/calls/twilio/status`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: makeFormBody({ CallSid: "CA123", CallStatus: "completed" }),
        },
      );
      expect(res.status).toBe(410);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("GONE");
    });
  });

  // ── Internal forwarding routes still work ─────

  describe("internal forwarding routes are not blocked", () => {
    test("POST /v1/internal/twilio/voice-webhook is NOT blocked", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/internal/twilio/voice-webhook`,
        {
          method: "POST",
          headers: {
            ...GATEWAY_AUTH_HEADERS,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            params: { CallSid: "CA123", AccountSid: "AC_test" },
            originalUrl: `${ASSISTANT_URL}/v1/internal/twilio/voice-webhook?callSessionId=sess-123`,
          }),
        },
      );
      // Should NOT be 410 — it may 404 or 400 because the call session
      // doesn't exist, but the gateway-only guard should NOT block it.
      expect(res.status).not.toBe(410);
    });

    test("POST /v1/internal/twilio/status is NOT blocked", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/internal/twilio/status`,
        {
          method: "POST",
          headers: {
            ...GATEWAY_AUTH_HEADERS,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            params: { CallSid: "CA123", CallStatus: "completed" },
          }),
        },
      );
      expect(res.status).not.toBe(410);
    });

    test("POST /v1/internal/oauth/callback is NOT blocked", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/internal/oauth/callback`,
        {
          method: "POST",
          headers: {
            ...GATEWAY_AUTH_HEADERS,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            state: "test-state",
            code: "test-code",
          }),
        },
      );
      // Should succeed or return a non-410 status
      expect(res.status).not.toBe(410);
    });
  });

  // ── Media-stream WebSocket upgrade ─────────────────────────────────

  describe("media-stream WebSocket upgrade", () => {
    test("returns 401 when service token is missing", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/calls/media-stream`, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
        },
      });
      expect(res.status).toBe(401);
    });
  });

  // ── Channel sync endpoints require auth ─────────────────────────────

  describe("channel sync endpoints require authentication", () => {
    test("POST /v1/channels/inbound without auth returns 401", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/channels/inbound`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceChannel: "telegram",
          externalChatId: "12345",
          externalMessageId: "msg-1",
          content: "hello",
        }),
      });
      expect(res.status).toBe(401);
    });

    test("DELETE /v1/channels/conversation without auth returns 401", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/channels/conversation`,
        {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceChannel: "telegram",
            externalChatId: "12345",
          }),
        },
      );
      expect(res.status).toBe(401);
    });

    test("POST /v1/channels/delivery-ack without auth returns 401", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/channels/delivery-ack`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceChannel: "telegram",
            externalChatId: "12345",
            externalMessageId: "msg-1",
          }),
        },
      );
      expect(res.status).toBe(401);
    });
  });

  // ── Route policy enforcement on /channels/inbound ──────────────────
  //
  // Gateway origin is now enforced via JWT principal type (svc_gateway)
  // rather than the legacy X-Gateway-Origin header.

  describe("route policy enforcement on /channels/inbound", () => {
    test("POST /v1/channels/inbound with actor JWT returns 403 (requires svc_gateway)", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/channels/inbound`, {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sourceChannel: "telegram",
          externalChatId: "12345",
          externalMessageId: "msg-gw-1",
          content: "hello",
        }),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("FORBIDDEN");
    });

    test("POST /v1/channels/inbound with gateway JWT passes policy check", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/channels/inbound`, {
        method: "POST",
        headers: {
          ...GATEWAY_AUTH_HEADERS,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sourceChannel: "telegram",
          externalChatId: "12345",
          externalMessageId: "msg-gw-3",
          content: "hello",
        }),
      });
      // Should NOT be 403 — the svc_gateway principal type passes the
      // route policy. It may return 200 or another non-403 status from
      // downstream logic.
      expect(res.status).not.toBe(403);
    });

    test("POST /v1/channels/inbound without auth returns 401 (auth before policy)", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/channels/inbound`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sourceChannel: "telegram",
          externalChatId: "12345",
          externalMessageId: "msg-gw-4",
          content: "hello",
        }),
      });
      // Auth middleware fires first, so without a JWT the request is
      // rejected before the route policy is checked.
      expect(res.status).toBe(401);
    });

    test("POST /v1/channels/inbound with slack and actor JWT returns 403", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/channels/inbound`, {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sourceChannel: "slack",
          externalChatId: "C0123ABCDEF",
          externalMessageId: "slack-test-gw-1",
          content: "hello via Slack",
        }),
      });
      // Channel inbound messages require svc_gateway principal type.
      expect(res.status).toBe(403);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("FORBIDDEN");
    });

    test("POST /v1/channels/inbound with slack and gateway JWT passes", async () => {
      const res = await server.fetch(`${ASSISTANT_URL}/v1/channels/inbound`, {
        method: "POST",
        headers: {
          ...GATEWAY_AUTH_HEADERS,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sourceChannel: "slack",
          externalChatId: "C0123ABCDEF",
          externalMessageId: "slack-test-gw-2",
          content: "hello via Slack",
        }),
      });
      // Should NOT be 403 — the svc_gateway principal type passes.
      expect(res.status).not.toBe(403);
    });
  });

  // ── STT stream WebSocket upgrade ────────────────────────────────────

  describe("STT stream WebSocket upgrade", () => {
    test("rejects upgrade without a token", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/stt/stream?provider=deepgram&mimeType=audio/webm`,
        {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        },
      );
      expect(res.status).toBe(401);
    });

    test("rejects upgrade with actor JWT (requires gateway service token)", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/stt/stream?token=${TEST_JWT}&provider=deepgram&mimeType=audio/webm`,
        {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        },
      );
      // Actor JWTs should be rejected — only gateway service tokens are allowed.
      expect(res.status).toBe(401);
    });

    test("accepts upgrade with gateway service token", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/stt/stream?token=${GATEWAY_JWT}&provider=deepgram&mimeType=audio/webm`,
        {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        },
      );
      // Should NOT be 403 or 401 — WebSocket upgrade may or may not succeed
      // depending on test environment, but the auth and network guards should pass.
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(401);
    });

    test("succeeds when provider is omitted (config-authoritative)", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/stt/stream?token=${GATEWAY_JWT}&mimeType=audio/webm`,
        {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        },
      );
      // Should NOT be 400 — provider is optional.
      expect(res.status).not.toBe(400);
    });

    test("returns 400 when mimeType is missing", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/stt/stream?token=${GATEWAY_JWT}&provider=deepgram`,
        {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        },
      );
      expect(res.status).toBe(400);
    });

    test("returns 400 when both provider and mimeType are missing", async () => {
      const res = await server.fetch(
        `${ASSISTANT_URL}/v1/stt/stream?token=${GATEWAY_JWT}`,
        {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        },
      );
      expect(res.status).toBe(400);
    });
  });
});
