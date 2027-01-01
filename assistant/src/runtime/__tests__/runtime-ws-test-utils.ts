/** Shared pieces for suites that send requests to a real `RuntimeHttpServer`. */

import { CALLER_HEADER } from "@vellumai/ipc-server-utils";

import type { ScopeProfile } from "../auth/types.js";

/** The header in which the gateway says who a request is from. */
export function callerHeaders(
  subject: string,
  scopeProfile: ScopeProfile,
): Record<string, string> {
  return { [CALLER_HEADER]: JSON.stringify({ subject, scopeProfile }) };
}

export const gatewayHeaders = callerHeaders(
  "svc:gateway:self",
  "gateway_ingress_v1",
);

export function actorHeaders(principalId = "user-123"): Record<string, string> {
  return callerHeaders(`actor:self:${principalId}`, "actor_client_v1");
}

/** Headers of a WebSocket upgrade sent through plain `fetch`. */
export const upgradeHeaders = {
  Upgrade: "websocket",
  Connection: "Upgrade",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version": "13",
};

export function waitForClose(
  ws: WebSocket,
  timeoutMs = 2000,
): Promise<CloseEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket close"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
    };
    const onClose = (event: CloseEvent) => {
      cleanup();
      resolve(event);
    };
    const onError = () => {
      cleanup();
      reject(new Error("WebSocket close failed"));
    };
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
  });
}
