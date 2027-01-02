/**
 * Shared predicates over the raw model-loop {@link ContentBlock} union.
 *
 * The agent loop and the receive-side credential guard judge "did this turn
 * produce anything" the same way, so the predicates live here rather than in
 * each consumer. Plugins keep their own copies: a plugin may not import from
 * outside its own directory.
 */

import type Anthropic from "@anthropic-ai/sdk";

import type { ContentBlock } from "./types.js";

/** Whether `content` carries at least one non-empty `text` block. */
export function hasVisibleText(content: ReadonlyArray<ContentBlock>): boolean {
  return content.some(
    (block) => block.type === "text" && block.text.trim().length > 0,
  );
}

/** Whether `content` carries nothing a provider can serialize: no blocks, or only blank text. */
export function isEffectivelyEmptyContent(
  content: ReadonlyArray<ContentBlock>,
): boolean {
  return content.every(
    (block) => block.type === "text" && block.text.trim().length === 0,
  );
}

/** Whether `content` carries at least one tool call. */
export function hasToolUse(content: ReadonlyArray<ContentBlock>): boolean {
  return content.some((block) => block.type === "tool_use");
}

/**
 * The cache breakpoint a caller stamped on `block` to mark the end of a stable
 * prefix. The provider-agnostic block types omit the field, hence the cast.
 */
export function callerCacheControl(
  block: ContentBlock,
): Anthropic.CacheControlEphemeral | undefined {
  return block.type === "text"
    ? (block as { cache_control?: Anthropic.CacheControlEphemeral })
        .cache_control
    : undefined;
}
