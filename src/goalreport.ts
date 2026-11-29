// Reports on size and goals, read from the DB only.
//   sizeScore: per size, the tickets shipped in a window, their median cost and median review rounds (the scoreboard).
//   goalLines: one line per project for the Monday brief: spend, shipped per goal, the No goal share and the rework share.
// A follow-up (a review-fix or conflict ticket that builds on a PR: tickets.onto set) is rework, never counted as shipped.
import { windowStart } from "./config.ts"
import { MERGED, type DB } from "./db.ts"
import { weekPoints } from "./savings.ts"
import { sizeNames } from "./sizes.ts"

const median = (xs: number[]) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b),
    m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const pct = (n: number, of: number) => (of ? Math.round((100 * n) / of) : 0)
export type SizeScore = { size: string; count: number; medianUsd: number | null; medianRounds: number }

/** Tickets shipped (a PR merged) since `since`, by size in the configured order: count, median cost (own runs and its follow-ups'), median follow-up rounds. A size with none is left out. */
export function sizeScore(db: DB, since: string): SizeScore[] {
  const rows = db
    .prepare(`SELECT t.id, t.size,
      COALESCE((SELECT SUM(r.cost_usd) FROM runs r WHERE r.ticket = t.id OR r.ticket IN (SELECT f.id FROM tickets f WHERE f.onto IS NOT NULL AND f.onto IN (t.branch, 'dobby/' || t.id, 'foreman/' || t.id))), 0) usd,
      (SELECT COUNT(*) FROM tickets f WHERE f.onto IS NOT NULL AND f.onto IN (t.branch, 'dobby/' || t.id, 'foreman/' || t.id)) rounds
    FROM tickets t WHERE ${MERGED} AND t.updated_at >= ?`)
    .all(since) as { size: string; usd: number; rounds: number }[]
  return sizeNames()
    .map((size) => {
      const mine = rows.filter((r) => r.size === size)
      return { size, count: mine.length, medianUsd: median(mine.map((r) => r.usd)), medianRounds: median(mine.map((r) => r.rounds)) ?? 0 }
    })
    .filter((s) => s.count)
}
/** "Per size (shipped · median cost · median rounds): S 12 · $1.00 · 0, M 40 · $0.98 · 1". */
const sizeScoreText = (xs: SizeScore[]) =>
  xs.length ? `Per size (shipped · median cost · median rounds): ${xs.map((s) => `${s.size} ${s.count} · $${(s.medianUsd ?? 0).toFixed(2)} · ${s.medianRounds}`).join(", ")}` : ""

/** One line per project that spent or shipped in the last `days` (spend as a share of the week's plan: the brief never carries money amounts): "shop: 14.2% of a week · shipped 8: Launch 5, Billing 2, No goal 1 (13%) · rework 3 of 11 (27%)". */
export function goalLines(db: DB, days = 7, now = Date.now()): string[] {
  const since = new Date(windowStart(days, now)).toISOString()
  const spend = new Map((db.prepare("SELECT project, SUM(cost_usd) usd FROM runs WHERE at >= ? GROUP BY project").all(since) as { project: string; usd: number }[]).map((r) => [r.project, r.usd ?? 0]))
  const done = db.prepare("SELECT t.project, t.onto, g.title FROM tickets t LEFT JOIN goals g ON g.id = t.goal WHERE t.status = 'shipped' AND t.dup_of IS NULL AND t.updated_at >= ?").all(since) as {
    project: string
    onto: string | null
    title: string | null
  }[]
  const projects = [...new Set([...spend.keys(), ...done.map((d) => d.project)])].sort()
  return projects.map((p) => {
    const mine = done.filter((d) => d.project === p),
      shipped = mine.filter((d) => !d.onto),
      rework = mine.length - shipped.length
    const by = new Map<string, number>()
    for (const d of shipped) by.set(d.title ? d.title.replace(/^DRAFT:\s*/, "").slice(0, 40) : "No goal", (by.get(d.title ? d.title.replace(/^DRAFT:\s*/, "").slice(0, 40) : "No goal") ?? 0) + 1)
    const none = by.get("No goal") ?? 0
    const parts = [...by].sort((a, b) => (a[0] === "No goal" ? 1 : b[0] === "No goal" ? -1 : b[1] - a[1])).map(([t, n]) => `${t} ${n}`)
    return `${p}: ${Math.round(weekPoints(spend.get(p) ?? 0) * 10) / 10}% of a week · shipped ${shipped.length}${parts.length ? `: ${parts.join(", ")}` : ""} · No goal ${pct(none, shipped.length)}% · rework ${rework} of ${mine.length} (${pct(rework, mine.length)}%)`
  })
}
