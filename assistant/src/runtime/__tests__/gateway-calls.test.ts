import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { setDbMigrating, setDbReady } from "../../daemon/daemon-readiness.js";
import { RuntimeHttpServer } from "../http-server.js";
import { mintGatewayToken } from "./runtime-ws-test-utils.js";

let dir: string;
let line: string;
let server: RuntimeHttpServer;

beforeEach(async () => {
  // Short on purpose: macOS limits socket paths to 103 bytes.
  dir = mkdtempSync(join(tmpdir(), "calls-"));
  line = join(dir, "l.sock");
  server = new RuntimeHttpServer({ port: 0 });
  await server.startGatewayLine(line);
});

afterEach(async () => {
  await server.stop();
  setDbReady(true);
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, args: Record<string, unknown> = {}) {
  const response = await fetch(`http://assistant/gateway-calls/${method}`, {
    method: "POST",
    unix: line,
    body: JSON.stringify(args),
  });
  return { status: response.status, body: await response.json() };
}

test("the line answers the gateway's calls, the port doesn't", async () => {
  expect(await call("healthz")).toMatchObject({
    status: 200,
    body: { result: { status: "healthy" } },
  });

  await server.start();
  const overPort = await fetch(
    `http://127.0.0.1:${server.actualPort}/gateway-calls/healthz`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${mintGatewayToken()}` },
      body: "{}",
    },
  );
  expect(overPort.status).toBe(404);
});

test("a failed call says what went wrong", async () => {
  expect(await call("no_such_method")).toMatchObject({
    status: 404,
    body: { error: { message: "Unknown method: no_such_method" } },
  });
  expect(await call("contacts_mirror_apply", { body: {} })).toMatchObject({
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
