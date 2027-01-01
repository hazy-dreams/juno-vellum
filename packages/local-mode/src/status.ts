import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { SEEDS } from "@vellumai/environments";
import { z } from "zod";

import { resolveInstanceDir } from "./config";
import { resolveEnvironmentName } from "./environment";
import type { LockfileAssistant } from "./lockfile-contract";
import { getLockfileData } from "./lockfile";
import { assertSafePathSegment } from "./paths";
import { isPidAlive } from "@vellumai/environments/process-liveness";

/** Longer than the 3 seconds the gateway gives the assistant to answer. */
const READINESS_TIMEOUT_MS = 4_000;
const STARTING_GRACE_MS = 60_000;
const PRODUCTION_ENVIRONMENT_NAME = "production";
const DEFAULT_GATEWAY_PORT = 7830;

export type LocalAssistantRuntimeState =
  | "healthy"
  /** Alive and serving, but DB migrations failed — restart to recover. */
  | "unhealthy"
  | "upgrading"
  | "sleeping"
  | "starting"
  | "crashed"
  | "unknown";

export type LocalAssistantStatusResult =
  | {
      ok: true;
      state: LocalAssistantRuntimeState;
      detail?: string;
      pid?: number;
    }
  | { ok: false; status: number; error: string };

type PidState =
  | { state: "missing" }
  | { state: "starting"; updatedAtMs: number }
  | { state: "alive"; pid: number; updatedAtMs: number }
  | { state: "dead"; pid: number; updatedAtMs: number }
  | { state: "invalid"; value: string; updatedAtMs: number };

interface StatusResources {
  instanceDir: string;
  gatewayPort: number;
}

function getDaemonPidPath(instanceDir: string): string {
  return path.join(instanceDir, ".vellum", "workspace", "vellum.pid");
}

function getGatewayPidPath(instanceDir: string): string {
  return path.join(instanceDir, ".vellum", "gateway.pid");
}

function readPidState(pidFile: string): PidState {
  if (!existsSync(pidFile)) return { state: "missing" };

  const updatedAtMs = statSync(pidFile).mtimeMs;
  const value = readFileSync(pidFile, "utf-8").trim();
  if (!value) return { state: "missing" };
  if (value === "starting") return { state: "starting", updatedAtMs };

  const pid = Number(value);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { state: "invalid", value, updatedAtMs };
  }

  return { state: isPidAlive(pid) ? "alive" : "dead", pid, updatedAtMs };
}

function isFreshPidState(pidState: PidState, observedAtMs: number): boolean {
  return (
    "updatedAtMs" in pidState &&
    observedAtMs - pidState.updatedAtMs <= STARTING_GRACE_MS
  );
}

type Readiness =
  | "ready"
  | "starting"
  | "migrations_failed"
  | "assistant_unreachable"
  | "gateway_unreachable";

const ReadinessBodySchema = z.object({
  status: z.string().optional(),
  ready: z.boolean().optional(),
  dbMigrations: z.object({ state: z.string() }).optional(),
});

/** Null when the answer isn't the gateway's, such as another program on its port. */
function parseReadinessBody(
  text: string,
): z.infer<typeof ReadinessBodySchema> | null {
  try {
    return ReadinessBodySchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/**
 * Ask the gateway whether the whole assistant is ready. Its `/readyz` checks
 * the assistant too and forwards the answer. The status code is 200 while
 * database migrations run, so only the body tells that apart from ready.
 */
function probeReadiness(gatewayPort: number): Promise<Readiness> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        path: "/readyz",
        timeout: READINESS_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", () => resolve("gateway_unreachable"));
        res.on("end", () => {
          const body = parseReadinessBody(Buffer.concat(chunks).toString());
          if (!body) {
            resolve("gateway_unreachable");
            return;
          }
          if (body.status === "upstream_unreachable") {
            resolve("assistant_unreachable");
          } else if (body.dbMigrations?.state === "failed") {
            resolve("migrations_failed");
          } else if (res.statusCode === 200 && body.ready !== false) {
            resolve("ready");
          } else {
            resolve("starting");
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy();
      resolve("gateway_unreachable");
    });
    req.on("error", () => resolve("gateway_unreachable"));
  });
}

function localOnlyEntry(
  entry: LockfileAssistant | undefined,
): LockfileAssistant | null {
  if (!entry || (entry.cloud != null && entry.cloud !== "local")) return null;
  return entry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePortFromUrl(url: unknown): number | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

function defaultGatewayPort(env: Record<string, string | undefined>): number {
  const envName = resolveEnvironmentName(env);
  const seed = SEEDS[envName] ?? SEEDS[PRODUCTION_ENVIRONMENT_NAME];
  return seed?.portsOverride?.gateway ?? DEFAULT_GATEWAY_PORT;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

// Raw entry from the same authoritative file the parsed data came from.
function findRawAssistant(
  raw: Record<string, unknown>,
  assistantId: string,
): Record<string, unknown> | null {
  if (!Array.isArray(raw.assistants)) return null;
  const entry = raw.assistants.find(
    (assistant) => isRecord(assistant) && assistant.assistantId === assistantId,
  );
  return isRecord(entry) ? entry : null;
}

// Legacy entries persisted the directory as top-level `baseDataDir`.
function lockfileInstanceDir(
  entry: LockfileAssistant | undefined,
  rawEntry: Record<string, unknown> | null,
): string | undefined {
  const rawResources = isRecord(rawEntry?.resources)
    ? rawEntry.resources
    : undefined;
  return firstString(
    entry?.resources?.instanceDir,
    rawResources?.instanceDir,
    rawEntry?.baseDataDir,
  );
}

export type LockfileInstanceDirResult =
  | { ok: true; instanceDir?: string }
  | { ok: false };

/**
 * The instance directory for a lockfile entry: the persisted one (honoring
 * legacy `baseDataDir` entries the parsed contract drops), else the default
 * location status also falls back to. `instanceDir` is undefined when the
 * entry is missing; `ok: false` when the authoritative lockfile is unreadable,
 * so callers can tell absence from a failed read.
 */
export function resolveLockfileInstanceDir(
  lockfilePaths: string[],
  assistantId: string,
  env: Record<string, string | undefined>,
): LockfileInstanceDirResult {
  const result = getLockfileData(lockfilePaths);
  if (!result.ok) {
    return { ok: false };
  }
  const entry = result.data.assistants.find(
    (assistant) => assistant.assistantId === assistantId,
  );
  const rawEntry = findRawAssistant(result.raw, assistantId);
  if (!entry && !rawEntry) {
    return { ok: true };
  }
  try {
    return {
      ok: true,
      instanceDir:
        lockfileInstanceDir(entry, rawEntry) ??
        resolveInstanceDir(env, assistantId),
    };
  } catch {
    return { ok: true };
  }
}

function resolveStatusResources(
  entry: LockfileAssistant,
  rawEntry: Record<string, unknown> | null,
  env: Record<string, string | undefined>,
): StatusResources {
  const rawResources = isRecord(rawEntry?.resources)
    ? rawEntry.resources
    : undefined;
  const instanceDir =
    lockfileInstanceDir(entry, rawEntry) ??
    resolveInstanceDir(env, entry.assistantId);
  return {
    instanceDir,
    gatewayPort:
      firstNumber(entry.resources?.gatewayPort, rawResources?.gatewayPort) ??
      parsePortFromUrl(rawEntry?.localUrl) ??
      parsePortFromUrl(rawEntry?.runtimeUrl ?? entry.runtimeUrl) ??
      defaultGatewayPort(env),
  };
}

async function runtimeStatusForEntry(
  entry: LockfileAssistant,
  rawEntry: Record<string, unknown> | null,
  env: Record<string, string | undefined>,
): Promise<LocalAssistantStatusResult> {
  const resources = resolveStatusResources(entry, rawEntry, env);
  const observedAtMs = Date.now();

  const assistantPid = readPidState(getDaemonPidPath(resources.instanceDir));
  if (assistantPid.state === "missing") {
    return { ok: true, state: "sleeping" };
  }
  if (assistantPid.state === "starting") {
    return { ok: true, state: "starting" };
  }
  if (assistantPid.state === "dead") {
    return { ok: true, state: "sleeping", pid: assistantPid.pid };
  }
  if (assistantPid.state === "invalid") {
    return {
      ok: true,
      state: "crashed",
      detail: "assistant PID file is invalid",
    };
  }

  const gatewayPid = readPidState(getGatewayPidPath(resources.instanceDir));
  if (gatewayPid.state === "starting") {
    return { ok: true, state: "starting", pid: assistantPid.pid };
  }
  if (gatewayPid.state !== "alive") {
    if (
      isFreshPidState(assistantPid, observedAtMs) ||
      isFreshPidState(gatewayPid, observedAtMs)
    ) {
      return { ok: true, state: "starting", pid: assistantPid.pid };
    }
    return {
      ok: true,
      state: "crashed",
      pid: assistantPid.pid,
      detail: "gateway process is not running",
    };
  }

  switch (await probeReadiness(resources.gatewayPort)) {
    case "ready":
      return { ok: true, state: "healthy", pid: assistantPid.pid };
    case "starting":
      return { ok: true, state: "starting", pid: assistantPid.pid };
    case "migrations_failed":
      return {
        ok: true,
        state: "unhealthy",
        pid: assistantPid.pid,
        detail: "assistant database migrations failed — restart to recover",
      };
    case "assistant_unreachable":
      if (isFreshPidState(assistantPid, observedAtMs)) {
        return { ok: true, state: "starting", pid: assistantPid.pid };
      }
      return {
        ok: true,
        state: "crashed",
        pid: assistantPid.pid,
        detail: "assistant process is not responding",
      };
    case "gateway_unreachable":
      if (isFreshPidState(gatewayPid, observedAtMs)) {
        return { ok: true, state: "starting", pid: gatewayPid.pid };
      }
      return {
        ok: true,
        state: "crashed",
        pid: gatewayPid.pid,
        detail: "gateway process is not responding",
      };
  }
}

export async function getLocalAssistantStatus(
  lockfilePaths: string[],
  assistantId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<LocalAssistantStatusResult> {
  try {
    assertSafePathSegment(assistantId, "assistant ID");
  } catch {
    return { ok: false, status: 400, error: "Invalid assistant ID" };
  }
  const result = getLockfileData(lockfilePaths);
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.error ?? "Failed to read lockfile",
    };
  }

  const entry = localOnlyEntry(
    result.data.assistants.find(
      (assistant) => assistant.assistantId === assistantId,
    ),
  );
  if (!entry) {
    return { ok: false, status: 404, error: "Local assistant not found" };
  }

  return runtimeStatusForEntry(
    entry,
    findRawAssistant(result.raw, assistantId),
    env,
  );
}
