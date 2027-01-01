/**
 * The tokens the assistant may ask for. Only the gateway holds the signing
 * key, so it also decides who each token names and what it opens; the
 * assistant cannot ask for a login.
 */

import {
  type SignedTokenIpcResponse,
  SignOAuthProxyGrantIpcParamsSchema,
} from "@vellumai/gateway-client/gateway-ipc-contracts";

import {
  mintOAuthProxyGrant,
  mintSpeechRelayToken,
} from "../auth/token-exchange.js";
import { ipcRoute, type IpcRoute } from "./server.js";

export const tokenSigningRoutes: IpcRoute[] = [
  {
    method: "sign_speech_relay_token",
    handler: (): SignedTokenIpcResponse => ({ token: mintSpeechRelayToken() }),
  },
  ipcRoute({
    method: "sign_oauth_proxy_grant",
    schema: SignOAuthProxyGrantIpcParamsSchema,
    handler: ({ connection, ttlSeconds }): SignedTokenIpcResponse => ({
      token: mintOAuthProxyGrant(connection, ttlSeconds),
    }),
  }),
];
