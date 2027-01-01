/**
 * Message search by meaning: what gets embedded from each message, the jobs
 * that keep the vectors current, and the lookup recall runs beside its word
 * search.
 *
 * Each vector's id is made from the text behind it, so whether a message is up
 * to date is read off the index itself. `embed_message` brings one message in
 * line right after it changes. `reconcile_message_embeddings` compares every
 * message with the index and queues the ones that differ, whatever the reason.
 * Search ignores vectors whose text the message no longer has.
 *
 * Only what the user said and what the assistant finally answered is embedded.
 * Tool calls and results, notes written between them, background
 * conversations and automated prompts stay out, because they outnumber real
 * messages and crowd them out of the results.
 */

import type { AssistantConfig } from "../../../config/types.js";
import { parseMessageMetadata } from "../../../persistence/conversation-crud.js";
import {
  isEchoSuppressedUserMessage,
  isNoResponseMetadata,
  isReactionMessageMetadata,
  isSystemCardMetadata,
} from "../../../persistence/conversation-types.js";
import { selectEmbeddingBackend } from "../../../persistence/embeddings/embedding-backend.js";
import type { EmbeddingBackend } from "../../../persistence/embeddings/embedding-types.js";
import {
  getMessagesDenseIndex,
  messagePiecePointId,
  MESSAGES_DENSE_MODEL,
} from "../../../persistence/embeddings/messages-dense-index.js";
import { withQdrantBreaker } from "../../../persistence/embeddings/qdrant-circuit-breaker.js";
import { asString } from "../../../persistence/job-utils.js";
import {
  enqueueMemoryJob,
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
import { getLogger } from "./logging.js";
import { segmentText } from "./segmenter.js";

const log = getLogger("message-meaning");

/** The model reads about 512 tokens at a time and ignores the rest. */
const PIECE_TOKENS = 450;
const PIECE_OVERLAP_TOKENS = 60;

/** Shorter pieces ("ok do it") match almost any question. */
const MIN_PIECE_CHARS = 50;

/** Messages read at a time while comparing them with the index. */
const RECONCILE_BATCH = 500;

/**
 * Time between the messages a comparison queues. The first one queues every
 * message there is, and spacing them out lets other jobs run in between.
 */
const RECONCILE_SPACING_MS = 250;

const TOOL_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "tool_use",
  "tool_result",
  "server_tool_use",
  "web_search_tool_result",
]);

export interface MessageText {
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
export function spokenTexts(message: MessageText): string[] {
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

/** The pieces the index should hold for a message, by point id. */
function piecesByPointId(
  messageId: string,
  message: MessageText | null,
): Map<string, MeaningPiece> {
  return new Map(
    (message ? meaningPieces(message) : []).map((piece) => [
      messagePiecePointId(messageId, piece.text),
      piece,
    ]),
  );
}

/**
 * The model on this machine, or null while another one is selected. It is
 * called directly because the shared embedding path can send text to a cloud
 * model when this one fails.
 */
async function localModel(
  config: AssistantConfig,
): Promise<EmbeddingBackend | null> {
  const { backend } = await selectEmbeddingBackend(config);
  return backend?.provider === MESSAGES_DENSE_MODEL.provider &&
    backend.model === MESSAGES_DENSE_MODEL.model
    ? backend
    : null;
}

/** The `embed_message` job: bring one message's vectors in line with its row. */
export async function embedMessageJob(
  job: MemoryJob,
  config: AssistantConfig,
): Promise<void> {
  const messageId = asString(job.payload.messageId);
  const model = await localModel(config);
  if (!messageId || !model) {
    return;
  }
  const index = getMessagesDenseIndex(config);
  const stored =
    (await withQdrantBreaker(() => index.storedPointIds(messageId))).get(
      messageId,
    ) ?? new Set<string>();
  const row = userConversationMessage(messageId);
  const wanted = piecesByPointId(messageId, row);

  const missing = [...wanted].filter(([id]) => !stored.has(id));
  if (row && missing.length > 0) {
    const vectors = await model.embed(missing.map(([, piece]) => piece.text));
    await withQdrantBreaker(() =>
      index.upsertPoints(
        row,
        missing.map(([id], i) => ({ id, vector: vectors[i] })),
      ),
    );
  }
  const outdated = [...stored].filter((id) => !wanted.has(id));
  if (outdated.length > 0) {
    await withQdrantBreaker(() => index.deletePoints(outdated));
  }
}

/**
 * The `reconcile_message_embeddings` job: queue `embed_message` for every
 * message whose stored vectors are not the ones it should have.
 */
export async function reconcileMessageEmbeddingsJob(
  config: AssistantConfig,
): Promise<void> {
  const model = await localModel(config);
  if (!model) {
    return;
  }
  // A model that cannot run would fail every job queued below.
  await model.embed(["ready"]);

  const stored = await withQdrantBreaker(() =>
    getMessagesDenseIndex(config).storedPointIds(),
  );
  const differing: string[] = [];
  let after = { createdAt: 0, messageId: "" };
  for (;;) {
    const batch = userConversationMessagesAfter(after, RECONCILE_BATCH);
    for (const row of batch) {
      const wanted = piecesByPointId(row.id, row);
      const ids = stored.get(row.id) ?? new Set<string>();
      stored.delete(row.id);
      if (ids.size !== wanted.size || [...ids].some((id) => !wanted.has(id))) {
        differing.push(row.id);
      }
    }
    const last = batch.at(-1);
    if (!last || batch.length < RECONCILE_BATCH) {
      break;
    }
    after = { createdAt: last.createdAt, messageId: last.id };
    // Let the worker's other jobs run between batches.
    await Bun.sleep(0);
  }
  // What is left belongs to messages that are gone or no longer searchable.
  differing.push(...stored.keys());

  const now = Date.now();
  differing.forEach((messageId, i) => {
    enqueueMemoryJob(
      "embed_message",
      { messageId },
      now + i * RECONCILE_SPACING_MS,
    );
  });
  if (differing.length > 0) {
    log.info({ messages: differing.length }, "Queued messages to embed");
  }
}

export interface MeaningMatch {
  messageId: string;
  score: number;
  /** The part of the message that matched. */
  piece: MeaningPiece;
}

/**
 * Messages that mean something close to `query`, best first. A failure only
 * costs these results, since recall has its word search as well.
 */
export async function searchMessagesByMeaning(
  config: AssistantConfig,
  query: string,
  excludedMessageIds: string[],
): Promise<MeaningMatch[]> {
  try {
    const model = isMemoryEnabled() ? await localModel(config) : null;
    if (!model) {
      return [];
    }
    const [vector] = await model.embed([query]);
    const hits = await getMessagesDenseIndex(config).search(
      vector,
      excludedMessageIds,
    );
    const matches = new Map<string, MeaningMatch>();
    for (const { messageId, pointId, score } of hits) {
      if (matches.has(messageId)) {
        continue;
      }
      const row = userConversationMessage(messageId);
      const piece = piecesByPointId(messageId, row).get(pointId);
      if (piece) {
        matches.set(messageId, { messageId, score, piece });
      }
    }
    return [...matches.values()];
  } catch (err) {
    log.warn({ err }, "Message search by meaning failed");
    return [];
  }
}
