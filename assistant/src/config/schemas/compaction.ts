import { z } from "zod";

const IdleCompactionConfigSchema = z
  .object({
    enabled: z
      .boolean({ error: "compaction.idle.enabled must be a boolean" })
      .default(true)
      .describe(
        "Whether long-lived conversations are compacted while they are quiet, so the next message doesn't wait for it",
      ),
    threshold: z
      .number({ error: "compaction.idle.threshold must be a number" })
      .min(0.3, "compaction.idle.threshold must be at least 0.3")
      .max(0.9, "compaction.idle.threshold must be at most 0.9")
      .default(0.65)
      .describe(
        "Fraction of the context window a quiet conversation has to fill before it is compacted. Near the top of the range, a conversation usually compacts by itself first.",
      ),
  })
  .describe("Compaction of long-lived conversations during quiet stretches");

export const CompactionConfigSchema = z
  .object({
    enabled: z
      .boolean({ error: "compaction.enabled must be a boolean" })
      .default(true)
      .describe("Whether assistant-driven context compaction is enabled"),
    autoThreshold: z
      .number({ error: "compaction.autoThreshold must be a number" })
      .finite("compaction.autoThreshold must be finite")
      .gt(0, "compaction.autoThreshold must be greater than 0")
      .lte(1, "compaction.autoThreshold must be less than or equal to 1")
      .default(0.7)
      .describe(
        "Fraction of the context window at which automatic compaction fires",
      ),
    prompt: z
      .string({ error: "compaction.prompt must be a string" })
      .nullable()
      .optional()
      .describe(
        "Custom compaction instruction. When set, replaces the generic default verbatim. The `{image_manifest}` placeholder is still interpolated.",
      ),
    quotedMessages: z
      .number({ error: "compaction.quotedMessages must be a number" })
      .int("compaction.quotedMessages must be a whole number")
      .min(1, "compaction.quotedMessages must be at least 1")
      .max(100, "compaction.quotedMessages must be at most 100")
      .default(30)
      .describe(
        "How many of the user's newest messages a summary quotes word for word. Only applies to conversations on a Claude subscription.",
      ),
    idle: IdleCompactionConfigSchema.default(
      IdleCompactionConfigSchema.parse({}),
    ),
  })
  .describe("Assistant-driven context compaction");

export type CompactionConfig = z.infer<typeof CompactionConfigSchema>;
