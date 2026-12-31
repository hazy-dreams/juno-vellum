/**
 * Message search by meaning: what gets embedded from each message, the jobs
 * that keep the vectors current, and the lookup recall runs beside its word
 * search.
 *
 * Only what the user said and what the assistant finally answered is embedded.
 * Tool calls and results, notes written between them, background
 * conversations and automated prompts stay out, because they outnumber real
 * messages and crowd them out of the results.
 */

import { and, asc, eq, gt, like, or } from "drizzle-orm";

import type { AssistantConfig } from "../../../config/types.js";
import {
  readMessageCursorCheckpoint,
  writeMessageCursorCheckpoint,
} from "../../../persistence/checkpoints.js";
import {
  isEchoSuppressedUserMessage,
  isNoResponseMetadata,
  isReactionMessageMetadata,
  isSystemCardMetadata,
} from "../../../persistence/conversation-types.js";
import { getDb } from "../../../persistence/db-connection.js";
import { selectEmbeddingBackend } from "../../../persistence/embeddings/embedding-backend.js";
import {
  getMessagesDenseIndex,
  type MessageDenseHit,
  MESSAGES_DENSE_CURSOR_KEYS,
  MESSAGES_DENSE_MODEL,
} from "../../../persistence/embeddings/messages-dense-index.js";
import { withQdrantBreaker } from "../../../persistence/embeddings/qdrant-circuit-breaker.js";
import { asString } from "../../../persistence/job-utils.js";
import {
  enqueueMemoryJob,
  hasActiveJobOfType,
  isMemoryEnabled,
  type MemoryJob,
} from "../../../persistence/jobs-store.js";
import { resolveMessageContentBlocks } from "../../../persistence/message-content-file.js";
import { conversations, messages } from "../../../persistence/schema/index.js";
import { userFacingBlocksOfRow } from "../../../persistence/user-facing-content.js";
import { embedWithBackend } from "./embeddings.js";
import { BackendUnavailableError } from "./host-utils.js";
import { getLogger } from "./logging.js";
import { segmentText } from "./segmenter.js";

const log = getLogger("message-meaning");

/** The model reads about 512 tokens at a time and ignores the rest. */
const PIECE_TOKENS = 450;
const PIECE_OVERLAP_TOKENS = 60;

/** Shorter pieces ("ok do it") match almost any question. */
const MIN_PIECE_CHARS = 50;

/** Messages the catch-up job reads before it hands over to a new job. */
const CATCH_UP_BATCH = 100;

const TOOL_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "tool_use",
  "tool_result",
  "server_tool_use",
  "web_search_tool_result",
]);

interface MessageText {
  role: string;
  content: string;
  metadata: string | null;
}

interface MessageRow extends MessageText {
  id: string;
  conversationId: string;
  createdAt: number;
}

const MESSAGE_COLUMNS = {
  id: messages.id,
  conversationId: messages.conversationId,
  role: messages.role,
  content: messages.content,
  metadata: messages.metadata,
  createdAt: messages.createdAt,
};

/** Finished messages in conversations a person takes part in. */
const IN_REAL_CONVERSATION = and(
  eq(messages.finalized, 1),
  eq(conversations.conversationType, "standard"),
  or(eq(conversations.source, "user"), like(conversations.source, "import:%")),
);

function parseMetadata(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * What the message says to the other person, or "" when it is not something
 * either side wrote. Text ahead of the last tool call is working notes.
 */
export function spokenText(message: MessageText): string {
  const metadata = parseMetadata(message.metadata);
  const isScaffolding =
    message.role === "user"
      ? metadata.automated === true || isEchoSuppressedUserMessage(metadata)
      : isSystemCardMetadata(metadata) || isNoResponseMetadata(metadata);
  if (isScaffolding || isReactionMessageMetadata(metadata)) {
    return "";
  }
  const blocks = userFacingBlocksOfRow(
    resolveMessageContentBlocks(message.content),
    metadata,
  );
  const lastTool = blocks
    .map((block) => TOOL_BLOCK_TYPES.has(block.type))
    .lastIndexOf(true);
  return blocks
    .slice(lastTool + 1)
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

/** The pieces of a message that are embedded, in order. */
export function meaningPieces(message: MessageText): string[] {
  return segmentText(spokenText(message), PIECE_TOKENS, PIECE_OVERLAP_TOKENS)
    .map((segment) => segment.text)
    .filter((text) => text.length >= MIN_PIECE_CHARS);
}

async function isSupportedModelSelected(
  config: AssistantConfig,
): Promise<boolean> {
  const { backend } = await selectEmbeddingBackend(config);
  return (
    backend?.provider === MESSAGES_DENSE_MODEL.provider &&
    backend.model === MESSAGES_DENSE_MODEL.model
  );
}

/** Embed with the supported model, never with a fallback `auto` picked. */
async function embedTexts(
  config: AssistantConfig,
  texts: string[],
): Promise<number[][]> {
  const { provider, model, vectors } = await embedWithBackend(config, texts);
  if (
    provider !== MESSAGES_DENSE_MODEL.provider ||
    model !== MESSAGES_DENSE_MODEL.model
  ) {
    throw new BackendUnavailableError(
      `Message search needs ${MESSAGES_DENSE_MODEL.model}, got ${provider}:${model}`,
    );
  }
  return vectors;
}

function loadMessage(messageId: string): MessageRow | undefined {
  return getDb()
    .select(MESSAGE_COLUMNS)
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.id, messageId), IN_REAL_CONVERSATION))
    .get();
}

/**
 * Bring one message's vectors in line with its row. Embedding takes long
 * enough for the message to be edited or deleted meanwhile, and that change's
 * own job may already have run, so the row is read again after the write until
 * the two agree.
 */
async function syncMessage(
  messageId: string,
  config: AssistantConfig,
): Promise<void> {
  const index = getMessagesDenseIndex(config);
  let row = loadMessage(messageId);
  for (;;) {
    const written = row;
    const pieces = written ? meaningPieces(written) : [];
    const vectors = pieces.length > 0 ? await embedTexts(config, pieces) : [];
    await withQdrantBreaker(() =>
      written
        ? index.replaceMessage(messageId, written.conversationId, vectors)
        : index.deleteByMessageId(messageId),
    );
    row = loadMessage(messageId);
    if (
      row?.content === written?.content &&
      row?.metadata === written?.metadata
    ) {
      return;
    }
  }
}

/** The `embed_message` job: runs for each message saved or changed. */
export async function embedMessageJob(
  job: MemoryJob,
  config: AssistantConfig,
): Promise<void> {
  const messageId = asString(job.payload.messageId);
  if (messageId && (await isSupportedModelSelected(config))) {
    await syncMessage(messageId, config);
  }
}

/**
 * The `embed_message_catch_up` job: walks `messages` from where the last walk
 * stopped and embeds what has no vectors yet. That covers messages from before
 * this index existed or was recreated, and any whose own job never finished.
 */
export async function embedMessageCatchUpJob(
  config: AssistantConfig,
): Promise<void> {
  if (!(await isSupportedModelSelected(config))) {
    return;
  }
  const index = getMessagesDenseIndex(config);
  await withQdrantBreaker(() => index.ensureCollection());

  const cursor = readMessageCursorCheckpoint(...MESSAGES_DENSE_CURSOR_KEYS);
  const batch = getDb()
    .select(MESSAGE_COLUMNS)
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        IN_REAL_CONVERSATION,
        or(
          gt(messages.createdAt, cursor.createdAt),
          and(
            eq(messages.createdAt, cursor.createdAt),
            gt(messages.id, cursor.messageId),
          ),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(CATCH_UP_BATCH)
    .all();
  const last = batch.at(-1);
  if (!last) {
    return;
  }

  const wanted = batch.filter((row) => meaningPieces(row).length > 0);
  const stored = await withQdrantBreaker(() =>
    index.storedMessageIds(wanted.map((row) => row.id)),
  );
  for (const row of wanted) {
    if (!stored.has(row.id)) {
      await syncMessage(row.id, config);
    }
  }
  writeMessageCursorCheckpoint(...MESSAGES_DENSE_CURSOR_KEYS, {
    createdAt: last.createdAt,
    messageId: last.id,
  });
  if (batch.length === CATCH_UP_BATCH) {
    enqueueMemoryJob("embed_message_catch_up", {});
  }
}

export function enqueueMessageCatchUp(): void {
  if (isMemoryEnabled() && !hasActiveJobOfType("embed_message_catch_up")) {
    enqueueMemoryJob("embed_message_catch_up", {});
  }
}

/**
 * Messages that mean something close to `query`, best first. A failure only
 * costs these results, since recall has its word search as well.
 */
export async function searchMessagesByMeaning(
  config: AssistantConfig,
  query: string,
  excludedConversationId: string,
): Promise<MessageDenseHit[]> {
  try {
    if (!(await isSupportedModelSelected(config))) {
      return [];
    }
    const [vector] = await embedTexts(config, [query]);
    return await getMessagesDenseIndex(config).search(
      vector,
      excludedConversationId,
    );
  } catch (err) {
    log.warn({ err }, "Message search by meaning failed");
    return [];
  }
}
