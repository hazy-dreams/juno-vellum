import { QdrantClient as QdrantRestClient } from "@qdrant/js-client-rest";
import { v5 as uuidv5 } from "uuid";

import type { AssistantConfig } from "../../config/types.js";
import { getLogger } from "../../util/logger.js";
import { resetMessageCursorCheckpoint } from "../checkpoints.js";
import { resolveQdrantUrl } from "./qdrant-client.js";
import { isCollectionMissing } from "./qdrant-errors.js";

const log = getLogger("messages-dense-index");

/**
 * The embedding model message search by meaning runs on, and what counts as a
 * match for it. A short question about something never discussed stays under
 * `minScore`. A long query full of names and dates is fairly close to
 * everything, so a match must also beat the `backgroundRank`th closest piece by
 * `minLead`. These numbers hold for this model only, so search by meaning stays
 * off while another one is configured. The collection is named for the model
 * because vectors from two models cannot share one.
 */
export const MESSAGES_DENSE_MODEL = {
  provider: "local",
  model: "Xenova/bge-small-en-v1.5",
  dimensions: 384,
  minScore: 0.69,
  minLead: 0.07,
  backgroundRank: 100,
  collection: "messages_dense_bge_small_en_v1_5",
} as const;

/** Checkpoint keys of the catch-up job's position in the `messages` table. */
export const MESSAGES_DENSE_CURSOR_KEYS = [
  "dense:messages:last_created_at",
  "dense:messages:last_id",
] as const;

const PIECE_POINT_NAMESPACE = "5c0f8f0e-6a55-4a53-9a3e-2f6f0c1b7d94";

export interface MessageDenseHit {
  messageId: string;
  /** Which piece of the message matched, counting from 0. */
  piece: number;
  score: number;
}

function piecePointId(messageId: string, piece: number): string {
  return uuidv5(`${messageId}:${piece}`, PIECE_POINT_NAMESPACE);
}

/**
 * Qdrant collection holding dense vectors for message text, one point per
 * piece of a message. Points carry ids only, never the text. A missing
 * collection reads as empty, and only a write creates it.
 */
export class MessagesDenseIndex {
  private readonly client: QdrantRestClient;
  private readonly collection = MESSAGES_DENSE_MODEL.collection;

  constructor(
    url: string,
    private readonly onDisk: boolean,
  ) {
    this.client = new QdrantRestClient({ url, checkCompatibility: false });
  }

  /**
   * The catch-up position is cleared before the collection is created, so an
   * interruption between the two repeats the walk rather than leaving earlier
   * messages out of the new collection.
   */
  async ensureCollection(): Promise<void> {
    const { exists } = await this.client.collectionExists(this.collection);
    if (!exists) {
      resetMessageCursorCheckpoint(...MESSAGES_DENSE_CURSOR_KEYS);
      log.info({ collection: this.collection }, "Creating Qdrant collection");
      try {
        await this.client.createCollection(this.collection, {
          vectors: {
            size: MESSAGES_DENSE_MODEL.dimensions,
            distance: "Cosine",
            on_disk: this.onDisk,
          },
          // Left unset, Qdrant makes one segment per CPU core, each with a
          // fixed storage cost.
          optimizers_config: { default_segment_number: 2 },
          on_disk_payload: this.onDisk,
        });
      } catch (err) {
        // Another writer may have created it first.
        if (!(await this.client.collectionExists(this.collection)).exists) {
          throw err;
        }
      }
    }
    await Promise.all(
      ["message_id", "conversation_id"].map((field_name) =>
        this.client.createPayloadIndex(this.collection, {
          field_name,
          field_schema: "keyword",
        }),
      ),
    );
  }

  /** Make `vectors` the message's only points, one per piece. */
  async replaceMessage(
    messageId: string,
    conversationId: string,
    vectors: number[][],
  ): Promise<void> {
    if (vectors.length > 0) {
      const upsert = () =>
        this.client.upsert(this.collection, {
          wait: true,
          points: vectors.map((vector, piece) => ({
            id: piecePointId(messageId, piece),
            vector,
            payload: {
              message_id: messageId,
              conversation_id: conversationId,
              piece,
            },
          })),
        });
      try {
        await upsert();
      } catch (err) {
        if (!isCollectionMissing(err)) {
          throw err;
        }
        await this.ensureCollection();
        await upsert();
      }
    }
    await this.deleteWhere([
      { key: "message_id", match: { value: messageId } },
      { key: "piece", range: { gte: vectors.length } },
    ]);
  }

  /** Which of these messages have vectors stored. */
  async storedMessageIds(messageIds: string[]): Promise<Set<string>> {
    const points = await this.emptyIfMissing(() =>
      this.client.retrieve(this.collection, {
        ids: messageIds.map((id) => piecePointId(id, 0)),
        with_payload: ["message_id"],
        with_vector: false,
      }),
    );
    return new Set(points.map((point) => String(point.payload?.message_id)));
  }

  /** Messages close enough to count as matches, best first. */
  async search(
    vector: number[],
    excludedConversationId: string,
  ): Promise<MessageDenseHit[]> {
    const { backgroundRank, minScore, minLead } = MESSAGES_DENSE_MODEL;
    const points = await this.emptyIfMissing(async () => {
      const result = await this.client.query(this.collection, {
        query: vector,
        limit: backgroundRank,
        filter: {
          must_not: [
            {
              key: "conversation_id",
              match: { value: excludedConversationId },
            },
          ],
        },
        with_payload: ["message_id", "piece"],
      });
      return result.points;
    });
    const background = points[backgroundRank - 1]?.score ?? 0;
    const cutoff = Math.max(minScore, background + minLead);

    const hits = new Map<string, MessageDenseHit>();
    for (const { score, payload } of points) {
      const messageId = String(payload?.message_id);
      if (score >= cutoff && !hits.has(messageId)) {
        hits.set(messageId, {
          messageId,
          piece: Number(payload?.piece),
          score,
        });
      }
    }
    return [...hits.values()];
  }

  async deleteByMessageId(messageId: string): Promise<void> {
    await this.deleteWhere([
      { key: "message_id", match: { value: messageId } },
    ]);
  }

  async deleteByConversation(conversationId: string): Promise<void> {
    await this.deleteWhere([
      { key: "conversation_id", match: { value: conversationId } },
    ]);
  }

  async clear(): Promise<void> {
    await this.client.deleteCollection(this.collection);
  }

  private async deleteWhere(
    must: Array<
      | { key: string; match: { value: string } }
      | { key: string; range: { gte: number } }
    >,
  ): Promise<void> {
    await this.emptyIfMissing(async () => {
      await this.client.delete(this.collection, {
        wait: true,
        filter: { must },
      });
      return [];
    });
  }

  private async emptyIfMissing<T>(read: () => Promise<T[]>): Promise<T[]> {
    try {
      return await read();
    } catch (err) {
      if (isCollectionMissing(err)) {
        return [];
      }
      throw err;
    }
  }
}

let instance: { url: string; index: MessagesDenseIndex } | null = null;

export function getMessagesDenseIndex(
  config: AssistantConfig,
): MessagesDenseIndex {
  const url = resolveQdrantUrl(config);
  if (instance?.url !== url) {
    instance = {
      url,
      index: new MessagesDenseIndex(url, config.memory.qdrant.onDisk),
    };
  }
  return instance.index;
}
