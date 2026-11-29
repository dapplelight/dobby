// Needs-you cleans itself (at most once per config needsYouCleanMinutes, default 60): a failed ticket whose PR merged or closed is declined as
// stale, and failed tickets with the same project + title + reason fold into the newest (the older ones get dup_of=t<newest>, declined).
// Each change is written to the ticket's own note and returned as a log line. The only outside call is `gh pr view`, once per PR.
import type { DB } from "./db.ts"
import { setTicket } from "./lib.ts"
import { run, type Run } from "./graphs/review.ts"

const PR = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/
const GH_TIMEOUT_MS = 30_000 // a hung or slow gh must not freeze the tick
type Row = { id: number; project: string; title: string; note: string | null }

/**
 * A failed or approval ticket whose PR is MERGED on GitHub (retry, by hand, another path) is shipped, so tickets waiting on it (depends_on) start.
 * Skipped (no lines) when off (minutes <= 0) or the last pass was under `minutes` ago. One `gh pr view` per PR named in a ticket's note, each with a GH_TIMEOUT_MS limit. Returns log lines.
 */
export function shipMerged(db: DB, minutes: number, r: Run = run, now = Date.now()): string[] {
  if (minutes <= 0) return []
  const at = Number((db.prepare("SELECT v FROM kv WHERE k='ship-merged:at'").get() as { v: string } | undefined)?.v ?? 0)
  if (now - at < minutes * 60_000) return []
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('ship-merged:at', ?)").run(String(now))
  const out: string[] = []
  const states = new Map<string, string>()
  for (const t of db.prepare("SELECT id, project, title, note FROM tickets WHERE status IN ('failed','approval') AND dup_of IS NULL ORDER BY id").all() as Row[]) {
    const m = t.note?.match(PR)
    if (!m) continue
    if (!states.has(m[0])) {
      const v = r("gh", ["pr", "view", m[2], "-R", m[1], "--json", "state", "-q", ".state"], undefined, GH_TIMEOUT_MS)
      states.set(m[0], v.ok ? v.out.trim() : "")
    }
    if (states.get(m[0]) !== "MERGED") continue
    setTicket(db, t.id, { status: "shipped", note: `Merged on GitHub after it was stuck: ${m[0]}\nWas: ${t.note}` })
    out.push(`needs-you: #${t.id} shipped, PR ${m[0]} merged`)
  }
  return out
}

/** Close stale and fold duplicates among failed tickets. Skipped (no lines) when off or last run was under `minutes` ago; returns log lines. */
export function cleanNeedsYou(db: DB, minutes: number, r: Run = run, now = Date.now()): string[] {
  if (minutes <= 0) return []
  const at = Number((db.prepare("SELECT v FROM kv WHERE k='needs-you-clean:at'").get() as { v: string } | undefined)?.v ?? 0)
  if (now - at < minutes * 60_000) return []
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('needs-you-clean:at', ?)").run(String(now))
  const out: string[] = []
  const failed = () => db.prepare("SELECT id, project, title, note FROM tickets WHERE status='failed' AND dup_of IS NULL ORDER BY id DESC").all() as Row[]
  const states = new Map<string, string>() // one gh call per PR
  for (const t of failed()) {
    const m = t.note?.match(PR)
    if (!m) continue
    if (!states.has(m[0])) {
      const v = r("gh", ["pr", "view", m[2], "-R", m[1], "--json", "state", "-q", ".state"], undefined, GH_TIMEOUT_MS)
      states.set(m[0], v.ok ? v.out.trim() : "")
    }
    const s = states.get(m[0])
    if (s !== "MERGED" && s !== "CLOSED") continue
    setTicket(db, t.id, { status: "declined", note: `closed as stale: its PR ${m[0]} is ${s.toLowerCase()}. Was: ${t.note}` })
    out.push(`needs-you: #${t.id} closed as stale, PR ${m[0]} ${s.toLowerCase()}`)
  }
  const newest = new Map<string, number>() // rows come newest first: the first of a project + title + reason is the one that stays
  for (const t of failed()) {
    const key = JSON.stringify([t.project, t.title, t.note])
    const keep = newest.get(key)
    if (keep === undefined) {
      newest.set(key, t.id)
      continue
    }
    db.prepare("UPDATE tickets SET dup_of=? WHERE id=?").run(`t${keep}`, t.id)
    setTicket(db, t.id, { status: "declined", note: `folded into #${keep}: same project, title and failure. Was: ${t.note}` })
    out.push(`needs-you: #${t.id} folded into #${keep}`)
  }
  return out
}
