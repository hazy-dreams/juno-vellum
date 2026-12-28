import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { z } from "zod";

import { getLifecycleCliSpec } from "../config/env-registry.js";
import { getLogger } from "../util/logger.js";
import { ConflictError, InternalError } from "./routes/errors.js";

const log = getLogger("self-lifecycle");

const execFileAsync = promisify(execFile);

/** Sits above the CLI's own wait for its detached process to begin. */
const LAUNCH_TIMEOUT_MS = 30_000;

const lifecycleCliSchema = z.object({
  command: z.tuple([z.string().min(1)]).rest(z.string()),
  assistantId: z.string().min(1),
  /** Names of variables the CLI must not inherit from this process. */
  unsetEnv: z.array(z.string()),
  /** Settings the CLI was started with, which this process may lack. */
  setEnv: z.record(z.string(), z.string()),
});

/** Changes on every start, so a client can tell a restarted assistant apart. */
export const PROCESS_STARTED_AT = new Date(
  performance.timeOrigin,
).toISOString();

/**
 * Hand a restart or upgrade to the CLI, which runs it in a process that
 * outlives this one. Resolves with the CLI's output once that process is up.
 */
async function launchDetached(
  action: "restart" | "upgrade",
  options: string[] = [],
): Promise<string> {
  const raw = getLifecycleCliSpec();
  if (!raw) {
    throw new ConflictError(
      `This assistant can't ${action} itself. Do it on the machine it runs on.`,
    );
  }
  const { command, assistantId, unsetEnv, setEnv } = lifecycleCliSchema.parse(
    JSON.parse(raw),
  );
  const [file, ...args] = command;
  const env = { ...process.env };
  for (const name of unsetEnv) {
    delete env[name];
  }
  Object.assign(env, setEnv);
  try {
    const { stdout } = await execFileAsync(
      file,
      [...args, action, assistantId, ...options, "--detach"],
      { env, timeout: LAUNCH_TIMEOUT_MS, windowsHide: true },
    );
    log.info({ action, options }, "Lifecycle command launched");
    return stdout.trim();
  } catch (err) {
    log.error({ err, action, options }, "Could not launch a lifecycle command");
    const reason = (err as { stderr?: string }).stderr?.trim();
    throw new InternalError(reason || `The ${action} could not be started.`);
  }
}

/** The assistant stops shortly after this resolves. */
export async function beginSelfRestart(): Promise<void> {
  await launchDetached("restart");
}

/**
 * The assistant keeps running while the CLI builds the new version, then stops
 * when it is idle. "latest" is the CLI's own default. Resolves with the CLI's
 * account of what it started.
 */
export function beginSelfUpgrade(version: string): Promise<string> {
  return launchDetached(
    "upgrade",
    version === "latest" ? [] : ["--version", version],
  );
}
