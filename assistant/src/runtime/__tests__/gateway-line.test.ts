import { mkdtempSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { GatewayLine } from "../gateway-line.js";
import { RuntimeHttpServer } from "../http-server.js";
import { gatewayHeaders } from "./runtime-ws-test-utils.js";

let dir: string;
let path: string;
let stop: () => void | Promise<void>;

beforeEach(() => {
  // Short on purpose: macOS limits socket paths to 103 bytes.
  dir = mkdtempSync(join(tmpdir(), "line-"));
  path = join(dir, "l.sock");
  stop = () => {};
});

afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

const listen = (unix: string) =>
  Bun.serve({ unix, fetch: () => new Response("ok") });
const call = async (route: string) =>
  (await fetch(`http://assistant${route}`, { unix: path })).status;

test("only the owner can open the line, and it takes WebSocket upgrades", async () => {
  const server = new RuntimeHttpServer();
  stop = () => server.stop();
  await server.start(path);

  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(await call("/healthz")).toBe(200);

  const closed = new Promise<CloseEvent>((resolve) => {
    const ws = new WebSocket(
      `ws+unix://${path}:/v1/live-voice`,
      // The DOM type knows only protocols here; Bun also takes headers.
      { headers: gatewayHeaders } as unknown as string[],
    );
    ws.onopen = () => ws.close(1000);
    ws.onclose = resolve;
  });
  expect((await closed).code).toBe(1000);
});

test("a listener whose file others can open never serves", async () => {
  const line = new GatewayLine(path, (unix) => {
    process.umask(0);
    return listen(unix);
  });
  stop = () => line.stop();

  await expect(line.start()).rejects.toThrow("other users");
  await expect(call("/")).rejects.toThrow();
});

test("a second assistant can't take over a line in use", async () => {
  const line = new GatewayLine(path, listen);
  stop = () => line.stop();
  await line.start();

  await expect(new GatewayLine(path, listen).start()).rejects.toMatchObject({
    code: "EADDRINUSE",
  });
  expect(await call("/")).toBe(200);
});

test("the line comes back after its file is deleted", async () => {
  const line = new GatewayLine(path, listen);
  stop = () => line.stop();
  await line.start();
  unlinkSync(path);

  expect(line.reopenIfMissing()).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(await call("/")).toBe(200);
  expect(line.reopenIfMissing()).toBe(false);
});
