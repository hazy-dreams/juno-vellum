import {
  GATEWAY_CALLS_PATH,
  resolveAssistantHttpEndpoint,
} from "@vellumai/ipc-server-utils";

import { fetchImpl, type FetchInit } from "../fetch.js";
import { getWorkspaceDir } from "../paths.js";

/** The socket file that carries the assistant's HTTP API to this gateway. */
export function getAssistantLinePath(): string {
  return resolveAssistantHttpEndpoint({ workspaceDir: getWorkspaceDir() }).path;
}

function send(
  input: string | URL | Request,
  init?: FetchInit,
): Promise<Response> {
  return fetchImpl(input, { ...init, unix: getAssistantLinePath() });
}

/**
 * Forward a request to the assistant over the private line. Every request
 * meant for the assistant goes through here; the URL's host is ignored.
 *
 * The assistant answers {@link callAssistant} without asking who is calling,
 * so a forwarded request never reaches that path, and a redirect goes back to
 * whoever asked instead of being followed there.
 */
export async function fetchAssistant(
  input: string | URL | Request,
  init?: FetchInit,
): Promise<Response> {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  if (pathname.startsWith(GATEWAY_CALLS_PATH)) {
    return Response.json(
      { error: "Not found", source: "gateway" },
      { status: 404 },
    );
  }
  return send(input, { ...init, redirect: "manual" });
}

/** Call one of the assistant's methods as the gateway itself. */
export function callAssistant(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<Response> {
  return send(`http://assistant${GATEWAY_CALLS_PATH}${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  });
}
