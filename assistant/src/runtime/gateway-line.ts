import { existsSync, statSync } from "node:fs";

import {
  ensureSocketDir,
  resolveAssistantHttpEndpoint,
} from "@vellumai/ipc-server-utils";

import { ensureSocketPathFree } from "../ipc/socket-cleanup.js";
import { getLogger } from "../util/logger.js";
import { getWorkspaceDir } from "../util/platform.js";

const log = getLogger("gateway-line");

const CHECK_INTERVAL_MS = 5_000;

type Listener = Pick<ReturnType<typeof Bun.serve>, "stop">;

export function getGatewayLinePath(): string {
  return resolveAssistantHttpEndpoint({ workspaceDir: getWorkspaceDir() }).path;
}

/**
 * The gateway's private way in: the assistant's HTTP API on a socket file only
 * the user running the assistant can open.
 */
export class GatewayLine {
  private listener: Listener | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly path: string,
    private readonly listen: (path: string) => Listener,
  ) {}

  /** Throws when the file is taken or can't be made private. */
  async start(): Promise<void> {
    ensureSocketDir(this.path);
    await ensureSocketPathFree(this.path);
    this.listener = this.open();
    this.timer = setInterval(() => {
      try {
        this.reopenIfMissing();
      } catch (err) {
        log.error(
          { err, path: this.path },
          "Failed to reopen the gateway line",
        );
      }
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
    log.info({ path: this.path }, "Gateway line listening");
  }

  /**
   * A cleanup tool can delete the file while the listener is alive, which
   * shuts out every new request. Returns whether the file had to be put back.
   */
  reopenIfMissing(): boolean {
    if (existsSync(this.path)) {
      return false;
    }
    log.warn({ path: this.path }, "Gateway line file is missing, reopening");
    // Stopping deletes whatever file is at the path, so the old listener goes
    // first. It finishes the requests it already has.
    void this.listener?.stop();
    ensureSocketDir(this.path);
    this.listener = this.open();
    return true;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    void this.listener?.stop(true);
    this.listener = null;
  }

  private open(): Listener {
    // Set before the file exists, so it is never open to others, even briefly.
    const previousUmask = process.umask(0o177);
    let listener: Listener;
    try {
      listener = this.listen(this.path);
    } finally {
      process.umask(previousUmask);
    }
    if ((statSync(this.path).mode & 0o077) !== 0) {
      void listener.stop(true);
      throw new Error(
        `The gateway's socket file ${this.path} can be opened by other users of this computer.`,
      );
    }
    return listener;
  }
}
