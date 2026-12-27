/**
 * `subagent_messageable_changed` SSE event.
 *
 * Whether a finished subagent can still be started again with a message. It
 * can until it goes unused for a while or its page is closed. Not sent for a
 * working subagent, and a new `running` status ends what an earlier event
 * said.
 *
 * Canonical wire-contract source. Daemon code imports the type
 * directly from this file; external consumers import via
 * `@vellumai/assistant-api`.
 */

import { z } from "zod";

export const SubagentMessageableChangedEventSchema = z.object({
  type: z.literal("subagent_messageable_changed"),
  subagentId: z.string(),
  messageable: z.boolean(),
});

export type SubagentMessageableChangedEvent = z.infer<
  typeof SubagentMessageableChangedEventSchema
>;
