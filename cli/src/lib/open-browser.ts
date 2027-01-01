import { spawn } from "node:child_process";

/**
 * Open a URL in the user's default browser. Best-effort: a failure to launch is
 * swallowed so the caller can still surface the URL for the user to copy.
 */
export function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [url], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  child.on("error", () => {
    // Silently ignore — the user can still copy the URL from the console.
  });
  child.unref();
}
