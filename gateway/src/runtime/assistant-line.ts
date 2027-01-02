import {
  CALLER_HEADER,
  GATEWAY_CALLS_PATH,
  resolveAssistantHttpEndpoint,
} from "@vellumai/ipc-server-utils";

import type { ScopeProfile } from "../auth/types.js";
import { fetchImpl, type FetchInit } from "../fetch.js";
import { getWorkspaceDir } from "../paths.js";

/** The socket file that carries the assistant's HTTP API to this gateway. */
export function getAssistantLinePath(): string {
  return resolveAssistantHttpEndpoint({ workspaceDir: getWorkspaceDir() }).path;
}

/**
 * Who a request to the assistant is from. The gateway has checked it; the
 * assistant decides what they may do.
 */
export interface AssistantCaller {
  subject: string;
  scopeProfile: ScopeProfile;
}

const GATEWAY: AssistantCaller = {
  subject: "svc:gateway:self",
  scopeProfile: "gateway_service_v1",
};

/** Events the gateway passes on after checking the sender's webhook. */
export const WEBHOOK_INGRESS: AssistantCaller = {
  subject: "svc:gateway:self",
  scopeProfile: "gateway_ingress_v1",
};

function send(
  input: string | URL | Request,
  init?: FetchInit,
): Promise<Response> {
  return fetchImpl(input, { ...init, unix: getAssistantLinePath() });
}

/**
 * Send a request to the assistant over the private line, as `caller` or else
 * as the gateway itself. Every request meant for the assistant goes through
 * here; the URL's host is ignored.
 *
 * The assistant answers {@link callAssistant} without asking who is calling,
 * so a forwarded request never reaches that path, and a redirect goes back to
 * whoever asked instead of being followed there.
 */
export async function fetchAssistant(
  input: string | URL | Request,
  init?: FetchInit,
  caller: AssistantCaller = GATEWAY,
): Promise<Response> {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  if (pathname.startsWith(GATEWAY_CALLS_PATH)) {
    return Response.json(
      { error: "Not found", source: "gateway" },
      { status: 404 },
    );
  }
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set(CALLER_HEADER, JSON.stringify(caller));
  return send(input, { ...init, headers, redirect: "manual" });
}

/** Open a live connection to the assistant as the gateway itself. */
export function openAssistantStream(
  path: string,
  params: Record<string, string> = {},
): WebSocket {
  return new WebSocket(
    `ws+unix://${getAssistantLinePath()}:${path}?${new URLSearchParams(params)}`,
    // The DOM type knows only protocols here; Bun also takes headers.
    {
      headers: { [CALLER_HEADER]: JSON.stringify(GATEWAY) },
    } as unknown as string[],
  );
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
