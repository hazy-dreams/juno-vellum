import { afterEach, beforeEach, expect, test } from "bun:test";

import { setDbMigrating, setDbReady } from "../../daemon/daemon-readiness.js";
import {
  ASSISTANT_URL,
  type RuntimeTestServer,
  serveRuntime,
} from "./runtime-test-server.js";

let server: RuntimeTestServer;

beforeEach(async () => {
  server = await serveRuntime();
});

afterEach(async () => {
  await server.stop();
  setDbReady(true);
});

async function call(method: string, args: Record<string, unknown> = {}) {
  const response = await server.fetch(
    `${ASSISTANT_URL}/gateway-calls/${method}`,
    {
      method: "POST",
      body: JSON.stringify(args),
    },
  );
  return { status: response.status, body: await response.json() };
}

test("the gateway's calls are answered without a token", async () => {
  expect(await call("healthz")).toMatchObject({
    status: 200,
    body: { result: { status: "healthy" } },
  });
});

test("a failed call says what went wrong", async () => {
  expect(await call("no_such_method")).toMatchObject({
    status: 404,
    body: { error: { message: "Unknown method: no_such_method" } },
  });
  expect(await call("healthz", { headers: "none" })).toMatchObject({
    status: 400,
    body: { error: { code: "BAD_REQUEST" } },
  });
});

test("while the database is being prepared only health calls go through", async () => {
  setDbMigrating();

  expect((await call("healthz")).status).toBe(200);
  expect(await call("db_proxy", { sql: "SELECT 1" })).toMatchObject({
    status: 503,
    body: { error: { code: "SERVICE_UNAVAILABLE" } },
  });
});
