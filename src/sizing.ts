// Ticket size from the ticket's words, for when Jev is unsure and nobody gave a size (config sizing.fallback "signals").
// Signals add points; the points pick a size: under mediumAt = the smallest, from largeAt = the first large size that builds as is, else the default (medium) size.
// Nothing here names a size: they come from sizes.ts. The ticket records how its size was chosen in tickets.size_by (jev | signals | given | default).
import type { DB } from "./db.ts"
import { config } from "./config.ts"
import { nearTickets } from "./jev.ts"
import { numberedParts } from "./lib.ts"
import { defaultSize, sizes, sizeNames, smallest } from "./sizes.ts"

type SizeBy = "jev" | "signals" | "given" | "default"

const FILE = /[\w-]+(?:\/[\w.-]+)+\.\w{1,5}\b|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|rb|php|css|scss|html|json|ya?ml|md|sql|sh)\b/g
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b),
    m = s.length >> 1
  return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null
}

/** Cost of each shipped ticket (its own runs) in the last 90 days; `ids` limits it to those tickets. */
function shippedCosts(db: DB, ids?: number[]): number[] {
  if (ids && !ids.length) return []
  const rows = db
    .prepare(
      `SELECT t.id, COALESCE(SUM(r.cost_usd), 0) usd FROM tickets t JOIN runs r ON r.ticket = t.id WHERE t.status='shipped' AND t.onto IS NULL AND t.updated_at >= ?${ids ? ` AND t.id IN (${ids.map(() => "?").join(",")})` : ""} GROUP BY t.id`,
    )
    .all(new Date(Date.now() - 90 * 86_400_000).toISOString(), ...(ids ?? [])) as { usd: number }[]
  return rows.map((r) => r.usd).filter((x) => x > 0)
}

/** The points and the reasons behind them. `self` = the ticket's own id when it exists already (it is not its own twin). */
function signalPoints(db: DB, project: string, title: string, doneWhen: string, self?: number): { points: number; why: string[] } {
  const why: string[] = []
  let points = 0
  const add = (n: number, w: string) => {
    points += n
    why.push(`${w} ${n >= 0 ? "+" : ""}${n}`)
  }
  const len = doneWhen.trim().length
  if (len > 1200) add(2, `done-rule ${len} chars`)
  else if (len > 500) add(1, `done-rule ${len} chars`)
  const parts = numberedParts(doneWhen)?.parts.length ?? 0
  if (parts >= 4) add(2, `${parts} numbered items`)
  else if (parts >= 2) add(1, `${parts} numbered items`)
  const files = new Set(`${title}\n${doneWhen}`.match(FILE) ?? []).size
  if (files >= 5) add(2, `${files} files named`)
  else if (files >= 2) add(1, `${files} files named`)
  const similar = nearTickets(db, project, title, 6)
    .filter((n) => n.id !== self && !n.pr)
    .map((n) => n.id)
  const mine = median(shippedCosts(db, similar)),
    all = median(shippedCosts(db))
  if (mine && all) {
    const w = `similar titles cost $${mine.toFixed(2)} (median ticket $${all.toFixed(2)})`
    if (mine >= 3 * all) add(2, w)
    else if (mine >= 1.5 * all) add(1, w)
    else if (mine <= 0.5 * all) add(-1, w)
  }
  return { points, why }
}

/** The size the ticket's words point to. Large = the first large-tier size that builds as is (a split or ask size is never chosen by signals). */
export function sizeFromSignals(db: DB, project: string, title: string, doneWhen: string, self?: number): { size: string; why: string } {
  const { points, why } = signalPoints(db, project, title, doneWhen, self)
  const c = config().sizing ?? {},
    medium = c.mediumAt ?? 1,
    large = c.largeAt ?? 4
  const big = sizes().find((s) => s.tier === "large" && s.action === "build")?.name
  const size = points >= large && big ? big : points >= medium ? defaultSize() : smallest()
  return { size, why: `${points} points${why.length ? `: ${why.join(", ")}` : ""}` }
}

/** Rows whose size is not a configured size (an old or hand-edited row): one line each, for the owner. Nothing is changed. */
export function brokenSizes(db: DB): string[] {
  const names = sizeNames()
  const rows = db.prepare(`SELECT id, project, status, size FROM tickets WHERE size IS NULL OR size NOT IN (${names.map(() => "?").join(",")}) ORDER BY id`).all(...names) as {
    id: number
    project: string
    status: string
    size: string | null
  }[]
  return rows.map((r) => `#${r.id} ${r.project} [${r.status}] size "${r.size ?? ""}": set one with dobby size ${r.id} <${names.join("|")}>`)
}
