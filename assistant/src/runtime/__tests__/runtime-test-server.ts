import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RuntimeHttpServer } from "../http-server.js";

/** Stands for the assistant in request URLs; a socket file has no host. */
export const ASSISTANT_URL = "http://assistant";

export type RuntimeTestServer = Awaited<ReturnType<typeof serveRuntime>>;

/** Start a real `RuntimeHttpServer` on a socket file of its own. */
export async function serveRuntime() {
  // Short on purpose: macOS limits socket paths to 103 bytes.
  const dir = mkdtempSync(join(tmpdir(), "rt-"));
  const path = join(dir, "l.sock");
  const server = new RuntimeHttpServer();
  await server.start(path);
  return {
    path,
    fetch: (url: string, init?: RequestInit) =>
      fetch(url, { ...init, unix: path }),
    openWebSocket: (route: string, headers?: Record<string, string>) =>
      // The DOM type knows only protocols here; Bun also takes headers.
      new WebSocket(`ws+unix://${path}:${route}`, {
        headers,
      } as unknown as string[]),
    stop: async () => {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
