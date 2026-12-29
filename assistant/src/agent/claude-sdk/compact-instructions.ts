import { getConfig } from "../../config/loader.js";

/**
 * How Claude should summarize its session. Claude Code follows a system prompt
 * section with this heading for every compaction, including the ones it starts
 * itself. Without it, each summary quotes every user message so far.
 */
export function compactInstructions(): string {
  const { quotedMessages } = getConfig().compaction;
  return `## Compact Instructions
When you summarize this conversation:
- Update the previous summary. Don't add a new layer on top of it.
- Under "All user messages", quote only the ${quotedMessages} newest word for word. This replaces the instruction to list all of them. Quotes already in the previous summary count toward the ${quotedMessages}. Drop the older ones.
- Quote an older message only if its exact words still matter, such as an unanswered request.
- Keep what is still true or open: promises, pending work, decisions, constraints, and exact names, numbers, links and file paths.
- Remove finished work, cancelled requests, answered questions and facts that have since changed.
- Older messages stay saved and searchable. Leave them out, and look up a missing detail instead of guessing.`;
}
