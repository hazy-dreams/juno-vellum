/**
 * IPC-only route that refreshes an OAuth access token for another process (a
 * CLI command, a sidecar worker). See `refreshAccessToken` for why the
 * assistant does every refresh.
 */

import { z } from "zod";

import { RouteError } from "../../runtime/routes/errors.js";
import type { RouteHandlerArgs } from "../../runtime/routes/types.js";
import {
  OAUTH_REFRESH_IPC_METHOD,
  refreshAccessToken,
  TOKEN_EXPIRED_ERROR_CODE,
  TokenExpiredError,
} from "../../security/token-manager.js";

const RefreshParamsSchema = z.object({
  service: z.string().min(1),
  connectionId: z.string().min(1),
});

async function handleRefresh({
  body = {},
}: RouteHandlerArgs): Promise<{ token: string }> {
  const { service, connectionId } = RefreshParamsSchema.parse(body);
  try {
    return { token: await refreshAccessToken(service, connectionId) };
  } catch (err) {
    if (err instanceof TokenExpiredError) {
      throw new RouteError(err.message, TOKEN_EXPIRED_ERROR_CODE, 401);
    }
    throw err;
  }
}

export const OAUTH_REFRESH_IPC_METHODS: Record<
  string,
  (args: RouteHandlerArgs) => unknown
> = {
  [OAUTH_REFRESH_IPC_METHOD]: handleRefresh,
};
