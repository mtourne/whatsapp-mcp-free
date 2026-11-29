import { describe, expect, test } from "bun:test"

import { pendingChats, untranscribed } from "../src/free/pending"
import { Archive, type MessageInput } from "../src/store/archive"
import { memoryDatabase } from "./memory-database"

const ME = "5511900000000@s.whatsapp.net"
const ANA = "5511988887777@s.whatsapp.net"
const BIA = "5511977776666@s.whatsapp.net"
const GROUP = "120363041234567890@g.us"
const NOW = 1_800_000_000

function message(
  chatJid: string,
  id: string,
  sentAt: number,
  fields: Partial<MessageInput> = {},
): MessageInput {
  return {
    chatJid,
    id,
    fromMe: false,
    senderJid: chatJid.endsWith("@g.us") ? ANA : chatJid,
    sentAt,
    kind: "text",
    text: id,
    quotedId: null,
    mentions: [],
    forwarded: false,
    media: null,
    raw: null,
    ...fields,
  }
}

function setup(messages: MessageInput[]) {
  const db = memoryDatabase()
  const archive = new Archive(db)
  archive.saveMessages(messages)
  const pending = (overrides: Partial<Parameters<typeof pendingChats>[2]> = {}) =>
    pendingChats(db, new Set([ME]), {
      since: NOW - 3 * 86_400,
      includeGroups: true,
      includeMuted: false,
      limit: 20,
      now: NOW,
      ...overrides,
    })
  return { db, archive, pending }
}

describe("pending", () => {
  test("a direct chat whose last message is theirs is waiting; one I answered is not", () => {
    const { pending } = setup([
      message(ANA, "A1", NOW - 300),
      message(ANA, "A2", NOW - 200),
      message(BIA, "B1", NOW - 300),
      message(BIA, "B2", NOW - 100, { fromMe: true, senderJid: null }),
    ])
    expect(pending()).toEqual([
      {
        chatJid: ANA,
        waitingSince: NOW - 300,
        lastAt: NOW - 200,
        waiting: 2,
        myLastAt: null,
        muted: false,
      },
    ])
  })

  test("only messages after my last one count as unanswered", () => {
    const { pending } = setup([
      message(ANA, "A1", NOW - 500),
      message(ANA, "MINE", NOW - 400, { fromMe: true, senderJid: null }),
      message(ANA, "A2", NOW - 100),
    ])
    expect(pending()[0]).toMatchObject({ waiting: 1, waitingSince: NOW - 100, myLastAt: NOW - 400 })
  })

  test("old conversations, muted chats and stickers are left out", () => {
    const { archive, pending } = setup([
      message(ANA, "OLD", NOW - 10 * 86_400),
      message(BIA, "STICKER", NOW - 100, { kind: "sticker" }),
    ])
    expect(pending()).toEqual([])
    archive.saveMessages([message(BIA, "B1", NOW - 50)])
    archive.saveChats([{ jid: BIA, mutedUntil: NOW + 3600 }])
    expect(pending()).toEqual([])
    expect(pending({ includeMuted: true })[0]).toMatchObject({ chatJid: BIA, muted: true })
  })

  test("in groups only mentions of me and replies to me are waiting", () => {
    const { pending } = setup([
      message(GROUP, "MINE", NOW - 900, { fromMe: true, senderJid: null }),
      message(GROUP, "CHATTER", NOW - 800),
      message(GROUP, "MENTION", NOW - 700, { mentions: [ME] }),
      message(GROUP, "REPLY", NOW - 600, { quotedId: "MINE" }),
    ])
    expect(pending()).toEqual([
      {
        chatJid: GROUP,
        waitingSince: NOW - 700,
        lastAt: NOW - 600,
        waiting: 2,
        myLastAt: NOW - 900,
        muted: false,
      },
    ])
    expect(pending({ includeGroups: false })).toEqual([])
  })
})

describe("untranscribed", () => {
  test("voice messages without a transcript in the given chats, newest first, minus skipped", () => {
    const { db, archive } = setup([
      message(ANA, "V1", NOW - 300, { kind: "voice" }),
      message(ANA, "V2", NOW - 200, { kind: "voice" }),
      message(ANA, "V3", NOW - 100, { kind: "voice" }),
      message(BIA, "V4", NOW - 50, { kind: "voice" }),
    ])
    archive.saveTranscript(ANA, "V3", "done")
    const skip = new Set([`${ANA}\u0000V2`])
    expect(untranscribed(db, [ANA], skip, 5)).toEqual([{ chatJid: ANA, id: "V1" }])
  })
})
