/** Filters the ROUTES array down to the routes the IPC server serves. */

import type { RouteDefinition } from "../../runtime/routes/types.js";

export function routeDefinitionsToIpcMethods(
  routes: RouteDefinition[],
): RouteDefinition[] {
  return routes.filter((r) => !r.requireGuardian && !r.isPublic);
}
