import { z } from "zod";

export const HeartbeatConfigSchema = z
  .object({
    enabled: z
      .boolean({ error: "heartbeat.enabled must be a boolean" })
      .default(false)
      .describe("Whether heartbeats are enabled"),
    quietMinutes: z
      .number({ error: "heartbeat.quietMinutes must be a number" })
      .positive("heartbeat.quietMinutes must be greater than 0")
      .default(15)
      .describe(
        "How many minutes the main conversation has to be quiet before a heartbeat",
      ),
  })
  .describe(
    "Heartbeats: once the main conversation goes quiet, the assistant takes one look at it with the instructions in HEARTBEAT.md",
  );

export type HeartbeatConfig = z.infer<typeof HeartbeatConfigSchema>;
