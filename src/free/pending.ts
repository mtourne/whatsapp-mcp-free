// What is waiting on the account's owner: direct chats whose last message is someone
// else's, and group messages since the owner last wrote there that mention the owner or
// reply to them. Based on who spoke last, not on unread counts, since opening a chat on
// the phone clears those without answering.
import type { SqlDatabase } from "../store/sql"

export interface PendingChat {
  readonly chatJid: string
  /** When the oldest unanswered message arrived, Unix seconds. */
  readonly waitingSince: number
  /** The newest unanswered message, Unix seconds. */
  readonly lastAt: number
  /** How many messages arrived since the owner last wrote in the chat. */
  readonly waiting: number
  /** The owner's last message in the chat, Unix seconds, or null if none is archived. */
  readonly myLastAt: number | null
  readonly muted: boolean
}

export interface PendingQuery {
  /** Only chats with unanswered messages after this time, Unix seconds. */
  readonly since: number
  readonly includeGroups: boolean
  readonly includeMuted: boolean
  readonly limit: number
  readonly now: number
}

const DIRECT = "(c.jid LIKE '%@lid' OR c.jid LIKE '%@s.whatsapp.net')"
// Messages that are not something to answer.
const SILENT_KINDS = "('pin', 'unavailable', 'sticker')"

export function pendingChats(
  storage: SqlDatabase,
  self: ReadonlySet<string>,
  query: PendingQuery,
): PendingChat[] {
  const sql = storage.sql
  // ?1 since, ?2 now, ?3 whether muted chats count.
  const muted = "AND (?3 = 1 OR COALESCE(c.muted_until, 0) <= ?2)"
  const direct = sql
    .exec<{
      jid: string
      my_last_at: number | null
      waiting_since: number
      last_at: number
      waiting: number
      muted_until: number | null
    }>(
      `WITH mine AS (
         SELECT c.jid, c.muted_until,
           (SELECT max(sent_at) FROM messages WHERE chat_jid = c.jid AND from_me = 1) AS my_last_at
         FROM chats c WHERE ${DIRECT} AND c.archived = 0 ${muted}
       )
       SELECT mine.jid, mine.my_last_at, mine.muted_until,
         min(m.sent_at) AS waiting_since, max(m.sent_at) AS last_at, count(*) AS waiting
       FROM mine JOIN messages m ON m.chat_jid = mine.jid
       WHERE m.from_me = 0 AND m.deleted = 0 AND m.kind NOT IN ${SILENT_KINDS}
         AND m.sent_at > COALESCE(mine.my_last_at, 0)
       GROUP BY mine.jid
       HAVING max(m.sent_at) > ?1`,
      query.since,
      query.now,
      query.includeMuted ? 1 : 0,
    )
    .toArray()

  let groups: typeof direct = []
  if (query.includeGroups && self.size > 0) {
    const me = [...self]
    const marks = me.map(() => "?").join(", ")
    groups = sql
      .exec<(typeof direct)[number]>(
        `WITH mine AS (
           SELECT c.jid, c.muted_until,
             (SELECT max(sent_at) FROM messages WHERE chat_jid = c.jid AND from_me = 1) AS my_last_at
           FROM chats c WHERE c.jid LIKE '%@g.us' AND c.archived = 0 ${muted}
         )
         SELECT mine.jid, mine.my_last_at, mine.muted_until,
           min(m.sent_at) AS waiting_since, max(m.sent_at) AS last_at, count(*) AS waiting
         FROM mine JOIN messages m ON m.chat_jid = mine.jid
         WHERE m.from_me = 0 AND m.deleted = 0 AND m.sent_at > ?1
           AND m.sent_at > COALESCE(mine.my_last_at, 0)
           AND (
             m.quoted_sender IN (${marks})
             OR (SELECT q.from_me FROM messages q WHERE q.chat_jid = m.chat_jid AND q.id = m.quoted_id) = 1
             OR EXISTS (SELECT 1 FROM json_each(COALESCE(m.mentions, '[]')) WHERE value IN (${marks}))
           )
         GROUP BY mine.jid`,
        query.since,
        query.now,
        query.includeMuted ? 1 : 0,
        ...me,
        ...me,
      )
      .toArray()
  }

  return [...direct, ...groups]
    .map((row) => ({
      chatJid: row.jid,
      waitingSince: row.waiting_since,
      lastAt: row.last_at,
      waiting: row.waiting,
      myLastAt: row.my_last_at,
      muted: (row.muted_until ?? 0) > query.now,
    }))
    .toSorted((a, b) => b.lastAt - a.lastAt)
    .slice(0, query.limit)
}

/** Voice and audio messages in the given chats that have no transcript yet, newest first. */
export function untranscribed(
  storage: SqlDatabase,
  chatJids: readonly string[],
  skip: ReadonlySet<string>,
  limit: number,
): { chatJid: string; id: string }[] {
  if (chatJids.length === 0) return []
  const rows = storage.sql
    .exec<{ chat_jid: string; id: string }>(
      `SELECT chat_jid, id FROM messages
       WHERE chat_jid IN (${chatJids.map(() => "?").join(", ")})
         AND kind IN ('voice', 'audio') AND transcript IS NULL
       ORDER BY sent_at DESC LIMIT ?`,
      ...chatJids,
      limit + skip.size,
    )
    .toArray()
  return rows
    .map((row) => ({ chatJid: row.chat_jid, id: row.id }))
    .filter((row) => !skip.has(`${row.chatJid}\u0000${row.id}`))
    .slice(0, limit)
}
