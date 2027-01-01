import { describe, expect, test } from "bun:test";

import type { RouteDefinition } from "../../../runtime/routes/types.js";
import { routeDefinitionsToIpcMethods } from "../route-adapter.js";

function defineRoute(overrides: Partial<RouteDefinition>): RouteDefinition {
  return {
    operationId: "test_route",
    endpoint: "test",
    method: "GET",
    handler: () => ({}),
    policy: null,
    ...overrides,
  };
}

describe("routeDefinitionsToIpcMethods", () => {
  test("leaves out routes that are public or require the guardian", () => {
    const result = routeDefinitionsToIpcMethods([
      defineRoute({ operationId: "ok" }),
      defineRoute({ operationId: "guarded", requireGuardian: true }),
      defineRoute({ operationId: "pub", isPublic: true }),
    ]);
    expect(result.map((r) => r.operationId)).toEqual(["ok"]);
  });
});
