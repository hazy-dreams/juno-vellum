import { z } from "zod";

import { loopbackSafeFetch } from "./loopback-fetch.js";

export type HttpProbeEndpoint = "healthz" | "readyz";

/**
 * Where a service answers its health checks: the gateway on a local port, the
 * assistant on its private socket file.
 */
export type ServiceAddress = number | string;

function fetchProbe(
  address: ServiceAddress,
  endpoint: HttpProbeEndpoint,
  timeoutMs: number,
): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  return typeof address === "number"
    ? loopbackSafeFetch(`http://127.0.0.1:${address}/${endpoint}`, { signal })
    : fetch(`http://assistant/${endpoint}`, { unix: address, signal });
}

async function httpProbe(
  address: ServiceAddress,
  endpoint: HttpProbeEndpoint,
  timeoutMs: number,
): Promise<boolean> {
  try {
    return (await fetchProbe(address, endpoint, timeoutMs)).ok;
  } catch {
    return false;
  }
}

/**
 * Perform an HTTP health check against a service's `/healthz` endpoint.
 * Returns true if it responds with HTTP 200, false otherwise.
 */
export async function httpHealthCheck(
  address: ServiceAddress,
  timeoutMs = 1500,
): Promise<boolean> {
  return httpProbe(address, "healthz", timeoutMs);
}

const DaemonPidSchema = z.object({ pid: z.number().int().positive() });

/**
 * Ask the assistant answering on this socket file for its PID. It is the only
 * reliable source when the PID file is lost: on Linux, `lsof` on a socket file
 * can also list a process that does not hold it.
 */
export async function fetchDaemonPid(
  socketPath: string,
): Promise<number | undefined> {
  try {
    const response = await fetchProbe(socketPath, "healthz", 1500);
    const parsed = DaemonPidSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Poll a daemon probe endpoint until it responds with 200 or the timeout is
 * reached.
 *
 * Returns true if the daemon became ready within the timeout, false otherwise.
 */
export async function waitForDaemonReady(
  address: ServiceAddress,
  timeoutMs = 60000,
  endpoint: HttpProbeEndpoint = "healthz",
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await httpProbe(address, endpoint, 1500)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/**
 * Migration-aware daemon readiness, derived from the `/readyz` BODY rather
 * than its status code. The status code is the k8s contract — 200 while
 * migrations run so the pod stays in service, 503 only on migration failure —
 * so `response.ok` alone cannot distinguish "ready" from "still migrating".
 */
export type DaemonReadiness = "ready" | "migrating" | "failed" | "unreachable";

/**
 * Classify a `/readyz` response (daemon-direct or proxied through the
 * gateway, which forwards the assistant's readiness body). Shared by the
 * local daemon probe and the docker upgrade/hatch readiness waits so there is
 * exactly one reader of the readiness wire shape.
 *
 * Any HTTP-answered response proves the daemon is alive, so a non-ready
 * answer without a failed-migrations body classifies as "migrating" — this
 * covers legacy daemons whose strict `/readyz` returns 503 with a `notReady`
 * body throughout startup. "unreachable" is reserved for the no-answer case
 * (the caller's fetch threw).
 */
export function classifyReadyzResponse(
  ok: boolean,
  body: unknown,
): Exclude<DaemonReadiness, "unreachable"> {
  const readiness = body as {
    ready?: boolean;
    dbMigrations?: { state?: string };
  } | null;
  if (readiness?.dbMigrations?.state === "failed") return "failed";
  // A 200 with no explicit `ready: false` counts as ready — this also
  // covers daemons that predate the migration-state body.
  if (ok && readiness?.ready !== false) return "ready";
  return "migrating";
}

/** Single `/readyz` probe, classified from the response body. */
export async function probeDaemonReadiness(
  address: ServiceAddress,
  timeoutMs = 1500,
): Promise<DaemonReadiness> {
  try {
    const response = await fetchProbe(address, "readyz", timeoutMs);
    const body = (await response.json().catch(() => null)) as unknown;
    return classifyReadyzResponse(response.ok, body);
  } catch {
    return "unreachable";
  }
}

/**
 * `probeDaemonReadiness` with one retry on a transient timeout: a single
 * probe's 1.5s budget can elapse while a synchronous migration step blocks
 * the daemon's event loop, misreporting a live daemon as unreachable.
 */
export async function probeDaemonReadinessWithRetry(
  address: ServiceAddress,
): Promise<DaemonReadiness> {
  const first = await probeDaemonReadiness(address);
  if (first !== "unreachable") {
    return first;
  }
  return probeDaemonReadiness(address);
}

/**
 * Poll `/readyz` until the daemon is ready, its migrations have terminally
 * FAILED (returned immediately — failed never recovers without a restart, so
 * waiting out the deadline would be pure delay), or `deadlineMs` passes.
 * Returns the last observed readiness.
 */
export async function waitForDaemonMigrationsReady(
  address: ServiceAddress,
  deadlineMs: number,
): Promise<DaemonReadiness> {
  let last: DaemonReadiness = "unreachable";
  for (;;) {
    last = await probeDaemonReadiness(address);
    if (last === "ready" || last === "failed") return last;
    if (Date.now() >= deadlineMs) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
}
