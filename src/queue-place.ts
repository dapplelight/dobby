// A newcomer's place in line ('3 queued for authlib, building 1 of 3, next in ~20 min') and how many builders `dobby init` suggests. No AI.
import type { DB } from "./db.ts"
import { config } from "./config.ts"

const DAY = 86_400_000
/** Days after a project is onboarded that its place in line shows (builders.progressDays, default 7; 0 = never). */
const PROGRESS_DAYS = 7

/** Typical build length in minutes: the median of the last 20 successful builds, or null with no history. */
function buildMinutes(db: DB): number | null {
  const xs = (db.prepare("SELECT duration_ms d FROM runs WHERE kind='build' AND ok=1 AND duration_ms>0 ORDER BY id DESC LIMIT 20").all() as { d: number }[]).map((r) => r.d).sort((a, b) => a - b)
  return xs.length ? Math.max(1, Math.round(xs[Math.floor(xs.length / 2)] / 60_000)) : null
}

/** One line per project onboarded in the last builders.progressDays (or not onboarded yet) that has tickets running or ready. */
export function queuePlace(db: DB, now = Date.now(), project?: string): string[] {
  const days = config().builders?.progressDays ?? PROGRESS_DAYS
  if (days <= 0) return []
  const open = db
    .prepare(
      `SELECT project, SUM(status='running') run, SUM(status='ready') ready, MIN(created_at) since FROM tickets WHERE status IN ('running','ready') AND dup_of IS NULL AND onto IS NULL${project ? " AND project=?" : ""} GROUP BY project ORDER BY project`,
    )
    .all(...(project ? [project] : [])) as { project: string; run: number; ready: number; since: string }[]
  const mins = buildMinutes(db)
  const out: string[] = []
  for (const o of open) {
    const at = (db.prepare("SELECT v FROM kv WHERE k=?").get(`onboarded:${o.project}`) as { v: string } | undefined)?.v
    if (at && !(now - Date.parse(at) < days * DAY)) continue // onboarded longer ago: its queue is the usual one
    const n = o.run + o.ready
    const done = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE project=? AND status='shipped' AND dup_of IS NULL AND onto IS NULL AND updated_at>=?").get(o.project, o.since) as { n: number }).n
    const building = o.run ? `building ${o.run > 1 ? `${done + 1}-${done + o.run}` : done + 1} of ${done + n}` : "waiting for a builder"
    out.push(`${n} queued for ${o.project}, ${building}${o.ready && o.run && mins ? `, next in ~${mins} min` : ""}`)
  }
  return out
}

/** Builders to suggest from this machine's memory (about 4 GB each) and the plan (pro 2, max 4, max20 8; none on an API key or an unknown plan). */
export function suggestWorkers(ramGb: number, planUsd?: number, apiKey = false): { n: number; why: string } {
  const byRam = Math.min(8, Math.max(1, Math.floor(ramGb / 4)))
  const byPlan = apiKey || !planUsd ? 8 : planUsd <= 20 ? 2 : planUsd <= 100 ? 4 : 8
  const n = Math.min(byRam, byPlan)
  return { n, why: `${Math.round(ramGb)} GB memory${n === byPlan && byPlan < byRam ? `, ${apiKey ? "API key" : `your $${planUsd} plan`}` : ""}` }
}
