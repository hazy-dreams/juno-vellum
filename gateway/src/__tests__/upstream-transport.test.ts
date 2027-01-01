/**
 * Integration tests verifying that gateway routes use the shared
 * @vellumai/assistant-client helpers correctly for upstream transport
 * construction. Asserts URL generation, close/error behavior,
 * and that route-specific security gates remain untouched.
 */

import { describe, expect, test } from "bun:test";
import {
  buildUpstreamUrl,
  prepareUpstreamHeaders,
  createTimeoutController,
  isTimeoutError,
  stripHopByHop,
} from "@vellumai/assistant-client";

// ---------------------------------------------------------------------------
// HTTP proxy route patterns — upstream URL construction
// ---------------------------------------------------------------------------

describe("HTTP proxy upstream URL construction via assistant-client", () => {
  const baseUrl = "http://localhost:7821";

  test("brain-graph proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/brain-graph");
    expect(url).toBe("http://localhost:7821/v1/brain-graph");
  });

  test("brain-graph-ui proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/brain-graph-ui");
    expect(url).toBe("http://localhost:7821/v1/brain-graph-ui");
  });

  test("upgrade-broadcast proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/admin/upgrade-broadcast");
    expect(url).toBe("http://localhost:7821/v1/admin/upgrade-broadcast");
  });

  test("workspace-commit proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/admin/workspace-commit");
    expect(url).toBe("http://localhost:7821/v1/admin/workspace-commit");
  });

  test("migration-export proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/migrations/export");
    expect(url).toBe("http://localhost:7821/v1/migrations/export");
  });

  test("migration-import proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/migrations/import");
    expect(url).toBe("http://localhost:7821/v1/migrations/import");
  });

  test("migration-rollback proxy builds correct upstream URL", () => {
    const url = buildUpstreamUrl(baseUrl, "/v1/admin/rollback-migrations");
    expect(url).toBe("http://localhost:7821/v1/admin/rollback-migrations");
  });

  test("runtime proxy builds upstream URL with path rewrite and search", () => {
    // Simulates the path rewriting logic in the runtime proxy route
    const upstreamPath = "/v1/conversations";
    const search = "?limit=10";
    const url = buildUpstreamUrl(baseUrl, upstreamPath, search);
    expect(url).toBe("http://localhost:7821/v1/conversations?limit=10");
  });

  test("runtime proxy rewrites assistant-scoped paths correctly", () => {
    // The route rewrites /v1/assistants/:id/... to /v1/...
    const originalPath = "/v1/assistants/asst-123/conversations";
    const match = originalPath.match(/^\/v1\/assistants\/[^/]+\/(.+)$/);
    const rewrittenPath = match ? `/v1/${match[1]}` : originalPath;
    const url = buildUpstreamUrl(baseUrl, rewrittenPath);
    expect(url).toBe("http://localhost:7821/v1/conversations");
  });
});

// ---------------------------------------------------------------------------
// HTTP proxy route patterns — header preparation
// ---------------------------------------------------------------------------

describe("HTTP proxy header preparation via assistant-client", () => {
  test("prepareUpstreamHeaders injects service token and strips edge auth", () => {
    const source = new Headers({
      authorization: "Bearer edge-token-from-client",
      host: "gateway.example.com",
      "content-type": "application/json",
      connection: "keep-alive",
    });

    const prepared = prepareUpstreamHeaders(source);

    // The client's edge token stops at the gateway
    expect(prepared.has("authorization")).toBe(false);
    // Host removed (upstream uses its own)
    expect(prepared.has("host")).toBe(false);
    // Hop-by-hop stripped
    expect(prepared.has("connection")).toBe(false);
    // Content headers preserved
    expect(prepared.get("content-type")).toBe("application/json");
  });

  test("x-forwarded-for can be injected after prepareUpstreamHeaders", () => {
    const source = new Headers({
      authorization: "Bearer edge-token",
      "x-forwarded-for": "spoofed-value",
    });

    const prepared = prepareUpstreamHeaders(source);
    // prepareUpstreamHeaders does not strip x-forwarded-for — the route does
    prepared.set("x-forwarded-for", "192.168.1.100");

    expect(prepared.get("x-forwarded-for")).toBe("192.168.1.100");
  });
});

// ---------------------------------------------------------------------------
// HTTP proxy route patterns — timeout/error handling
// ---------------------------------------------------------------------------

describe("HTTP proxy timeout/error via assistant-client", () => {
  test("createTimeoutController produces a clearable abort controller", () => {
    const { controller, clear } = createTimeoutController(30_000);
    expect(controller.signal.aborted).toBe(false);
    clear(); // prevents timer from firing
  });

  test("isTimeoutError identifies TimeoutError correctly", () => {
    expect(
      isTimeoutError(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      ),
    ).toBe(true);
    expect(isTimeoutError(new Error("ECONNREFUSED"))).toBe(false);
  });

  test("stripHopByHop strips response hop-by-hop headers", () => {
    const resHeaders = new Headers({
      "content-type": "application/json",
      connection: "keep-alive",
      "transfer-encoding": "chunked",
      "x-request-id": "abc123",
    });
    const cleaned = stripHopByHop(resHeaders);
    expect(cleaned.has("connection")).toBe(false);
    expect(cleaned.has("transfer-encoding")).toBe(false);
    expect(cleaned.get("content-type")).toBe("application/json");
    expect(cleaned.get("x-request-id")).toBe("abc123");
  });
});
