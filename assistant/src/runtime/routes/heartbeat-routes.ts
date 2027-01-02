/**
 * Route handlers for heartbeat management.
 *
 * All routes served by both the HTTP server and the IPC server via the
 * shared ROUTES array.
 */

import { z } from "zod";

import {
  getLastHeartbeatRunAt,
  listHeartbeatRuns,
} from "../../heartbeat/heartbeat-run-store.js";
import {
  areHeartbeatsOn,
  getNextHeartbeatAt,
  runHeartbeatNow,
} from "../../heartbeat/heartbeat-service.js";
import { getConversation } from "../../persistence/conversation-crud.js";
import { getUsageCostForConversationWindow } from "../../persistence/llm-usage-store.js";
import { getLogger } from "../../util/logger.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import {
  paginateRuns,
  parseRunsBeforeCursor,
  parseRunsLimit,
  RUNS_NEXT_CURSOR_SCHEMA,
  RUNS_PAGINATION_QUERY_PARAMS,
} from "./runs-pagination.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

const log = getLogger("heartbeat-routes");

const HeartbeatConfigResponseSchema = z.object({
  enabled: z
    .boolean()
    .describe("Heartbeats are on whenever the built-in memory is running"),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().nullable(),
  success: z.boolean(),
});

async function heartbeatConfigResponse() {
  return {
    enabled: areHeartbeatsOn(),
    nextRunAt: await getNextHeartbeatAt(),
    lastRunAt: getLastHeartbeatRunAt(),
    success: true,
  };
}

// ---------------------------------------------------------------------------
// Handlers (transport-agnostic)
// ---------------------------------------------------------------------------

function handleListRuns(queryParams: Record<string, string>) {
  const limit = parseRunsLimit(queryParams, 20);
  const before = parseRunsBeforeCursor(queryParams);

  const { rows, nextCursor } = paginateRuns(
    listHeartbeatRuns(limit + 1, before),
    limit,
    (r) => r.scheduledFor,
  );
  const now = Date.now();
  return {
    nextCursor,
    runs: rows.map((r) => {
      const conversation = r.conversationId
        ? getConversation(r.conversationId)
        : null;
      return {
        id: r.id,
        scheduledFor: r.scheduledFor,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        durationMs: r.durationMs,
        status: r.status,
        skipReason: r.skipReason,
        error: r.error,
        conversationId: r.conversationId,
        conversationExists: conversation != null,
        conversationArchivedAt: conversation?.archivedAt ?? null,
        estimatedCostUsd: r.conversationId
          ? getUsageCostForConversationWindow({
              conversationId: r.conversationId,
              from: r.startedAt ?? r.scheduledFor,
              to: r.finishedAt ?? now,
            })
          : 0,
        createdAt: r.createdAt,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Shared route definitions (HTTP + IPC)
// ---------------------------------------------------------------------------

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "listHeartbeatRuns",
    endpoint: "heartbeat/runs",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "List heartbeat runs",
    description: "Return recent heartbeat runs.",
    tags: ["heartbeat"],
    queryParams: RUNS_PAGINATION_QUERY_PARAMS(20),
    responseBody: z.object({
      runs: z
        .array(
          z.object({
            id: z.string(),
            scheduledFor: z.number(),
            startedAt: z.number().nullable(),
            finishedAt: z.number().nullable(),
            durationMs: z.number().nullable(),
            status: z.string(),
            skipReason: z.string().nullable(),
            error: z.string().nullable(),
            conversationId: z.string().nullable(),
            conversationExists: z.boolean(),
            conversationArchivedAt: z.number().nullable(),
            estimatedCostUsd: z.number(),
            createdAt: z.number(),
          }),
        )
        .describe("Heartbeat run records"),
      nextCursor: RUNS_NEXT_CURSOR_SCHEMA,
    }),
    handler: ({ queryParams }: RouteHandlerArgs) =>
      handleListRuns(queryParams ?? {}),
  },
  {
    operationId: "getHeartbeatConfig",
    endpoint: "heartbeat/config",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Get heartbeat config",
    description:
      "Return whether heartbeats are on and when the next one is due.",
    tags: ["heartbeat"],
    responseBody: HeartbeatConfigResponseSchema,
    handler: async (_args: RouteHandlerArgs) => heartbeatConfigResponse(),
  },
  {
    operationId: "runHeartbeatNow",
    endpoint: "heartbeat/run-now",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Run heartbeat now",
    description: "Trigger an immediate heartbeat run.",
    tags: ["heartbeat"],
    responseBody: z.object({
      success: z.boolean(),
      ran: z.boolean().describe("Whether the heartbeat actually ran"),
    }),
    handler: async (_args: RouteHandlerArgs) => {
      try {
        const ran = await runHeartbeatNow();
        return { success: true, ran };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err }, "Heartbeat run-now failed");
        return { success: false, ran: false, error: message };
      }
    },
  },
];
