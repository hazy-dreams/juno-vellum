import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DARWIN_UNIX_SOCKET_MAX_PATH_BYTES = 103;
const DEFAULT_UNIX_SOCKET_MAX_PATH_BYTES = 107;
const IPC_TMP_DIR_NAME = "vellum-ipc";

/**
 * Where the assistant answers the gateway's own calls. The assistant serves it
 * only on the gateway's private line, and the gateway never forwards an
 * outside request to it.
 */
export const GATEWAY_CALLS_PATH = "/gateway-calls/";

/**
 * Who a request on the gateway's private line is from, as JSON with a
 * `subject` and a `scopeProfile`. The gateway has checked that identity and
 * sets this header on every request itself, replacing any a client sent.
 */
export const CALLER_HEADER = "x-vellum-caller";

export type IpcSocketPathSource =
  "env-override" | "workspace" | "tmp-hash" | "tmp-short-hash";

export interface IpcSocketPathResolution {
  path: string;
  source: IpcSocketPathSource;
}

export interface IpcEndpointOptions {
  workspaceDir: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

function getUnixSocketMaxPathBytes(platform: NodeJS.Platform): number {
  return platform === "darwin"
    ? DARWIN_UNIX_SOCKET_MAX_PATH_BYTES
    : DEFAULT_UNIX_SOCKET_MAX_PATH_BYTES;
}

function isPathWithinSocketLimit(path: string, maxPathBytes: number): boolean {
  return Buffer.byteLength(path, "utf8") <= maxPathBytes;
}

/**
 * Derive the env var name and socket filename from a socket name.
 *
 * Examples (hyphens in the name become underscores in the env var):
 */
function deriveSocketNames(socketName: string): {
  envVar: string;
  fileName: string;
} {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(socketName)) {
    throw new Error(`Invalid IPC endpoint name: ${socketName}`);
  }
  const envVar = `${socketName.toUpperCase().replace(/-/g, "_")}_IPC_SOCKET_DIR`;
  const fileName = `${socketName}.sock`;
  return { envVar, fileName };
}

export function removeIpcEndpointFile(endpointPath: string): void {
  try {
    unlinkSync(endpointPath);
  } catch {
    // Already absent.
  }
}

/**
 * Resolve the path to an IPC socket file.
 *
 * Resolution order: env override, workspace path, then a bounded temporary
 * path when the workspace path exceeds the AF_UNIX limit.
 */
export function resolveIpcEndpoint(
  socketName: string,
  options: IpcEndpointOptions,
): IpcSocketPathResolution {
  const { envVar, fileName } = deriveSocketNames(socketName);
  return resolveSocketFile(envVar, fileName, options);
}

/**
 * Resolve the socket file that carries the assistant's HTTP API to the gateway.
 * It always sits in the same folder as `assistant.sock`.
 */
export function resolveAssistantHttpEndpoint(
  options: IpcEndpointOptions,
): IpcSocketPathResolution {
  const { envVar } = deriveSocketNames("assistant");
  return resolveSocketFile(envVar, "assistant-http.sock", options);
}

function resolveSocketFile(
  envVar: string,
  fileName: string,
  options: IpcEndpointOptions,
): IpcSocketPathResolution {
  // Explicit override via env var.
  const envSocketDir = (options.env ?? process.env)[envVar]?.trim();
  if (envSocketDir) {
    return {
      path: join(envSocketDir, fileName),
      source: "env-override",
    };
  }

  const maxPathBytes = getUnixSocketMaxPathBytes(
    options.platform ?? process.platform,
  );
  const workspacePath = join(options.workspaceDir, fileName);

  if (isPathWithinSocketLimit(workspacePath, maxPathBytes)) {
    return {
      path: workspacePath,
      source: "workspace",
    };
  }

  // Workspace path exceeds AF_UNIX limit - fall back to tmpdir.
  const hash = createHash("sha256")
    .update(workspacePath)
    .digest("hex")
    .slice(0, 12);
  const hashedPath = join(tmpdir(), IPC_TMP_DIR_NAME, `${hash}-${fileName}`);
  if (isPathWithinSocketLimit(hashedPath, maxPathBytes)) {
    return {
      path: hashedPath,
      source: "tmp-hash",
    };
  }

  return {
    path: join(tmpdir(), `v-${hash}.sock`),
    source: "tmp-short-hash",
  };
}
