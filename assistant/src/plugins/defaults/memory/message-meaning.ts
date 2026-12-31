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

import type { AssistantConfig } from "../../../config/types.js";
import {
  readMessageCursorCheckpoint,
  writeMessageCursorCheckpoint,
} from "../../../persistence/checkpoints.js";
import { parseMessageMetadata } from "../../../persistence/conversation-crud.js";
import {
  isEchoSuppressedUserMessage,
  isNoResponseMetadata,
  isReactionMessageMetadata,
  isSystemCardMetadata,
} from "../../../persistence/conversation-types.js";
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
import {
  userConversationMessage,
  userConversationMessagesAfter,
} from "../../../persistence/message-reads.js";
import { userFacingBlocksOfRow } from "../../../persistence/user-facing-content.js";
import {
  parseExternalContentEnvelope,
  type WrapOptions,
} from "../../../security/untrusted-content.js";
import { embedWithBackend } from "./embeddings.js";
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

export interface MeaningPiece {
  text: string;
  /** Where the text came from, when someone outside wrote it. */
  external?: WrapOptions;
}

/**
 * What the message says to the other person, one entry per text block. Empty
 * when it is not something either side wrote. Text ahead of the last tool call
 * is working notes.
 */
function spokenTexts(message: MessageText): string[] {
  const metadata = parseMessageMetadata(message.metadata);
  const isScaffolding =
    message.role === "user"
      ? metadata?.automated === true || isEchoSuppressedUserMessage(metadata)
      : isSystemCardMetadata(metadata) || isNoResponseMetadata(metadata);
  if (isScaffolding || isReactionMessageMetadata(metadata)) {
    return [];
  }
  const blocks = userFacingBlocksOfRow(
    resolveMessageContentBlocks(message.content),
    message.metadata,
  );
  const lastTool = blocks
    .map((block) => TOOL_BLOCK_TYPES.has(block.type))
    .lastIndexOf(true);
  return blocks
    .slice(lastTool + 1)
    .flatMap((block) => (block.type === "text" ? [block.text] : []));
}

/**
 * The pieces of a message that are embedded, in order. Outside content is cut
 * up apart from the rest, so every piece of it still says where it came from.
 */
export function meaningPieces(message: MessageText): MeaningPiece[] {
  const texts = spokenTexts(message);
  const hasExternal = texts.some((text) => parseExternalContentEnvelope(text));
  return (hasExternal ? texts : [texts.join("\n")]).flatMap((text) => {
    const envelope = parseExternalContentEnvelope(text);
    return segmentText(
      envelope?.content ?? text,
      PIECE_TOKENS,
      PIECE_OVERLAP_TOKENS,
    )
      .filter((segment) => segment.text.length >= MIN_PIECE_CHARS)
      .map((segment) => ({
        text: segment.text,
        ...(envelope && {
          external: { source: envelope.source, sourceDetail: envelope.origin },
        }),
      }));
  });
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

/**
 * Embed on this machine only, at this index's own vector size. The configured
 * provider can be `auto`, which sends the text to a cloud model when the local
 * one fails, and the configured size belongs to the memory collections, which
 * can still hold another model's vectors.
 */
async function embedTexts(
  config: AssistantConfig,
  texts: string[],
): Promise<number[][]> {
  const { vectors } = await embedWithBackend(
    {
      ...config,
      memory: {
        ...config.memory,
        embeddings: {
          ...config.memory.embeddings,
          provider: MESSAGES_DENSE_MODEL.provider,
          localModel: MESSAGES_DENSE_MODEL.model,
        },
        qdrant: {
          ...config.memory.qdrant,
          vectorSize: MESSAGES_DENSE_MODEL.dimensions,
        },
      },
    },
    texts,
  );
  return vectors;
}

/**
 * Bring one message's vectors in line with its row. Embedding takes long
 * enough for the message to be edited or deleted meanwhile, and that change's
 * own job may already have run, so the row is read again after the write until
 * the two agree. Returns false when there is no collection to write to.
 */
async function syncMessage(
  messageId: string,
  config: AssistantConfig,
): Promise<boolean> {
  const index = getMessagesDenseIndex(config);
  let row = userConversationMessage(messageId);
  for (;;) {
    const written = row;
    const texts = written ? meaningPieces(written).map((p) => p.text) : [];
    const vectors = texts.length > 0 ? await embedTexts(config, texts) : [];
    if (written) {
      const stored = await withQdrantBreaker(() =>
        index.replaceMessage(messageId, written.conversationId, vectors),
      );
      if (!stored) {
        return false;
      }
    } else {
      await withQdrantBreaker(() => index.deleteByMessageId(messageId));
    }
    row = userConversationMessage(messageId);
    if (
      row?.content === written?.content &&
      row?.metadata === written?.metadata
    ) {
      return true;
    }
  }
}

/**
 * The `embed_message` job: runs for each message saved or changed. While
 * another model is selected, the message leaves the index instead.
 */
export async function embedMessageJob(
  job: MemoryJob,
  config: AssistantConfig,
): Promise<void> {
  const messageId = asString(job.payload.messageId);
  if (!messageId) {
    return;
  }
  if (!(await isSupportedModelSelected(config))) {
    const row = userConversationMessage(messageId);
    if (row) {
      await withQdrantBreaker(() =>
        getMessagesDenseIndex(config).dropUntilCatchUp(row),
      );
    }
    return;
  }
  if (!(await syncMessage(messageId, config))) {
    enqueueMessageCatchUp();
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
  const batch = userConversationMessagesAfter(cursor, CATCH_UP_BATCH);
  const last = batch.at(-1);
  if (!last) {
    return;
  }

  const wanted = batch.filter((row) => meaningPieces(row).length > 0);
  const stored = await withQdrantBreaker(() =>
    index.storedMessageIds(wanted.map((row) => row.id)),
  );
  for (const row of wanted) {
    if (!stored.has(row.id) && !(await syncMessage(row.id, config))) {
      // The collection went away mid-walk. The next job creates it again and
      // starts over, so this position must not be saved.
      enqueueMemoryJob("embed_message_catch_up", {});
      return;
    }
  }
  if (!isMemoryEnabled()) {
    // Messages dropped since memory went off can be in this batch, and saving
    // the position would skip them.
    return;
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
    if (!isMemoryEnabled() || !(await isSupportedModelSelected(config))) {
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
