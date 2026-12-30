import { getConfig } from "../../config/loader.js";

/** Enough of the assistant's side for the user's newest messages to make sense. */
const QUOTED_REPLIES = 5;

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
- Under "All user messages", quote only the ${quotedMessages} newest user messages and your own ${QUOTED_REPLIES} newest replies, word for word, as one conversation in the order it happened. Start each quote with "User:" or "You:". This replaces the instruction to list all user messages. Quotes already in the previous summary count toward the ${quotedMessages} and the ${QUOTED_REPLIES}. Drop the older ones.
- A reply is the last thing you wrote before the user's next message. Leave out notes between tool calls and tool output.
- If you don't see a reply to the newest user message, it may be kept right after the summary. Don't say that message is unanswered.
- Quote an older user message only if its exact words still matter, such as an unanswered request.
- Keep what is still true or open: promises, pending work, decisions, constraints, and exact names, numbers, links and file paths.
- Remove finished work, cancelled requests, answered questions and facts that have since changed.
- Older messages stay saved and searchable. Leave them out, and look up a missing detail instead of guessing.`;
}
