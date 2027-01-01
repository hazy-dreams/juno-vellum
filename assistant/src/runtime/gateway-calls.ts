import { GATEWAY_CALLS_PATH } from "@vellumai/ipc-server-utils";
import { z } from "zod";

import {
  getDbMigrationReadiness,
  isDbMigrationGateBypassed,
} from "../daemon/daemon-readiness.js";
import { injectLocalActorHeader } from "../ipc/assistant-server.js";
import { mapGatewayIpcConnectError } from "../ipc/gateway-ipc-errors.js";
import { CHANNEL_REPLY_IPC_METHODS } from "../ipc/routes/channel-reply-ipc-routes.js";
import { CONTACTS_INFO_IPC_METHODS } from "../ipc/routes/contacts-info-ipc-routes.js";
import { CONTACTS_MIRROR_IPC_METHODS } from "../ipc/routes/contacts-mirror-ipc-routes.js";
import { type DbProxyParams, handleDbProxy } from "../ipc/routes/db-proxy.js";
import { GUARDIAN_LABEL_IPC_METHODS } from "../ipc/routes/guardian-label-ipc-routes.js";
import { INVITE_IPC_METHODS } from "../ipc/routes/invite-ipc-routes.js";
import { routeDefinitionsToIpcMethods } from "../ipc/routes/route-adapter.js";
import { getLogger } from "../util/logger.js";
import { httpError, type HttpErrorCode } from "./http-errors.js";
import { RouteError } from "./routes/errors.js";
import { ROUTES } from "./routes/index.js";
import type { RouteDefinition } from "./routes/types.js";

const log = getLogger("gateway-calls");

/** Each handler checks its own arguments; only `headers` are read here. */
const ArgsSchema = z.looseObject({
  headers: z.record(z.string(), z.string()).optional(),
});

/**
 * The calls the gateway makes for itself, as opposed to the requests it
 * forwards for someone else. Served only on the gateway's private line, and
 * the gateway never forwards an outside request to this path, so a call needs
 * no proof of who sent it.
 */
export class GatewayCalls {
  private readonly methods = new Map<string, RouteDefinition["handler"]>([
    ...routeDefinitionsToIpcMethods(ROUTES).map(
      (route) => [route.operationId, route.handler] as const,
    ),
    ...[
      INVITE_IPC_METHODS,
      CHANNEL_REPLY_IPC_METHODS,
      CONTACTS_INFO_IPC_METHODS,
      CONTACTS_MIRROR_IPC_METHODS,
      GUARDIAN_LABEL_IPC_METHODS,
    ].flatMap((methods) => Object.entries(methods)),
    ["db_proxy", (args) => handleDbProxy(args as unknown as DbProxyParams)],
  ]);

  /** Answers `req` when it is a call, or returns null when it isn't. */
  handle(req: Request): Promise<Response> | null {
    const { pathname } = new URL(req.url);
    if (req.method !== "POST" || !pathname.startsWith(GATEWAY_CALLS_PATH)) {
      return null;
    }
    return this.run(pathname.slice(GATEWAY_CALLS_PATH.length), req);
  }

  private async run(method: string, req: Request): Promise<Response> {
    const handler = this.methods.get(method);
    if (!handler) {
      return httpError("NOT_FOUND", `Unknown method: ${method}`, 404);
    }
    const migrations = getDbMigrationReadiness();
    if (!migrations.ready && !isDbMigrationGateBypassed(method)) {
      return httpError(
        "SERVICE_UNAVAILABLE",
        `Database migrations ${migrations.state}; '${method}' is temporarily unavailable`,
        503,
        migrations,
      );
    }
    try {
      const args = ArgsSchema.safeParse(await req.json());
      if (!args.success) {
        return httpError("BAD_REQUEST", args.error.message, 400);
      }
      return Response.json({
        result: await handler(injectLocalActorHeader(args.data)),
      });
    } catch (err) {
      log.warn({ err, method }, "Gateway call failed");
      const mapped = mapGatewayIpcConnectError(err);
      return mapped instanceof RouteError
        ? httpError(
            mapped.code as HttpErrorCode,
            mapped.message,
            mapped.statusCode,
            mapped.details,
          )
        : httpError("INTERNAL_ERROR", "Internal server error", 500);
    }
  }
}
