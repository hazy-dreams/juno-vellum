import { estimateTextTokens } from "../../../context/token-estimator.js";
import { safeStringSlice } from "../../../util/unicode.js";
import type { ResponsesInputItem } from "../responses-provider.js";

/**
 * How a session gets smaller, the way OpenAI's Codex does it: the model writes
 * an encrypted recap, and only the newest user messages stay beside it.
 */

/** Share of the context window a session may fill before it is compacted. */
const COMPACT_AT = 0.9;

/** Tokens of user messages kept word for word beside the recap. */
const KEPT_MESSAGE_TOKENS = 64_000;

const IMAGE_TOKENS = 1_844;
const CHARS_PER_TOKEN = 4;
const SHORTENED_OUTPUT =
  "Output exceeded the available model context and was truncated";

type ContentPart = NonNullable<ResponsesInputItem["content"]>[number];

export function needsCompaction(
  contextTokens: number,
  maxInputTokens: number,
): boolean {
  return contextTokens >= Math.floor(maxInputTokens * COMPACT_AT);
}

/** What to send for a recap of `items`, shortened when they can't all fit. */
export function compactionRequest(
  items: readonly ResponsesInputItem[],
  contextTokens: number,
  maxInputTokens: number,
): ResponsesInputItem[] {
  const request = [...items];
  let tokens = contextTokens;
  for (let index = request.length - 1; tokens > maxInputTokens; index--) {
    const item = request[index];
    if (item?.type !== "function_call_output") {
      break;
    }
    request[index] = { ...item, output: SHORTENED_OUTPUT };
    tokens -=
      estimateTextTokens(item.output) - estimateTextTokens(SHORTENED_OUTPUT);
  }
  return [...request, { type: "compaction_trigger" }];
}

/** The user messages that stay in the session beside the recap of `items`. */
export function keptMessages(items: readonly ResponsesInputItem[]): {
  messages: ResponsesInputItem[];
  tokens: number;
} {
  const messages: ResponsesInputItem[] = [];
  let remaining = KEPT_MESSAGE_TOKENS;
  for (const item of [...items].reverse()) {
    if (item.type !== "message" || item.role !== "user" || !item.content) {
      continue;
    }
    const tokens = item.content.reduce(
      (total, part) => total + partTokens(part),
      0,
    );
    if (tokens > remaining) {
      const content = lastParts(item.content, remaining);
      if (content.length > 0) {
        messages.push({ ...item, content });
      }
      remaining = 0;
      break;
    }
    messages.push(item);
    remaining -= tokens;
  }
  return {
    messages: messages.reverse(),
    tokens: KEPT_MESSAGE_TOKENS - remaining,
  };
}

function partTokens(part: ContentPart): number {
  return typeof part.text === "string"
    ? estimateTextTokens(part.text)
    : IMAGE_TOKENS;
}

/** The newest of `parts` that fit, with the middle cut out of the last text. */
function lastParts(parts: ContentPart[], maxTokens: number): ContentPart[] {
  const kept: ContentPart[] = [];
  let remaining = maxTokens;
  for (const part of [...parts].reverse()) {
    if (remaining === 0) {
      break;
    }
    const tokens = partTokens(part);
    if (tokens <= remaining) {
      kept.push(part);
      remaining -= tokens;
      continue;
    }
    if (typeof part.text === "string") {
      kept.push({ ...part, text: cutMiddle(part.text, remaining) });
    }
    remaining = 0;
  }
  return kept.reverse();
}

function cutMiddle(text: string, maxTokens: number): string {
  const side = (maxTokens * CHARS_PER_TOKEN) / 2;
  const cut = estimateTextTokens(text) - maxTokens;
  return `${safeStringSlice(text, 0, side)}…${cut} tokens truncated…${safeStringSlice(text, text.length - side)}`;
}
