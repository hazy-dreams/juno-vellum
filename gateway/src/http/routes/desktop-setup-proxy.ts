import { proxyForwardToResponse } from "@vellumai/assistant-client";

import type { GatewayConfig } from "../../config.js";
import { fetchAssistant } from "../../runtime/assistant-line.js";

export function createDesktopSetupProxyHandler(config: GatewayConfig) {
  return (req: Request): Promise<Response> =>
    proxyForwardToResponse(req, {
      baseUrl: config.assistantRuntimeBaseUrl,
      path: "/v1/desktop/setup",
      timeoutMs: config.runtimeTimeoutMs,
      fetchImpl: fetchAssistant,
    });
}
