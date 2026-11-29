// The initial history sync arrives in the first hour after linking and would write
// about 9 rows per message, far past what Workers Free allows in a day. Instead each
// chat's share of a history batch is kept as one row here (up to CHUNK_MESSAGES
// messages, their searchable text plus the original protobufs), and moved into the
// archive later: in the background within a daily budget, deep chats and recent
// messages first, or at once for the few messages a read, search or action needs.
import type { WAMessage } from "@oxidezap/baileyrs/lib/Types/Message.js"
import { jidNormalizedUser } from "@oxidezap/baileyrs/lib/WABinary/jid-utils.js"

import type { Archive } from "../store/archive"
import { migrate } from "../store/migrations"
import type { SqlDatabase } from "../store/sql"
import { interpret, toNumber } from "../whatsapp/message"
import { decodeRaw, encodeRaw } from "../whatsapp/raw"
import { ingestMessages } from "../whatsapp/sync"

const MIGRATIONS = [
  `CREATE TABLE staged (
    id INTEGER PRIMARY KEY,
    chat_jid TEXT NOT NULL,
    oldest_at INTEGER NOT NULL,
    newest_at INTEGER NOT NULL,
    count INTEGER NOT NULL,
    texts TEXT NOT NULL, -- JSON array of StagedEntry, in the order of raws
    raws BLOB NOT NULL -- each protobuf prefixed by its length as 4 bytes, big-endian
  )`,
  `CREATE INDEX staged_by_chat ON staged (chat_jid, newest_at DESC)`,
  // Both the canonical JID and the phone JID of each deep chat, as staged rows may use either.
  `CREATE TABLE deep_chats (jid TEXT PRIMARY KEY) WITHOUT ROWID`,
]

const CHUNK_MESSAGES = 200
const CHUNK_BYTES = 1_000_000
// Imported before older history in every chat, so briefings and replies never wait.
export const RECENT_SECONDS = 14 * 24 * 60 * 60

/** What a staged message is known by before it is imported. */
export interface StagedEntry {
  /** Message id. */
  readonly i: string
  /** Sent at, Unix seconds. */
  readonly t: number
  /** 1 when sent by this account. */
  readonly f: 0 | 1
  /** Sender JID as staged; canonicalize before comparing. */
  readonly s: string | null
  /** Text, caption or file name, for search. */
  readonly x: string | null
}

/** A staged message and the chat it was staged under. */
export interface StagedRef extends StagedEntry {
  readonly chatJid: string
}

export interface StagedSearch {
  readonly terms: readonly string[]
  readonly chatJids?: readonly string[] | undefined
  readonly senderJid?: string | undefined
  readonly before?: number | undefined
  readonly after?: number | undefined
  readonly limit: number
}

export interface StagedStats {
  readonly messages: number
  readonly rows: number
  readonly oldestAt: number | null
}

type Row = {
  id: number
  chat_jid: string
  texts: string
  raws: ArrayBuffer
}

function normalized(jid: string | null | undefined): string | null {
  if (!jid || jid === "status@broadcast") return null
  return jidNormalizedUser(jid)
}

// Accents and case ignored, as the archive's full-text index does.
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
}

export function searchTerms(query: string): string[] {
  return fold(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 0)
}

// Every term must start a word, as the archive's prefix search does.
function matches(text: string, terms: readonly string[]): boolean {
  const words = fold(text).split(/[^\p{L}\p{N}]+/u)
  return terms.every((term) => words.some((word) => word.startsWith(term)))
}

/** The text around the first matching word, with matches in `[` and `]` as search hits show them. */
export function snippetOf(text: string, terms: readonly string[], words = 16): string {
  const parts = text.split(/(\s+)/)
  const tokens = parts.filter((part) => part.trim().length > 0)
  const hit = (token: string) =>
    fold(token)
      .split(/[^\p{L}\p{N}]+/u)
      .some((word) => terms.some((term) => word.startsWith(term)))
  const first = Math.max(0, tokens.findIndex(hit))
  const start = Math.max(0, first - Math.floor(words / 2))
  const shown = tokens
    .slice(start, start + words)
    .map((token) => (hit(token) ? `[${token}]` : token))
  return `${start > 0 ? "…" : ""}${shown.join(" ")}${start + words < tokens.length ? "…" : ""}`
}

function packRaws(raws: readonly Uint8Array[]): ArrayBuffer {
  const size = raws.reduce((sum, raw) => sum + 4 + raw.length, 0)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  let offset = 0
  for (const raw of raws) {
    view.setUint32(offset, raw.length)
    out.set(raw, offset + 4)
    offset += 4 + raw.length
  }
  return out.buffer
}

function unpackRaws(buffer: ArrayBuffer): Uint8Array[] {
  const view = new DataView(buffer)
  const out: Uint8Array[] = []
  let offset = 0
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset)
    out.push(new Uint8Array(buffer, offset + 4, length))
    offset += 4 + length
  }
  return out
}

function parseEntries(texts: string): StagedEntry[] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `writeChunk` from StagedEntry[], never by anyone else
  return JSON.parse(texts) as StagedEntry[]
}

export class Staging {
  constructor(
    private readonly storage: SqlDatabase,
    private readonly archive: Archive,
  ) {
    migrate(storage, "staging", MIGRATIONS)
  }

  private get sql(): SqlDatabase["sql"] {
    return this.storage.sql
  }

  /**
   * Keeps the messages of a history batch for later. Returns those that cannot be
   * staged (no protobuf to rebuild them from), for the caller to write now.
   */
  stage(messages: readonly WAMessage[]): WAMessage[] {
    const leftover: WAMessage[] = []
    const byChat = new Map<string, { entry: StagedEntry; raw: Uint8Array }[]>()
    for (const message of messages) {
      const chat = normalized(message.key.remoteJid)
      const raw = encodeRaw(message)
      if (!chat || !raw) {
        if (chat) leftover.push(message)
        continue
      }
      const event = interpret(message)
      const stored = event.type === "message" ? event.message : null
      const entry: StagedEntry = {
        i: message.key.id ?? "",
        // Reactions and edits carry no stored message, but still have a time.
        t: stored?.sentAt ?? toNumber(message.messageTimestamp) ?? 0,
        f: message.key.fromMe ? 1 : 0,
        s: message.key.fromMe
          ? null
          : normalized(message.key.participant ?? message.participant ?? message.key.remoteJid),
        x: [stored?.text, stored?.media?.fileName].filter(Boolean).join(" ") || null,
      }
      const chatJid = this.archive.canonical(chat)
      const list = byChat.get(chatJid) ?? []
      list.push({ entry, raw })
      byChat.set(chatJid, list)
    }
    this.storage.transactionSync(() => {
      for (const [chatJid, items] of byChat) {
        let chunk: typeof items = []
        let bytes = 0
        for (const item of items) {
          chunk.push(item)
          bytes += item.raw.length
          if (chunk.length >= CHUNK_MESSAGES || bytes >= CHUNK_BYTES) {
            this.writeChunk(chatJid, chunk)
            chunk = []
            bytes = 0
          }
        }
        if (chunk.length > 0) this.writeChunk(chatJid, chunk)
      }
    })
    return leftover
  }

  private writeChunk(
    chatJid: string,
    items: readonly { entry: StagedEntry; raw: Uint8Array }[],
  ): void {
    const times = items.map((item) => item.entry.t)
    this.sql.exec(
      "INSERT INTO staged (chat_jid, oldest_at, newest_at, count, texts, raws) VALUES (?, ?, ?, ?, ?, ?)",
      chatJid,
      Math.min(...times),
      Math.max(...times),
      items.length,
      JSON.stringify(items.map((item) => item.entry)),
      packRaws(items.map((item) => item.raw)),
    )
  }

  // A chat may be staged under its phone JID and archived under its LID, or the other way.
  private aliases(jid: string): string[] {
    const canonical = this.archive.canonical(jid)
    const pn = this.archive.phoneJidOf(canonical)
    return [...new Set([jid, canonical, ...(pn ? [pn] : [])])]
  }

  private rows(chatJids?: readonly string[]): Row[] {
    if (!chatJids) {
      return this.sql
        .exec<Row>("SELECT id, chat_jid, texts, raws FROM staged ORDER BY newest_at DESC")
        .toArray()
    }
    const jids = [...new Set(chatJids.flatMap((jid) => this.aliases(jid)))]
    if (jids.length === 0) return []
    return this.sql
      .exec<Row>(
        `SELECT id, chat_jid, texts, raws FROM staged WHERE chat_jid IN (${jids.map(() => "?").join(", ")})
         ORDER BY newest_at DESC`,
        ...jids,
      )
      .toArray()
  }

  /** Staged messages of a chat, newest first, optionally within a time window. */
  entries(chatJid: string, window: { before?: number; after?: number } = {}): StagedRef[] {
    const out: StagedRef[] = []
    for (const row of this.rows([chatJid])) {
      for (const entry of parseEntries(row.texts)) {
        if (window.before !== undefined && entry.t >= window.before) continue
        if (window.after !== undefined && entry.t <= window.after) continue
        out.push({ ...entry, chatJid: row.chat_jid })
      }
    }
    return out.toSorted((a, b) => b.t - a.t)
  }

  has(chatJid: string, id: string): boolean {
    return this.rows([chatJid]).some((row) => parseEntries(row.texts).some((e) => e.i === id))
  }

  /** Scans staged text, newest matches first. */
  search(query: StagedSearch): StagedRef[] {
    if (query.terms.length === 0) return []
    const sender =
      query.senderJid === undefined ? undefined : this.archive.canonical(query.senderJid)
    const hits: StagedRef[] = []
    for (const row of this.rows(query.chatJids)) {
      for (const entry of parseEntries(row.texts)) {
        if (!entry.x) continue
        if (query.before !== undefined && entry.t >= query.before) continue
        if (query.after !== undefined && entry.t <= query.after) continue
        if (sender !== undefined && (!entry.s || this.archive.canonical(entry.s) !== sender))
          continue
        if (matches(entry.x, query.terms)) hits.push({ ...entry, chatJid: row.chat_jid })
      }
    }
    return hits.toSorted((a, b) => b.t - a.t).slice(0, query.limit)
  }

  /**
   * Moves the given messages of one chat into the archive and drops them from staging.
   * Returns how many were imported.
   */
  importIds(chatJid: string, ids: Iterable<string>): number {
    const wanted = new Set(ids)
    if (wanted.size === 0) return 0
    let imported = 0
    this.storage.transactionSync(() => {
      for (const row of this.rows([chatJid])) {
        const entries = parseEntries(row.texts)
        if (!entries.some((entry) => wanted.has(entry.i))) continue
        const raws = unpackRaws(row.raws)
        const take: Uint8Array[] = []
        const keep: { entry: StagedEntry; raw: Uint8Array }[] = []
        entries.forEach((entry, index) => {
          const raw = raws[index]
          if (!raw) return
          if (wanted.has(entry.i)) take.push(raw)
          else keep.push({ entry, raw })
        })
        imported += this.ingest(take)
        this.sql.exec("DELETE FROM staged WHERE id = ?", row.id)
        if (keep.length > 0) this.writeChunk(row.chat_jid, keep)
      }
    })
    return imported
  }

  /**
   * Imports one staged row: deep chats' recent messages first, then everyone's recent
   * messages, then deep chats' older history, then the rest, newest first. Returns how
   * many messages it imported: 0 when the next row holds more than `max`, null when
   * nothing is staged.
   */
  importNext(max: number, now: number = Date.now()): number | null {
    const recent = Math.floor(now / 1000) - RECENT_SECONDS
    const next = this.sql
      .exec<Row & { count: number }>(
        `SELECT s.id, s.chat_jid, s.count, s.texts, s.raws FROM staged s
         LEFT JOIN deep_chats d ON d.jid = s.chat_jid
         ORDER BY (d.jid IS NOT NULL AND s.newest_at >= ?1) DESC, s.newest_at >= ?1 DESC,
           d.jid IS NOT NULL DESC, s.newest_at DESC
         LIMIT 1`,
        recent,
      )
      .next()
    if (next.done) return null
    const row = next.value
    if (row.count > max) return 0
    return this.storage.transactionSync(() => {
      const imported = this.ingest(unpackRaws(row.raws))
      this.sql.exec("DELETE FROM staged WHERE id = ?", row.id)
      return imported
    })
  }

  // Skips messages the archive already has, so importing again writes nothing.
  private ingest(raws: readonly Uint8Array[]): number {
    const messages = raws.map((raw) => decodeRaw(raw))
    const fresh = messages.filter((message) => {
      const chat = normalized(message.key.remoteJid)
      if (!chat || !message.key.id) return false
      return this.sql
        .exec(
          "SELECT 1 FROM messages WHERE chat_jid = ? AND id = ?",
          this.archive.canonical(chat),
          message.key.id,
        )
        .next().done
    })
    if (fresh.length > 0) ingestMessages(this.archive, fresh)
    return fresh.length
  }

  stats(): StagedStats {
    const row = this.sql
      .exec<{ messages: number | null; rows: number; oldest: number | null }>(
        "SELECT sum(count) AS messages, count(*) AS rows, min(NULLIF(oldest_at, 0)) AS oldest FROM staged",
      )
      .one()
    return { messages: row.messages ?? 0, rows: row.rows, oldestAt: row.oldest }
  }

  setDeep(chatJid: string, deep: boolean): void {
    const jids = this.aliases(chatJid)
    this.storage.transactionSync(() => {
      for (const jid of jids) {
        if (deep) this.sql.exec("INSERT OR IGNORE INTO deep_chats (jid) VALUES (?)", jid)
        else this.sql.exec("DELETE FROM deep_chats WHERE jid = ?", jid)
      }
    })
  }

  /** Deep chats by their canonical JID. */
  deepChats(): string[] {
    const jids = this.sql.exec<{ jid: string }>("SELECT jid FROM deep_chats").toArray()
    return [...new Set(jids.map(({ jid }) => this.archive.canonical(jid)))]
  }

  isDeep(chatJid: string): boolean {
    const jids = this.aliases(chatJid)
    return !this.sql
      .exec(`SELECT 1 FROM deep_chats WHERE jid IN (${jids.map(() => "?").join(", ")})`, ...jids)
      .next().done
  }

  // Erasing the archive lets any number link next, so its deep chats go too.
  clear(): void {
    this.sql.exec("DELETE FROM staged")
    this.sql.exec("DELETE FROM deep_chats")
  }
}
