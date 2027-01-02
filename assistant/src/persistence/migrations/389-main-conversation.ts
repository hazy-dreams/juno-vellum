import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

/**
 * Makes the owner's iMessage chat the main conversation, so an install that
 * already has one keeps its history. Everything in the main conversation runs
 * with the owner's trust, so most of what was written to it must be the
 * owner's: another person's chat never qualifies. The main conversation can't
 * be archived, so an archived one is reopened.
 */
export function migrateMainConversation(database: DrizzleDb): void {
  getSqliteFrom(database).exec(/*sql*/ `
    INSERT INTO conversation_keys (id, conversation_key, conversation_id, created_at)
    SELECT lower(hex(randomblob(16))), 'main', conversation_id, unixepoch() * 1000
    FROM (
      SELECT
        b.conversation_id,
        SUM(
          CASE WHEN json_valid(m.metadata)
            THEN json_extract(m.metadata, '$.provenanceTrustClass') IS 'guardian'
            ELSE 0
          END
        ) AS from_owner,
        COUNT(*) AS total
      FROM external_conversation_bindings b
      JOIN messages m ON m.conversation_id = b.conversation_id AND m.role = 'user'
      WHERE b.source_channel = 'imessage'
      GROUP BY b.conversation_id
    )
    WHERE from_owner * 2 > total
    ORDER BY from_owner DESC
    LIMIT 1
    ON CONFLICT (conversation_key) DO NOTHING;

    UPDATE conversations SET archived_at = NULL
    WHERE archived_at IS NOT NULL AND id = (
      SELECT conversation_id FROM conversation_keys WHERE conversation_key = 'main'
    );
  `);
}
