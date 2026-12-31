import { z } from "zod";

import type { GatewayRouteDefinition } from "../http/routes/types.js";

/**
 * OpenAPI metadata for the recovery key and Google Drive backups, which the
 * app's generated client comes from. The handlers are in `backup-routes.ts`.
 * Schema-only, so the codegen script can import it on its own.
 */

export const DriveSwitchSchema = z.object({
  enabled: z.boolean(),
  account: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The connected Google account to use. Needed when there are several.",
    ),
});

const DriveBackupsSchema = z.object({
  enabled: z.boolean(),
  account: z.string().nullable().describe("The Google account backups go to"),
  backups: z
    .array(
      z.object({
        name: z.string(),
        created_at: z.string(),
        size_bytes: z.number().nullable(),
      }),
    )
    .describe("Newest first. Empty while this is off."),
  uploading: z.boolean(),
  sent_bytes: z.number().nullable(),
  total_bytes: z.number().nullable(),
  error: z
    .string()
    .nullable()
    .describe("Why the last upload failed, or why Drive can't be read"),
});

export type DriveBackupsResponse = z.infer<typeof DriveBackupsSchema>;

export const ROUTES: GatewayRouteDefinition[] = [
  {
    path: "/v1/backups/recovery-key",
    method: "get",
    operationId: "backupsRecoveryKey",
    summary: "Get the backup recovery key",
    description:
      "Returns the key that opens encrypted backups, making it on first use. Only the guardian can call this, never the assistant.",
    tags: ["backups"],
    responseBody: z.object({ key: z.string() }),
  },
  {
    path: "/v1/backups/drive",
    method: "get",
    operationId: "backupsDriveGet",
    summary: "Google Drive backups",
    description:
      "Whether Google Drive backups are on, what this assistant has in Drive, and the upload that is running. Only the guardian can call this.",
    tags: ["backups"],
    responseBody: DriveBackupsSchema,
  },
  {
    path: "/v1/backups/drive",
    method: "put",
    operationId: "backupsDrivePut",
    summary: "Turn Google Drive backups on or off",
    description:
      "Turning them on starts an upload if Drive has no recent backup. Only the guardian can call this.",
    tags: ["backups"],
    requestBody: DriveSwitchSchema,
    responseBody: z.object({ enabled: z.boolean() }),
  },
];
