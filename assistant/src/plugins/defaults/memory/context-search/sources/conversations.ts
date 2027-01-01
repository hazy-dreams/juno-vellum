import {
  buildMessageExcerpt,
  hasLexicalTokens,
  searchMessageIdsLexical,
} from "@vellumai/plugin-api";

import { readSlackMetadataFromMessageMetadata } from "../../../../../messaging/providers/slack/message-metadata.js";
import { AUTO_ANALYSIS_SOURCE } from "../../../../../persistence/auto-analysis-constants.js";
import { isLexicalBackfillComplete } from "../../../../../persistence/checkpoints.js";
import { messageIdsSinceLastRecap } from "../../../../../persistence/conversation-crud.js";
import { tokenize } from "../../../../../persistence/embeddings/sparse-tokenize.js";
import { rawAll } from "../../../../../persistence/raw-query.js";
import {
  parseExternalContentEnvelope,
  type WrapOptions,
  wrapUntrustedContent,
} from "../../../../../security/untrusted-content.js";
import { getLogger } from "../../logging.js";
import {
  type MeaningPiece,
  searchMessagesByMeaning,
  spokenTexts,
} from "../../message-meaning.js";
import type { RecallSearchContext, RecallSearchResult } from "../types.js";

const log = getLogger("recall-conversations-source");

const SUBAGENT_SOURCE = "subagent";
/**
 * A notification conversation holds the posts the daemon delivered to a chat,
 * written after the channel acknowledged them with the `providerMeta`
 * envelope (`notifications/delivered-post-record.ts`). Only those rows are
 * evidence: rows the pre-send pairing path wrote there carry no envelope and
 * may describe a post the channel never accepted, and the lexical backfill
 * indexes every finalized row regardless of how it was written.
 */
const NOTIFICATION_SOURCE = "notification";

interface ConversationEvidenceRow {
  message_id: string;
  conversation_id: string;
  role: string;
  content: string;
  created_at: number;
  metadata: string | null;
  title: string | null;
}

/**
 * Qdrant candidate over-fetch multiplier for the lexical read path.
 *
 * The read fetches ranked message-id candidates first and filters them in SQL
 * afterwards (Qdrant has no visibility filtering), so it must over-fetch
 * enough candidates that excluded rows (messages the model still sees,
 * subagent/auto-analysis sources, notification rows without a delivered-post
 * envelope, private history) don't starve
 * the post-filter pool. A generous candidate pool is cheap — the final
 * consumer takes top-N after the app-side scorer anyway.
 *
 * This is a proportionate over-fetch, NOT a hard guarantee: a query whose
 * visible matches all rank beyond the widened window can still be
 * under-filled. A stronger fix would need pagination or Qdrant group-search.
 */
const QDRANT_RECALL_CANDIDATE_MULTIPLIER = 20;

/**
 * Floor for the Qdrant candidate pool, so small `max_results` requests still
 * over-fetch a healthy number of candidates before SQL filtering. Recall's
 * `max_results` is capped at `MAX_RECALL_MAX_RESULTS` (20), so the pool is
 * bounded at 20 × 20 = 400 candidate ids — far under the SQLite bound-variable
 * limit (32766), so the `WHERE m.id IN (...)` query needs no chunking.
 */
const QDRANT_RECALL_MIN_CANDIDATES = 200;

/**
 * How much of a question a message has to hold, with rare words counting more,
 * to be a match by words. Measured on 60 real questions, 15 names and 15 things
 * never discussed: at 0.5 a third of the real ones found nothing, and at 0.3
 * close to half of the never discussed ones found something.
 */
const MIN_WORD_SCORE = 0.4;

const NON_SALIENT_RECALL_TERMS = new Set([
  "a",
  "about",
  "and",
  "any",
  "as",
  "asked",
  "being",
  "details",
  "detail",
  "find",
  "for",
  "from",
  "get",
  "give",
  "happened",
  "include",
  "included",
  "including",
  "is",
  "it",
  "me",
  "of",
  "on",
  "or",
  "recipient",
  "referred",
  "relevant",
  "should",
  "tell",
  "that",
  "the",
  "thing",
  "timing",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
]);

export async function searchConversationSource(
  query: string,
  context: RecallSearchContext,
  limit: number,
): Promise<RecallSearchResult> {
  const trimmedQuery = query.trim();
  const normalizedLimit = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : 0;

  if (!trimmedQuery || normalizedLimit === 0) {
    return { evidence: [] };
  }

  // Short/punctuation-only queries (`C++`, CJK) produce no usable ≥2-char
  // token. Content matching is index-only, so such queries yield no
  // conversation evidence. The early return also keeps the sparse encoder
  // honest: it still emits a 1-char token for these queries, so querying the
  // index anyway would return noisy hits. The embedding model reads English,
  // so its hits for these queries would be noise too.
  if (!(await hasLexicalTokens(trimmedQuery))) {
    return { evidence: [] };
  }

  // A brief post-edit staleness window (an edited message whose re-index job
  // has not yet run, or a just-deleted message still present as a point) is
  // an ACCEPTED consequence of async indexing. Recall is fuzzy evidence
  // re-ranked by the app-side scorer, and the wide candidate pool dilutes a
  // single stale hit; we do not re-verify candidate content against the query
  // (a substring re-check would wrongly drop valid stemmed matches).
  const qdrantCandidateLimit = Math.max(
    normalizedLimit * QDRANT_RECALL_CANDIDATE_MULTIPLIER,
    QDRANT_RECALL_MIN_CANDIDATES,
  );
  const inView = messageIdsSinceLastRecap(context.conversationId);
  const [wordMatchIds, meaningHits] = await Promise.all([
    findWordMatches(trimmedQuery, qdrantCandidateLimit),
    searchMessagesByMeaning(context.config, trimmedQuery, inView),
  ]);
  const meaningHitById = new Map(
    meaningHits.map((hit) => [hit.messageId, hit]),
  );
  const candidateIds = new Set([...wordMatchIds, ...meaningHitById.keys()]);
  for (const id of inView) {
    candidateIds.delete(id);
  }

  const sortedRows = scoreByWords(searchByIds([...candidateIds]), trimmedQuery)
    .flatMap(({ row, texts, wordScore, bodyScore }) => {
      // Both scores run from 0 to about 1. A message holding every query word
      // scores 1 or more and stays ahead of any match by meaning alone.
      const hit = meaningHitById.get(row.message_id);
      if (!hit) {
        return wordScore >= MIN_WORD_SCORE
          ? [{ row, texts, score: wordScore, piece: undefined }]
          : [];
      }
      return [
        {
          row,
          texts,
          score: Math.max(wordScore, hit.score),
          // Words in the title say nothing about where in the message to look.
          piece: hit.score > bodyScore ? hit.piece : undefined,
        },
      ];
    })
    .sort(compareScoredConversationRows)
    .slice(0, normalizedLimit);

  return {
    evidence: await Promise.all(
      sortedRows.map(async ({ row, texts, score, piece }) => ({
        id: `conversations:${row.conversation_id}:${row.message_id}`,
        source: "conversations",
        title: row.title?.trim() || "Untitled conversation",
        locator: `${row.conversation_id}#${row.message_id}`,
        excerpt: await buildRecallExcerpt(row, texts, trimmedQuery, piece),
        timestampMs: row.created_at,
        score,
        metadata: {
          role: row.role,
          conversationId: row.conversation_id,
          messageId: row.message_id,
        },
      })),
    ),
  };
}

/**
 * Message ids whose words match the query, from the Qdrant lexical index.
 * Candidate generation only: ids are over-fetched
 * ({@link QDRANT_RECALL_CANDIDATE_MULTIPLIER}) because excluded ones are
 * dropped afterwards, and the app-side scorer orders what is left.
 *
 * The index is populated unconditionally (host-owned message-search indexing),
 * but until the one-time upgrade backfill has drained it holds only messages
 * written since the write path went live. A read then would silently miss
 * older content (an empty candidate set, not a throw), so there are no word
 * matches until the backfill completes. The completion checkpoint is shared
 * with the persistence read site.
 */
async function findWordMatches(
  query: string,
  candidateLimit: number,
): Promise<string[]> {
  if (!isLexicalBackfillComplete()) {
    return [];
  }
  try {
    const candidates = await searchMessageIdsLexical(query, candidateLimit);
    return candidates.map((candidate) => candidate.messageId);
  } catch (err) {
    log.warn(
      { err, query: query.slice(0, 80) },
      "recall conversations source: Qdrant lexical query failed, no word matches for this query",
    );
    return [];
  }
}

/**
 * Fetch evidence rows for an explicit set of candidate message ids, applying
 * the source/type predicates in SQL (Qdrant has no
 * visibility filtering). The app-side scorer determines the order.
 *
 * No `finalized = 1` predicate, deliberately: every id in `messageIds` comes
 * from the lexical or vector index, and indexing filters `finalized = 1` at
 * index time (`message-lexical.ts`), so an unfinalized row can never be a
 * candidate here. Do not copy this query shape to a reader whose id set has a
 * different provenance; those need the filter themselves.
 */
function searchByIds(messageIds: readonly string[]): ConversationEvidenceRow[] {
  if (messageIds.length === 0) {
    return [];
  }
  const placeholders = messageIds.map(() => "?").join(", ");
  return rawAll<ConversationEvidenceRow>(
    "convSearch:searchByIds",
    `
    SELECT
      m.id AS message_id,
      m.conversation_id,
      m.role,
      m.content,
      m.created_at,
      m.metadata,
      c.title
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE m.id IN (${placeholders})
      AND (c.source IS NULL OR c.source NOT IN (?, ?))
      AND (
        c.source IS NULL
        OR c.source != ?
        OR json_extract(m.metadata, '$.providerMeta') IS NOT NULL
      )
      AND c.conversation_type != 'private'
    `,
    ...messageIds,
    SUBAGENT_SOURCE,
    AUTO_ANALYSIS_SOURCE,
    NOTIFICATION_SOURCE,
  );
}

/**
 * `piece` is set for a match by meaning. The query's words need not be in it,
 * so there is nothing to center a short excerpt on and the whole piece is
 * shown. Text from outside stays short and marked as external.
 */
async function buildRecallExcerpt(
  row: ConversationEvidenceRow,
  texts: string[],
  query: string,
  piece?: MeaningPiece,
): Promise<string> {
  const external = piece?.external ?? outsideSlackSender(row);
  if (piece && !external) {
    return piece.text;
  }
  const excerpt = await buildMessageExcerpt(
    JSON.stringify(
      (piece ? [piece.text] : texts).map((text) => ({ type: "text", text })),
    ),
    query,
  );
  if (
    !external ||
    excerpt.length === 0 ||
    parseExternalContentEnvelope(excerpt)
  ) {
    return excerpt;
  }
  return wrapUntrustedContent(excerpt, external);
}

function outsideSlackSender(
  row: ConversationEvidenceRow,
): WrapOptions | undefined {
  const slackMeta =
    row.role === "user" ? parseSlackRecallMetadata(row.metadata) : null;
  if (!slackMeta || slackMeta.provenanceTrustClass === "guardian") {
    return undefined;
  }
  return {
    source: "slack",
    ...(slackMeta.displayName ? { sourceDetail: slackMeta.displayName } : {}),
  };
}

function parseSlackRecallMetadata(rawMetadata: string | null): {
  displayName?: string;
  provenanceTrustClass?: string;
} | null {
  if (!rawMetadata) {
    return null;
  }

  const slackMeta = readSlackMetadataFromMessageMetadata(rawMetadata);
  if (!slackMeta) {
    return null;
  }
  // The trust class sits beside the envelope, on the row's top-level
  // metadata. Parsed here rather than through the host's JSON helper, which
  // is outside the plugin's import boundary.
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMetadata);
  } catch {
    parsed = null;
  }
  const metadata =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};

  return {
    ...(slackMeta.displayName ? { displayName: slackMeta.displayName } : {}),
    ...(typeof metadata.provenanceTrustClass === "string"
      ? { provenanceTrustClass: metadata.provenanceTrustClass }
      : {}),
  };
}

/** The query's words that say something, or all of them when none do. */
function queryWords(query: string): string[] {
  const words = [...new Set(tokenize(query))];
  const salient = words.filter(
    (word) => word.length >= 2 && !NON_SALIENT_RECALL_TERMS.has(word),
  );
  return (salient.length > 0 ? salient : words).slice(0, 12);
}

interface WordScoredRow {
  row: ConversationEvidenceRow;
  /** What the message says. Its tool calls and results don't count. */
  texts: string[];
  wordScore: number;
  /** The same without the conversation's title. */
  bodyScore: number;
}

/**
 * How much of the query each message holds, from 0 to about 1. A word few of
 * the candidates have counts for more, so sharing "couch" means something and
 * sharing "does" doesn't. Messages that say nothing are left out.
 */
function scoreByWords(
  rows: ConversationEvidenceRow[],
  query: string,
): WordScoredRow[] {
  const queryTerms = queryWords(query);
  const messages = rows.flatMap((row) => {
    const texts = spokenTexts(row);
    return texts.length > 0
      ? [
          {
            row,
            texts,
            body: new Set(tokenize(texts.join("\n"))),
            title: new Set(tokenize(row.title ?? "")),
          },
        ]
      : [];
  });
  const weights = queryTerms.map((term) => {
    const holders = messages.filter(
      ({ body, title }) => body.has(term) || title.has(term),
    ).length;
    return Math.log(1 + (messages.length + 1) / (holders + 1));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const share = (holds: (term: string) => boolean) =>
    queryTerms.reduce(
      (sum, term, i) => (holds(term) ? sum + weights[i] : sum),
      0,
    ) / (total || 1);

  return messages.map(({ row, texts, body, title }) => ({
    row,
    texts,
    wordScore:
      share((term) => body.has(term) || title.has(term)) +
      queryTerms.filter((term) => title.has(term)).length * 0.05,
    bodyScore: share((term) => body.has(term)),
  }));
}

function compareScoredConversationRows(
  a: { row: ConversationEvidenceRow; score: number },
  b: { row: ConversationEvidenceRow; score: number },
): number {
  const scoreCompare = b.score - a.score;
  if (scoreCompare !== 0) {
    return scoreCompare;
  }
  return b.row.created_at - a.row.created_at;
}
