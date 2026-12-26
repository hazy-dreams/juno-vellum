/** Matches runtime HTTP requests against `ROUTES` and dispatches them. */

import { tokenMayReachRoute } from "@vellumai/gateway-client";

import { getLogger } from "../util/logger.js";
import { enforcePolicy, type RoutePolicy } from "./auth/route-policy.js";
import type { AuthContext } from "./auth/types.js";
import { httpError } from "./http-errors.js";
import { withErrorHandling } from "./middleware/error-handler.js";
import { handleHttpRoute } from "./routes/http-adapter.js";
import { ROUTES } from "./routes/index.js";
import type { RouteDefinition } from "./routes/types.js";
import { resolveSharedPrincipalFresh } from "./shared-principal-lookup.js";

const log = getLogger("http-router");

export interface RouteMatch {
  route: RouteDefinition;
  endpoint: string;
  /** Path params as spelled in the URL, still percent-encoded. */
  encodedParams: Record<string, string>;
}

export class HttpRouter {
  private readonly compiledRoutes = ROUTES.map((route) => ({
    route,
    pattern: compilePattern(route),
  }));

  /** The first route, in declaration order, that serves this request. */
  match(method: string, endpoint: string): RouteMatch | null {
    const path = endpoint.replace(/\/$/, "");
    for (const { route, pattern } of this.compiledRoutes) {
      if (route.method !== method) {
        continue;
      }
      const found = pattern.exec(path);
      if (found) {
        return { route, endpoint, encodedParams: found.groups ?? {} };
      }
    }
    return null;
  }
}

/** Runs a matched route once the caller passes its trust class and policy. */
export async function dispatchRoute(
  { route, endpoint, encodedParams }: RouteMatch,
  req: Request,
  url: URL,
  authContext: AuthContext,
): Promise<Response> {
  const trustDenied = await enforceTrustClass(
    route.endpoint,
    route.policy,
    authContext,
  );
  if (trustDenied) {
    return trustDenied;
  }

  const pathParams: Record<string, string> = {};
  try {
    for (const [name, value] of Object.entries(encodedParams)) {
      pathParams[name] = decodeURIComponent(value);
    }
  } catch {
    return httpError(
      "BAD_REQUEST",
      "Malformed percent-encoding in URL path parameter",
      400,
    );
  }

  const policyDenied = enforcePolicy(route.endpoint, route.policy, authContext);
  if (policyDenied) {
    return policyDenied;
  }

  return withErrorHandling(endpoint, () =>
    handleHttpRoute(route, { req, url, pathParams, authContext }),
  );
}

/**
 * Refuses a caller on a route that does not admit its trust class, with the
 * same 404 an unmatched path gets so it cannot probe which routes exist. It
 * runs ahead of path decoding and the scope check so neither can answer 400 or
 * 403 first, and under the dev auth bypass too, because a trust-checked
 * context exists only when its bearer was verified.
 *
 * A trust-exempt profile (see {@link isTrustCheckedScopeProfile}) counts as
 * the guardian with no lookup, so guardian, service and local callers never
 * wait on the gateway here. A trust-checked one is read fresh, matching the
 * gateway's per-request ACL read on the IPC path, so a revoked contact is
 * refused on its next request.
 */
async function enforceTrustClass(
  endpoint: string,
  policy: RoutePolicy | null,
  authContext: AuthContext,
): Promise<Response | null> {
  const principalId = authContext.actorPrincipalId;
  const admitted = await tokenMayReachRoute(
    authContext.scopeProfile,
    policy?.allowedTrustClasses,
    async () =>
      principalId
        ? (await resolveSharedPrincipalFresh(principalId)).trustClass
        : undefined,
  );
  if (admitted) {
    return null;
  }
  log.warn(
    {
      endpoint,
      scopeProfile: authContext.scopeProfile,
      actorPrincipalId: principalId,
    },
    "Route policy denied: trust class not admitted",
  );
  return httpError("NOT_FOUND", "Not found", 404);
}

const UUID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/**
 * `calls/:id/cancel` becomes `^calls/(?<id>[^/]+)/cancel$`. A `:name*` segment
 * also matches slashes, and a param typed `uuid` matches only a UUID, so it
 * can't shadow a literal sibling route.
 */
function compilePattern(route: RouteDefinition): RegExp {
  const source = route.endpoint
    .split("/")
    .map((segment) => {
      const param = /^:(\w+)(\*?)$/.exec(segment);
      if (!param) {
        return RegExp.escape(segment);
      }
      const [, name, catchAll] = param;
      if (catchAll) {
        return `(?<${name}>.+)`;
      }
      const isUuid = route.pathParams?.some(
        (p) => p.name === name && p.type === "uuid",
      );
      return `(?<${name}>${isUuid ? UUID_PATTERN : "[^/]+"})`;
    })
    .join("/");
  return new RegExp(`^${source}$`);
}
