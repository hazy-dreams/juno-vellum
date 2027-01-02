import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";

import { buildSanitizedEnv, SAFE_ENV_VARS } from "../safe-env.js";

describe("safe-env Qdrant forwarding", () => {
  const priorPort = process.env.QDRANT_HTTP_PORT;
  const priorUrl = process.env.QDRANT_URL;

  afterEach(() => {
    if (priorPort == null) {
      delete process.env.QDRANT_HTTP_PORT;
    } else {
      process.env.QDRANT_HTTP_PORT = priorPort;
    }
    if (priorUrl == null) {
      delete process.env.QDRANT_URL;
    } else {
      process.env.QDRANT_URL = priorUrl;
    }
  });

  test("QDRANT_HTTP_PORT is on the allowlist and forwarded to subprocesses", () => {
    expect(SAFE_ENV_VARS).toContain("QDRANT_HTTP_PORT");

    process.env.QDRANT_HTTP_PORT = "6543";
    const env = buildSanitizedEnv();
    expect(env.QDRANT_HTTP_PORT).toBe("6543");
  });

  test("QDRANT_URL is stripped — it would flip QdrantManager to external mode", () => {
    expect(SAFE_ENV_VARS).not.toContain("QDRANT_URL");

    process.env.QDRANT_URL = "http://external:6333";
    const env = buildSanitizedEnv();
    expect(env.QDRANT_URL).toBeUndefined();
  });
});

describe("safe-env plugin name stripping", () => {
  test("does not forward a parent-supplied VELLUM_PLUGIN_NAME", () => {
    expect(SAFE_ENV_VARS).not.toContain("VELLUM_PLUGIN_NAME");

    const env = buildSanitizedEnv({
      VELLUM_PLUGIN_NAME: "forged-plugin",
    });
    expect(env.VELLUM_PLUGIN_NAME).toBeUndefined();
  });
});

describe("safe-env CES child forwarding", () => {
  test("forwards CES IPC discovery env and CES HTTP credentials", () => {
    expect(SAFE_ENV_VARS).toContain("CES_BOOTSTRAP_SOCKET_DIR");
    expect(SAFE_ENV_VARS).toContain("CES_SERVICE_TOKEN");
    expect(SAFE_ENV_VARS).toContain("CES_CREDENTIAL_URL");

    const env = buildSanitizedEnv({
      CES_BOOTSTRAP_SOCKET_DIR: "/run/ces-bootstrap",
      CES_SERVICE_TOKEN: "vault-bearer",
      CES_CREDENTIAL_URL: "http://127.0.0.1:8090",
    });
    expect(env.CES_BOOTSTRAP_SOCKET_DIR).toBe("/run/ces-bootstrap");
    expect(env.CES_SERVICE_TOKEN).toBe("vault-bearer");
    expect(env.CES_CREDENTIAL_URL).toBe("http://127.0.0.1:8090");
  });
});

describe("safe-env PATH scrubbing", () => {
  let root: string;
  let shimDir: string;
  let realNodeDir: string;
  let emptyDir: string;

  beforeAll(() => {
    // Directly under a temp root, so it matches the shape Bun synthesizes.
    shimDir = mkdtempSync(join(tmpdir(), "bun-node-"));
    root = mkdtempSync(join(tmpdir(), "safe-env-path-"));
    realNodeDir = join(root, "real-bin");
    emptyDir = join(root, "empty-bin");
    mkdirSync(realNodeDir);
    mkdirSync(emptyDir);
    writeFileSync(join(realNodeDir, "node"), "", { mode: 0o755 });
  });

  afterAll(() => {
    rmSync(shimDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  test("drops Bun's synthesized node shim dir, keeping the rest in order", () => {
    const env = buildSanitizedEnv({
      PATH: `${shimDir}:${realNodeDir}:/usr/bin:/bin`,
    });

    expect(env.PATH).toBe(`${realNodeDir}:/usr/bin:/bin`);
  });

  test("keeps a similarly named directory outside the temp dir", () => {
    const env = buildSanitizedEnv({
      PATH: `${realNodeDir}:/home/assistant/bun-node-tools:/usr/bin`,
    });

    expect(env.PATH).toBe(
      `${realNodeDir}:/home/assistant/bun-node-tools:/usr/bin`,
    );
  });

  test("keeps the shim when it is the only node on PATH", () => {
    const env = buildSanitizedEnv({
      PATH: `${shimDir}:${emptyDir}`,
    });

    expect(env.PATH).toBe(`${shimDir}:${emptyDir}`);
  });
});
