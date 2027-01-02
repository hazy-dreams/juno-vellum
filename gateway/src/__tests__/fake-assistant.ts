import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Minimal fake assistant for tests: answers every call on the private line
 * with { status: "ok" }, so the gateway's waitForAssistant() poll passes and
 * it starts right away.
 */
export function startFakeAssistant(workspaceDir: string) {
  mkdirSync(workspaceDir, { recursive: true });
  return Bun.serve({
    unix: join(workspaceDir, "assistant-http.sock"),
    fetch: () => Response.json({ result: { status: "ok" } }),
  });
}
