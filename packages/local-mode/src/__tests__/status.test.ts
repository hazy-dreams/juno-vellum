import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { getLocalAssistantStatus, resolveLockfileInstanceDir } from "../status";

let tempDir: string;
let lockfilePath: string;
let instanceDir: string;

function writeLockfile(entry: Record<string, unknown>): void {
  writeFileSync(
    lockfilePath,
    JSON.stringify({
      assistants: [entry],
      activeAssistant: entry.assistantId,
    }),
  );
}

function writeLocalLockfile(overrides: Record<string, unknown> = {}): void {
  writeLockfile({
    assistantId: "local-1",
    cloud: "local",
    resources: {
      instanceDir,
      daemonPort: 30101,
      gatewayPort: 30102,
      qdrantPort: 30103,
    },
    ...overrides,
  });
}

function writeAssistantPid(value: string): string {
  const pidDir = path.join(instanceDir, ".vellum", "workspace");
  mkdirSync(pidDir, { recursive: true });
  const pidPath = path.join(pidDir, "vellum.pid");
  writeFileSync(pidPath, value);
  return pidPath;
}

function writeGatewayPid(value: string): string {
  const pidPath = path.join(instanceDir, ".vellum", "gateway.pid");
  mkdirSync(path.dirname(pidPath), { recursive: true });
  writeFileSync(pidPath, value);
  return pidPath;
}

function markStale(filePath: string): void {
  const stale = new Date(Date.now() - 120_000);
  utimesSync(filePath, stale, stale);
}

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected TCP server address");
      }
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

beforeEach(() => {
  tempDir = path.join(
    tmpdir(),
    `vellum-local-status-test-${Date.now()}-${Math.random()}`,
  );
  mkdirSync(tempDir, { recursive: true });
  lockfilePath = path.join(tempDir, "lockfile.json");
  instanceDir = path.join(tempDir, "instance");
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("getLocalAssistantStatus", () => {
  test("returns a structured error for unsafe assistant IDs", async () => {
    const result = await getLocalAssistantStatus([lockfilePath], "../other");
    expect(result.ok).toBe(false);
    expect(result.ok ? 200 : result.status).toBe(400);
  });
  test("returns sleeping when the assistant PID file is absent", async () => {
    writeLocalLockfile();

    expect(await getLocalAssistantStatus([lockfilePath], "local-1")).toEqual({
      ok: true,
      state: "sleeping",
    });
  });

  test("returns sleeping for legacy local entries without cloud/resources", async () => {
    writeLockfile({
      assistantId: "legacy-local",
      baseDataDir: instanceDir,
      runtimeUrl: "http://127.0.0.1:30102",
    });

    expect(
      await getLocalAssistantStatus([lockfilePath], "legacy-local"),
    ).toEqual({
      ok: true,
      state: "sleeping",
    });
  });

  test("returns sleeping when the assistant PID file points at a dead process", async () => {
    writeLocalLockfile();
    writeAssistantPid("999999999");

    const result = await getLocalAssistantStatus([lockfilePath], "local-1");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state).toBe("sleeping");
    }
  });

  test("returns crashed when the assistant PID file is invalid", async () => {
    writeLocalLockfile();
    writeAssistantPid("not-a-pid");

    const result = await getLocalAssistantStatus([lockfilePath], "local-1");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state).toBe("crashed");
      expect(result.detail).toContain("PID file");
    }
  });

  test("returns starting while the gateway has not started for a fresh assistant", async () => {
    writeLocalLockfile();
    writeAssistantPid(String(process.pid));

    expect(await getLocalAssistantStatus([lockfilePath], "local-1")).toEqual({
      ok: true,
      state: "starting",
      pid: process.pid,
    });
  });

  test("returns crashed when the gateway is not running for an old assistant", async () => {
    writeLocalLockfile();
    markStale(writeAssistantPid(String(process.pid)));

    const result = await getLocalAssistantStatus([lockfilePath], "local-1");

    expect(result).toMatchObject({
      state: "crashed",
      detail: "gateway process is not running",
    });
  });

  test("blames the gateway when it is the one not answering", async () => {
    writeLocalLockfile({
      resources: { instanceDir, gatewayPort: await unusedPort() },
    });
    markStale(writeAssistantPid(String(process.pid)));
    const gatewayPid = writeGatewayPid(String(process.pid));

    expect(
      await getLocalAssistantStatus([lockfilePath], "local-1"),
    ).toMatchObject({ state: "starting" });

    markStale(gatewayPid);

    expect(
      await getLocalAssistantStatus([lockfilePath], "local-1"),
    ).toMatchObject({
      state: "crashed",
      detail: "gateway process is not responding",
    });
  });

  // Bodies and status codes as the gateway's /readyz sends them.
  test.each([
    ["ready", 200, { status: "ok", ready: true }, "healthy"],
    [
      "migrations running",
      200,
      {
        status: "migrating",
        ready: false,
        dbMigrations: { state: "running" },
      },
      "starting",
    ],
    [
      "gateway still starting",
      503,
      { status: "starting", ready: false },
      "starting",
    ],
    ["gateway shutting down", 503, { status: "draining" }, "starting"],
    [
      "migrations failed",
      503,
      {
        status: "upstream_unhealthy",
        upstream: 503,
        dbMigrations: { state: "failed" },
      },
      "unhealthy",
    ],
    [
      "assistant not answering",
      503,
      { status: "upstream_unreachable" },
      "crashed",
    ],
    ["another program on the port", 200, { ready: "false" }, "crashed"],
  ])(
    "reports an old assistant from the gateway's answer: %s",
    async (_label, statusCode, body, state) => {
      const gateway = createServer((req, res) => {
        res.writeHead(req.url === "/readyz" ? statusCode : 404, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify(body));
      });
      try {
        writeLocalLockfile({
          resources: { instanceDir, gatewayPort: await listen(gateway) },
        });
        markStale(writeAssistantPid(String(process.pid)));
        markStale(writeGatewayPid(String(process.pid)));

        expect(
          await getLocalAssistantStatus([lockfilePath], "local-1"),
        ).toMatchObject({ ok: true, state, pid: process.pid });
      } finally {
        await close(gateway);
      }
    },
  );

  test("returns starting when a fresh assistant is not answering the gateway yet", async () => {
    const gateway = createServer((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "upstream_unreachable" }));
    });
    try {
      writeLocalLockfile({
        resources: { instanceDir, gatewayPort: await listen(gateway) },
      });
      writeAssistantPid(String(process.pid));
      markStale(writeGatewayPid(String(process.pid)));

      expect(
        await getLocalAssistantStatus([lockfilePath], "local-1"),
      ).toMatchObject({ state: "starting" });
    } finally {
      await close(gateway);
    }
  });

  test("rejects non-local assistants", async () => {
    writeLockfile({
      assistantId: "platform-1",
      cloud: "vellum",
      runtimeUrl: "https://example.com",
    });

    expect(await getLocalAssistantStatus([lockfilePath], "platform-1")).toEqual(
      {
        ok: false,
        status: 404,
        error: "Local assistant not found",
      },
    );
  });
});

describe("resolveLockfileInstanceDir", () => {
  test("reads the instance dir from the parsed entry", () => {
    writeLocalLockfile();
    expect(resolveLockfileInstanceDir([lockfilePath], "local-1", {})).toEqual({
      ok: true,
      instanceDir,
    });
  });

  test("honors legacy top-level baseDataDir", () => {
    writeLockfile({ assistantId: "local-1", baseDataDir: instanceDir });
    expect(resolveLockfileInstanceDir([lockfilePath], "local-1", {})).toEqual({
      ok: true,
      instanceDir,
    });
  });

  test("falls back to the default instance dir for an entry without one", () => {
    writeLockfile({ assistantId: "local-1", cloud: "local" });
    const dataHome = path.join(tempDir, "data-home");
    expect(
      resolveLockfileInstanceDir([lockfilePath], "local-1", {
        VELLUM_ENVIRONMENT: "production",
        XDG_DATA_HOME: dataHome,
      }),
    ).toEqual({
      ok: true,
      instanceDir: path.join(dataHome, "vellum", "assistants", "local-1"),
    });
  });

  test("has no instance dir for a missing entry", () => {
    writeLocalLockfile();
    expect(
      resolveLockfileInstanceDir([lockfilePath], "local-2", {
        VELLUM_ENVIRONMENT: "production",
        XDG_DATA_HOME: tempDir,
      }),
    ).toEqual({ ok: true });
  });

  test("fails when the authoritative lockfile is unreadable", () => {
    const legacyPath = path.join(tempDir, "legacy.json");
    writeFileSync(lockfilePath, "{ not json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        assistants: [{ assistantId: "local-1", baseDataDir: instanceDir }],
      }),
    );
    expect(
      resolveLockfileInstanceDir([lockfilePath, legacyPath], "local-1", {}),
    ).toEqual({ ok: false });
  });

  test("empty authoritative lockfile never falls through to a legacy file", () => {
    const legacyPath = path.join(tempDir, "legacy.json");
    writeFileSync(lockfilePath, "");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        assistants: [{ assistantId: "local-1", baseDataDir: instanceDir }],
      }),
    );
    expect(
      resolveLockfileInstanceDir([lockfilePath, legacyPath], "local-1", {}),
    ).toEqual({ ok: true });
  });
});
