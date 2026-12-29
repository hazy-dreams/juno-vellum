/**
 * Route handlers for heartbeat management.
 *
 * All routes served by both the HTTP server and the IPC server via the
 * shared ROUTES array.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { z } from "zod";

import {
  getConfig,
  invalidateConfigCache,
  loadRawConfig,
  saveRawConfig,
} from "../../config/loader.js";
import { HeartbeatConfigSchema } from "../../config/schemas/heartbeat.js";
import {
  getLastHeartbeatRunAt,
  listHeartbeatRuns,
} from "../../heartbeat/heartbeat-run-store.js";
import {
  getNextHeartbeatAt,
  runHeartbeatNow,
} from "../../heartbeat/heartbeat-service.js";
import { getConversation } from "../../persistence/conversation-crud.js";
import { getUsageCostForConversationWindow } from "../../persistence/llm-usage-store.js";
import { readTextFileSync } from "../../util/fs.js";
import { getLogger } from "../../util/logger.js";
import { getWorkspacePromptPath } from "../../util/platform.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError, InternalError } from "./errors.js";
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
  enabled: z.boolean(),
  quietMinutes: z
    .number()
    .describe(
      "Minutes without a message in the main conversation before a heartbeat",
    ),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().nullable(),
  success: z.boolean(),
});

const HeartbeatConfigUpdateSchema = HeartbeatConfigSchema.partial();

async function heartbeatConfigResponse() {
  const { enabled, quietMinutes } = getConfig().heartbeat;
  return {
    enabled,
    quietMinutes,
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

function handleGetChecklist() {
  const path = getWorkspacePromptPath("HEARTBEAT.md");
  const content = readTextFileSync(path);
  return {
    content: content ?? "",
    isDefault: content == null,
  };
}

function handleWriteChecklist(body: Record<string, unknown>) {
  const content = body.content;
  if (typeof content !== "string") {
    throw new BadRequestError("content is required");
  }
  const path = getWorkspacePromptPath("HEARTBEAT.md");
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf-8");
    log.info("Heartbeat checklist updated");
    return { success: true };
  } catch (err) {
    log.error({ err }, "Failed to write heartbeat checklist");
    throw new InternalError("Failed to write checklist");
  }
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
    operationId: "getHeartbeatChecklist",
    endpoint: "heartbeat/checklist",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Get heartbeat checklist",
    description: "Return the HEARTBEAT.md checklist content.",
    tags: ["heartbeat"],
    responseBody: z.object({
      content: z.string().describe("Checklist markdown content"),
      isDefault: z.boolean().describe("True when no custom checklist exists"),
    }),
    handler: () => handleGetChecklist(),
  },
  {
    operationId: "writeHeartbeatChecklist",
    endpoint: "heartbeat/checklist",
    method: "PUT",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Write heartbeat checklist",
    description: "Overwrite the HEARTBEAT.md checklist content.",
    tags: ["heartbeat"],
    requestBody: z.object({
      content: z.string().describe("Checklist markdown content"),
    }),
    responseBody: z.object({
      success: z.boolean(),
    }),
    handler: ({ body }: RouteHandlerArgs) => handleWriteChecklist(body ?? {}),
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
    description: "Return the heartbeat settings and when the next one is due.",
    tags: ["heartbeat"],
    responseBody: HeartbeatConfigResponseSchema,
    handler: async (_args: RouteHandlerArgs) => heartbeatConfigResponse(),
  },
  {
    operationId: "updateHeartbeatConfig",
    endpoint: "heartbeat/config",
    method: "PUT",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Update heartbeat config",
    description: "Update the heartbeat settings.",
    tags: ["heartbeat"],
    requestBody: HeartbeatConfigUpdateSchema,
    responseBody: HeartbeatConfigResponseSchema,
    handler: async ({ body = {} }: RouteHandlerArgs) => {
      const parsed = HeartbeatConfigUpdateSchema.safeParse(body);
      if (!parsed.success) {
        throw new BadRequestError(z.prettifyError(parsed.error));
      }
      // Only the fields the caller sent: writing defaults to disk would hide
      // later changes to them.
      const patch = Object.fromEntries(
        Object.entries(parsed.data).filter(([key]) => key in body),
      );

      try {
        const raw = loadRawConfig();
        raw.heartbeat = {
          ...((raw.heartbeat as Record<string, unknown>) ?? {}),
          ...patch,
        };
        saveRawConfig(raw);
        invalidateConfigCache();
        log.info({ heartbeat: patch }, "Heartbeat config updated");
      } catch (err) {
        log.error({ err }, "Failed to save heartbeat config");
        throw new InternalError("Failed to save config");
      }

      return heartbeatConfigResponse();
    },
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
