import { QdrantClient as QdrantRestClient } from "@qdrant/js-client-rest";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";

import type { AssistantConfig } from "../../config/types.js";
import { getLogger } from "../../util/logger.js";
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

const PIECE_POINT_NAMESPACE = "5c0f8f0e-6a55-4a53-9a3e-2f6f0c1b7d94";

const PointPayloadSchema = z.object({ message_id: z.string() });

const SCROLL_PAGE = 1000;

export interface MessageDenseHit {
  messageId: string;
  pointId: string;
  score: number;
}

/**
 * The id of the point for one piece of a message. It is made from the text, so
 * a stored id that matches means the vector is up to date.
 */
export function messagePiecePointId(messageId: string, text: string): string {
  return uuidv5(`${messageId}:${text}`, PIECE_POINT_NAMESPACE);
}

/**
 * Qdrant collection holding dense vectors for message text, one point per
 * piece of a message. Points carry ids only, never the text. A missing
 * collection reads as empty, and the first write creates it.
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

  /** Ids of the stored points by message, for one message or for all of them. */
  async storedPointIds(messageId?: string): Promise<Map<string, Set<string>>> {
    const stored = new Map<string, Set<string>>();
    let offset: string | number | undefined;
    do {
      const page = await this.unlessMissing(() =>
        this.client.scroll(this.collection, {
          limit: SCROLL_PAGE,
          with_payload: ["message_id"],
          with_vector: false,
          ...(offset !== undefined && { offset }),
          ...(messageId !== undefined && {
            filter: {
              must: [{ key: "message_id", match: { value: messageId } }],
            },
          }),
        }),
      );
      for (const { id, payload } of page?.points ?? []) {
        const parsed = PointPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          continue;
        }
        const ids = stored.get(parsed.data.message_id) ?? new Set();
        stored.set(parsed.data.message_id, ids.add(String(id)));
      }
      const next = page?.next_page_offset;
      offset =
        typeof next === "string" || typeof next === "number" ? next : undefined;
    } while (offset !== undefined);
    return stored;
  }

  async upsertPoints(
    message: { id: string; conversationId: string },
    points: Array<{ id: string; vector: number[] }>,
  ): Promise<void> {
    const write = () =>
      this.client.upsert(this.collection, {
        wait: true,
        points: points.map((point) => ({
          ...point,
          payload: {
            message_id: message.id,
            conversation_id: message.conversationId,
          },
        })),
      });
    if ((await this.unlessMissing(write)) === null) {
      await this.createCollection();
      await write();
    }
  }

  async deletePoints(ids: string[]): Promise<void> {
    await this.unlessMissing(() =>
      this.client.delete(this.collection, { wait: true, points: ids }),
    );
  }

  /** Pieces close enough to count as matches, best first. */
  async search(
    vector: number[],
    excludedConversationId: string,
  ): Promise<MessageDenseHit[]> {
    const { backgroundRank, minScore, minLead } = MESSAGES_DENSE_MODEL;
    const result = await this.unlessMissing(() =>
      this.client.query(this.collection, {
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
        with_payload: ["message_id"],
      }),
    );
    const points = result?.points ?? [];
    const background = points[backgroundRank - 1]?.score ?? 0;
    const cutoff = Math.max(minScore, background + minLead);

    return points.flatMap(({ id, score, payload }) => {
      const parsed = PointPayloadSchema.safeParse(payload);
      return score >= cutoff && parsed.success
        ? [{ messageId: parsed.data.message_id, pointId: String(id), score }]
        : [];
    });
  }

  async deleteByMessageId(messageId: string): Promise<void> {
    await this.deleteWhere("message_id", messageId);
  }

  async deleteByConversation(conversationId: string): Promise<void> {
    await this.deleteWhere("conversation_id", conversationId);
  }

  async clear(): Promise<void> {
    await this.client.deleteCollection(this.collection);
  }

  private async deleteWhere(key: string, value: string): Promise<void> {
    await this.unlessMissing(() =>
      this.client.delete(this.collection, {
        wait: true,
        filter: { must: [{ key, match: { value } }] },
      }),
    );
  }

  private async createCollection(): Promise<void> {
    log.info({ collection: this.collection }, "Creating Qdrant collection");
    await this.client.createCollection(this.collection, {
      vectors: {
        size: MESSAGES_DENSE_MODEL.dimensions,
        distance: "Cosine",
        on_disk: this.onDisk,
      },
      // Left unset, Qdrant makes one segment per CPU core, each with a fixed
      // storage cost.
      optimizers_config: { default_segment_number: 2 },
      on_disk_payload: this.onDisk,
    });
    await Promise.all(
      ["message_id", "conversation_id"].map((field_name) =>
        this.client.createPayloadIndex(this.collection, {
          field_name,
          field_schema: "keyword",
        }),
      ),
    );
  }

  /** The result of `request`, or null when there is no collection. */
  private async unlessMissing<T>(request: () => Promise<T>): Promise<T | null> {
    try {
      return await request();
    } catch (err) {
      if (isCollectionMissing(err)) {
        return null;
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
