import { resolveAssistantHttpEndpoint } from "@vellumai/ipc-server-utils";

import { fetchImpl, type FetchInit } from "../fetch.js";
import { getWorkspaceDir } from "../paths.js";

/** The socket file that carries the assistant's HTTP API to this gateway. */
export function getAssistantLinePath(): string {
  return resolveAssistantHttpEndpoint({ workspaceDir: getWorkspaceDir() }).path;
}

/**
 * Send a request to the assistant over the private line. Every request meant
 * for the assistant goes through here; the URL's host is ignored.
 */
export function fetchAssistant(
  input: string | URL | Request,
  init?: FetchInit,
): Promise<Response> {
  return fetchImpl(input, { ...init, unix: getAssistantLinePath() });
}
