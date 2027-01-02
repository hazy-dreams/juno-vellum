import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../config/env.js", () => ({
  getGatewayInternalBaseUrl: () => "http://127.0.0.1:7830",
  getGatewayPort: () => 7830,
  getRuntimeGatewayOriginSecret: () => undefined,
  getIngressPublicBaseUrl: () => undefined,
  setIngressPublicBaseUrl: () => {},
}));

import {
  setDbMigrating,
  setDbMigrationFailed,
  setDbReady,
} from "../daemon/daemon-readiness.js";
import {
  ASSISTANT_URL,
  type RuntimeTestServer,
  serveRuntime,
} from "../runtime/__tests__/runtime-test-server.js";
import { actorHeaders } from "../runtime/__tests__/runtime-ws-test-utils.js";
import { APP_VERSION } from "../version.js";

const AUTH_HEADERS = actorHeaders();

describe("DB migration readiness HTTP gate", () => {
  let server: RuntimeTestServer;

  beforeEach(() => {
    setDbReady(true);
  });

  afterEach(async () => {
    await server?.stop();
    setDbReady(true);
  });

  test("returns 503 for DB-backed API routes while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(url("/conversations"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(503);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  test("continues serving detailed health while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(url("/health"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("MIGRATING");
    expect(body.reason).toBe("db_migrations_running");
    expect((body.dbMigrations as Record<string, unknown>).state).toBe(
      "running",
    );
  });

  test("continues serving healthz while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(`${ASSISTANT_URL}/healthz`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "ok",
      version: APP_VERSION,
      pid: process.pid,
    });
  });

  test("continues serving readyz while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(`${ASSISTANT_URL}/readyz`);
    // 200 keeps the k8s pod in service; the body reports the real state.
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("migrating");
    expect(body.ready).toBe(false);
    expect((body.dbMigrations as Record<string, unknown>).state).toBe(
      "running",
    );
  });

  test("allows the migration-repair surface only in the failed state", async () => {
    // While migrations RUN, rollback stays gated (it would race the runner).
    setDbMigrating();
    await startServer();

    let response = await server.fetch(url("/admin/rollback-migrations"), {
      method: "POST",
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(503);
    let body = (await response.json()) as Record<string, unknown>;
    expect(body.reason).toBe("db_migrations_running");

    // In the terminal FAILED state the repair surface passes the migration
    // gate (the request proceeds to auth — anything but the gate's 503 body).
    setDbMigrationFailed(new Error("boom"));
    response = await server.fetch(url("/admin/rollback-migrations"), {
      method: "POST",
      headers: AUTH_HEADERS,
    });
    body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    expect(body.reason).not.toBe("db_migrations_failed");

    // Non-repair routes stay gated in the failed state.
    response = await server.fetch(url("/conversations"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(503);
    body = (await response.json()) as Record<string, unknown>;
    expect(body.reason).toBe("db_migrations_failed");
  });

  test("a backup can be restored after migrations fail, never while they run", async () => {
    const restore = () =>
      server.fetch(url("/backups/restore"), {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/missing.vbundle" }),
      });
    setDbMigrating();
    await startServer();
    expect((await restore()).status).toBe(503);

    // 400 comes from the restore itself, which found no such backup.
    setDbMigrationFailed(new Error("boom"));
    expect((await restore()).status).toBe(400);
  });

  test("continues serving debug/database while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(url("/debug/database"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ready).toBe(false);
    expect(body.state).toBe("running");
    expect(body.reason).toBe("db_migrations_running");
    expect(body.failed).toEqual([]);
    expect(body.deferred).toEqual([]);
  });

  test("continues serving debug/database when migrations have failed", async () => {
    setDbMigrationFailed(new Error("boom"), {
      failedMigrations: [{ name: "flakyStep", error: "transient failure" }],
      deferredMigrations: [{ name: "dependentStep", missing: ["flakyStep"] }],
      validationError: "schema mismatch",
    });
    await startServer();

    const response = await server.fetch(url("/debug/database"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ready).toBe(false);
    expect(body.state).toBe("failed");
    expect(body.reason).toBe("db_migrations_failed");
    expect(body.error).toBe("boom");
    expect(body.failed).toEqual([
      { name: "flakyStep", error: "transient failure" },
    ]);
    expect(body.deferred).toEqual([
      { name: "dependentStep", missing: ["flakyStep"] },
    ]);
    expect(body.validationError).toBe("schema mismatch");

    const conversations = await server.fetch(url("/conversations"), {
      headers: AUTH_HEADERS,
    });
    expect(conversations.status).toBe(503);
  });

  test("blocks config schema while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(url("/config/schema"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(503);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  test("returns 503 for Twilio webhooks before validation while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(url("/calls/twilio/voice-webhook"), {
      method: "POST",
    });
    expect(response.status).toBe(503);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  test("returns 503 for shared pages while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await server.fetch(`${ASSISTANT_URL}/pages/app-123`);
    expect(response.status).toBe(503);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  async function startServer(): Promise<void> {
    server = await serveRuntime();
  }

  function url(pathname: string): string {
    return `${ASSISTANT_URL}/v1${pathname}`;
  }
});
