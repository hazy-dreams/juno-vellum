import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { fetchAssistant } from "../runtime/assistant-line.js";
import {
  IpcHandlerError,
  IpcTransportError,
  ipcCallAssistant,
  ipcSuggestTrustRule,
} from "./assistant-client.js";

let dir: string;
let server: ReturnType<typeof Bun.serve> | undefined;
const savedEnv = {
  VELLUM_WORKSPACE_DIR: process.env.VELLUM_WORKSPACE_DIR,
  ASSISTANT_IPC_SOCKET_DIR: process.env.ASSISTANT_IPC_SOCKET_DIR,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "calls-"));
  process.env.VELLUM_WORKSPACE_DIR = dir;
  delete process.env.ASSISTANT_IPC_SOCKET_DIR;
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

/** Stand in for the assistant on the private line, recording each request. */
function answer(reply: () => Response | Promise<Response>) {
  const seen: { path: string; body: unknown }[] = [];
  server = Bun.serve({
    unix: join(dir, "assistant-http.sock"),
    fetch: async (req) => {
      seen.push({ path: new URL(req.url).pathname, body: await req.json() });
      return reply();
    },
  });
  return seen;
}

describe("ipcCallAssistant", () => {
  test("posts the params to the method and returns its result", async () => {
    const seen = answer(() => Response.json({ result: { ok: true } }));

    expect(await ipcCallAssistant("my_method", { x: 1 })).toEqual({ ok: true });
    expect(seen).toEqual([
      { path: "/gateway-calls/my_method", body: { x: 1 } },
    ]);
  });

  test("a method that returns nothing is not an error", async () => {
    answer(() => Response.json({ result: undefined }));

    expect(await ipcCallAssistant("m")).toBeUndefined();
  });

  test("an error answer keeps its message, status and code", async () => {
    answer(() =>
      Response.json(
        { error: { code: "NOT_FOUND", message: "no such thing" } },
        { status: 404 },
      ),
    );

    const err = await ipcCallAssistant("m").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IpcHandlerError);
    expect(err).toMatchObject({
      message: "no such thing",
      statusCode: 404,
      code: "NOT_FOUND",
    });
  });

  test("no assistant, or no answer in time, is a transport error", async () => {
    await expect(ipcCallAssistant("m")).rejects.toBeInstanceOf(
      IpcTransportError,
    );

    answer(() => new Promise<Response>(() => {}));
    await expect(
      ipcCallAssistant("m", {}, { timeoutMs: 50 }),
    ).rejects.toBeInstanceOf(IpcTransportError);
  });
});

test("a forwarded request can't reach the gateway's own calls", async () => {
  const seen = answer(() => Response.json({ result: null }));

  for (const path of [
    "/gateway-calls/db_proxy",
    "/v1/../gateway-calls/db_proxy",
    "/v1/%2e%2e/gateway-calls/db_proxy",
  ]) {
    const url = `http://127.0.0.1:7821${path}`;
    expect((await fetchAssistant(url, { method: "POST" })).status).toBe(404);
    const req = new Request(url, { method: "POST" });
    expect((await fetchAssistant(req)).status).toBe(404);
  }
  expect(seen).toHaveLength(0);
});

test("a redirect to the gateway's own calls goes back to the client", async () => {
  const location = "/gateway-calls/db_proxy";
  const seen = answer(
    () => new Response(null, { status: 307, headers: { location } }),
  );

  const response = await fetchAssistant("http://assistant/v1/x/plugin", {
    method: "POST",
    body: "{}",
  });
  expect(response.status).toBe(307);
  expect(seen).toHaveLength(1);
});

describe("ipcSuggestTrustRule", () => {
  const request = {
    tool: "bash",
    command: "git push --force origin main",
    riskAssessment: {
      risk: "high",
      reasoning: "Force push",
      reasonDescription: "Overwrites remote history",
    },
    scopeOptions: [],
    currentThreshold: "medium",
    intent: "auto_approve" as const,
  };

  test("returns the suggestion", async () => {
    const suggestion = {
      pattern: "git push --force origin main",
      risk: "high",
      description: "Allow force push",
      scopeOptions: [],
    };
    const seen = answer(() => Response.json({ result: suggestion }));

    expect(await ipcSuggestTrustRule(request)).toEqual(suggestion);
    expect(seen).toEqual([
      { path: "/gateway-calls/suggest_trust_rule", body: { body: request } },
    ]);
  });

  test("refuses an answer that isn't a suggestion", async () => {
    for (const result of [null, [1, 2], "text"]) {
      answer(() => Response.json({ result }));
      await expect(ipcSuggestTrustRule(request)).rejects.toThrow(
        "unexpected response shape",
      );
      await server!.stop(true);
    }
  });
});
