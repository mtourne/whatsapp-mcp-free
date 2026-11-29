import { describe, expect, test } from "bun:test"

import { DailyBudget } from "../src/free/budget"
import { RECENT_SECONDS, searchTerms, Staging } from "../src/free/staging"
import { Archive } from "../src/store/archive"
import { memoryDatabase } from "./memory-database"

const ANA = "5511988887777@s.whatsapp.net"
const BIA = "5511977776666@s.whatsapp.net"
const NOW = 1_800_000_000

const text = (chat: string, id: string, conversation: string, sentAt: number, fromMe = false) => ({
  key: { remoteJid: chat, id, fromMe },
  message: { conversation },
  messageTimestamp: sentAt,
})

function setup() {
  const db = memoryDatabase()
  const archive = new Archive(db)
  const staging = new Staging(db, archive)
  return { db, archive, staging }
}

describe("staging", () => {
  test("staging a history batch writes one row per chat, not one per message", () => {
    const { archive, staging } = setup()
    const left = staging.stage([
      text(ANA, "A1", "first", NOW - 100),
      text(ANA, "A2", "second", NOW - 50),
      text(BIA, "B1", "hello", NOW - 10),
    ])
    expect(left).toEqual([])
    expect(staging.stats()).toEqual({ messages: 3, rows: 2, oldestAt: NOW - 100 })
    expect(archive.stats().messages).toBe(0)
  })

  test("importing a row moves its messages into the archive and out of staging", () => {
    const { archive, staging } = setup()
    staging.stage([text(ANA, "A1", "first", NOW - 100), text(ANA, "A2", "second", NOW - 50)])
    expect(staging.importNext(1000, NOW * 1000)).toBe(2)
    expect(archive.getMessages({ chatJid: ANA, limit: 10 }).map((m) => m.text)).toEqual([
      "first",
      "second",
    ])
    expect(staging.stats().messages).toBe(0)
    expect(staging.importNext(1000, NOW * 1000)).toBeNull()
  })

  test("a row larger than the remaining budget waits", () => {
    const { staging } = setup()
    staging.stage([text(ANA, "A1", "first", NOW - 100), text(ANA, "A2", "second", NOW - 50)])
    expect(staging.importNext(1, NOW * 1000)).toBe(0)
    expect(staging.stats().messages).toBe(2)
  })

  test("recent history imports before older history, and deep chats first", () => {
    const { archive, staging } = setup()
    const old = NOW - RECENT_SECONDS - 1000
    staging.stage([text(ANA, "OLD", "old ana", old)])
    staging.stage([text(BIA, "OLDB", "old bia", old - 10)])
    staging.stage([text(BIA, "NEW", "new bia", NOW - 10)])
    staging.setDeep(BIA, true)
    const order: string[] = []
    while (staging.importNext(1000, NOW * 1000) !== null) {
      const all = [ANA, BIA].flatMap((chat) => archive.getMessages({ chatJid: chat, limit: 10 }))
      order.push(...all.map((m) => m.id).filter((id) => !order.includes(id)))
    }
    expect(order).toEqual(["NEW", "OLDB", "OLD"])
  })

  test("importing chosen ids leaves the rest of the row staged", () => {
    const { archive, staging } = setup()
    staging.stage([
      text(ANA, "A1", "first", NOW - 100),
      text(ANA, "A2", "second", NOW - 50),
      text(ANA, "A3", "third", NOW - 10),
    ])
    expect(staging.importIds(ANA, ["A2"])).toBe(1)
    expect(archive.getMessage(ANA, "A2")?.text).toBe("second")
    expect(staging.entries(ANA).map((e) => e.i)).toEqual(["A3", "A1"])
    expect(staging.has(ANA, "A2")).toBe(false)
    expect(staging.has(ANA, "A1")).toBe(true)
  })

  test("a message already archived is not written again", () => {
    const { archive, staging } = setup()
    staging.stage([text(ANA, "A1", "first", NOW - 100)])
    staging.importIds(ANA, ["A1"])
    staging.stage([text(ANA, "A1", "first", NOW - 100)])
    expect(staging.importNext(1000, NOW * 1000)).toBe(0)
    expect(archive.stats().messages).toBe(1)
  })

  test("search scans staged text by word prefix, ignoring accents and case", () => {
    const { staging } = setup()
    staging.stage([
      text(ANA, "A1", "Vamos à praia amanhã", NOW - 100),
      text(ANA, "A2", "Restaurant booked", NOW - 50),
      text(BIA, "B1", "praiano", NOW - 10),
    ])
    const hits = (query: string, chat?: string) =>
      staging
        .search({ terms: searchTerms(query), limit: 10, chatJids: chat ? [chat] : undefined })
        .map((hit) => hit.i)
    expect(hits("PRAIA")).toEqual(["B1", "A1"])
    expect(hits("praia amanha")).toEqual(["A1"])
    expect(hits("praia", ANA)).toEqual(["A1"])
    expect(hits("aia")).toEqual([])
  })

  test("a chat staged under its phone JID is found after its LID is learned", () => {
    const { archive, staging } = setup()
    staging.stage([text(ANA, "A1", "oi", NOW - 100)])
    archive.learnPair(ANA, "123@lid")
    expect(staging.entries("123@lid").map((e) => e.i)).toEqual(["A1"])
    staging.importIds("123@lid", ["A1"])
    expect(archive.getMessage("123@lid", "A1")?.text).toBe("oi")
  })
})

describe("daily budget", () => {
  test("spending counts against today and resets the next UTC day", () => {
    let now = Date.UTC(2026, 10, 29, 23, 0)
    const budget = new DailyBudget(
      memoryDatabase(),
      { import: 10, touch: 5, transcribe: 60 },
      () => now,
    )
    budget.spend("import", 7)
    expect(budget.remaining("import")).toBe(3)
    expect(budget.remaining("touch")).toBe(5)
    budget.spend("import", 7)
    expect(budget.remaining("import")).toBe(0)
    now = Date.UTC(2026, 10, 30, 0, 1)
    expect(budget.remaining("import")).toBe(10)
  })
})

describe("history sync", () => {
  test("the initial history is staged; history someone asked for is written now", async () => {
    const { syncArchive } = await import("../src/whatsapp/sync")
    const { archive, staging } = setup()
    const listeners = new Map<string, (arg: unknown) => void>()
    const fake = {
      ev: {
        on: (event: string, listener: (arg: unknown) => void) => listeners.set(event, listener),
      },
      user: undefined,
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only `ev.on` is used
    const socket = fake as unknown as Parameters<typeof syncArchive>[0]
    syncArchive(socket, archive, { stageHistory: (messages) => staging.stage(messages) })
    const history = listeners.get("messaging-history.set")
    const batch = (syncType: number, id: string) => ({
      chats: [],
      contacts: [],
      messages: [text(ANA, id, id, NOW - 100)],
      syncType,
    })
    history?.(batch(2, "INITIAL"))
    history?.(batch(6, "ON_DEMAND"))
    expect(staging.entries(ANA).map((e) => e.i)).toEqual(["INITIAL"])
    expect(archive.getMessages({ chatJid: ANA, limit: 10 }).map((m) => m.id)).toEqual(["ON_DEMAND"])
  })
})
