// Workers Free allows 100,000 written rows a day per account, and past that every write
// fails until 00:00 UTC, including the WhatsApp session keys. The history import and the
// background transcription spend from daily allowances well below it, so live messages,
// the heartbeat and the session always have room.
import { migrate } from "../store/migrations"
import type { SqlDatabase } from "../store/sql"

export type BudgetKind =
  // Staged history messages imported in the background.
  | "import"
  // Staged messages imported because a read, search or action needed them now.
  | "touch"
  // Seconds of audio transcribed in the background for deep chats.
  | "transcribe"

export type BudgetLimits = Readonly<Record<BudgetKind, number>>

const MIGRATIONS = [
  `CREATE TABLE free_budget (
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    used INTEGER NOT NULL,
    PRIMARY KEY (day, kind)
  ) WITHOUT ROWID`,
]

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export class DailyBudget {
  constructor(
    private readonly storage: SqlDatabase,
    readonly limits: BudgetLimits,
    private readonly now: () => number = () => Date.now(),
  ) {
    migrate(storage, "free_budget", MIGRATIONS)
  }

  used(kind: BudgetKind): number {
    const row = this.storage.sql
      .exec<{ used: number }>(
        "SELECT used FROM free_budget WHERE day = ? AND kind = ?",
        utcDay(this.now()),
        kind,
      )
      .next()
    return row.done ? 0 : row.value.used
  }

  remaining(kind: BudgetKind): number {
    return Math.max(0, this.limits[kind] - this.used(kind))
  }

  spend(kind: BudgetKind, amount: number): void {
    if (amount <= 0) return
    const day = utcDay(this.now())
    this.storage.sql.exec("DELETE FROM free_budget WHERE day <> ?", day)
    this.storage.sql.exec(
      `INSERT INTO free_budget (day, kind, used) VALUES (?, ?, ?)
       ON CONFLICT (day, kind) DO UPDATE SET used = used + excluded.used`,
      day,
      kind,
      amount,
    )
  }
}

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/**
 * About 9 rows are written per imported message (row, two indexes, full-text index,
 * chat), so the defaults spend about 50,000 rows a day at most.
 */
export function budgetFromEnv(env: {
  readonly IMPORT_PER_DAY?: string
  readonly TOUCH_PER_DAY?: string
  readonly DEEP_TRANSCRIBE_MINUTES?: string
}): BudgetLimits {
  return {
    import: positive(env.IMPORT_PER_DAY, 4000),
    touch: positive(env.TOUCH_PER_DAY, 1500),
    transcribe: positive(env.DEEP_TRANSCRIBE_MINUTES, 120) * 60,
  }
}
