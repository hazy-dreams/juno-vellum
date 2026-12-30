import { getConfig } from "../../config/loader.js";

/**
 * Seconds a `bash` or `host_bash` command may run before it is killed.
 *
 * The short default keeps a hung command from blocking a turn. A background
 * command blocks nothing, so it gets the maximum unless the call sets a limit.
 */
export function resolveShellTimeoutSec(
  requestedSec: number | undefined,
  background: boolean,
): number {
  const { shellDefaultTimeoutSec, shellMaxTimeoutSec } = getConfig().timeouts;
  const defaultSec = background ? shellMaxTimeoutSec : shellDefaultTimeoutSec;
  return Math.max(1, Math.min(requestedSec ?? defaultSec, shellMaxTimeoutSec));
}
