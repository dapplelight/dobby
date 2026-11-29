// GET /api/spend: where the week's plan went, from the runs' cost, the stored plan readings and the live limits.
// Pure over a (read-only) DB handle, the clock and the limits it is given; nothing here writes or calls out.
import { usdPerPointFor } from "./savings.ts"
import { MERGED, repoProjects, runProject, type DB } from "./db.ts"
import { planSinceMs, windowStart } from "./config.ts"

const DAY = 86_400_000,
  WEEK = 7 * DAY
const q = <T>(db: DB, sql: string, ...a: unknown[]) => {
  try {
    return db.prepare(sql).all(...a) as T[]
  } catch {
    return [] as T[]
  }
}

/** Run kinds by the team member they belong to. Anything not listed counts under Other roles (Engineering Manager, Product Manager, Chief of staff, Designer, Coach). */
export const BUILDER_KINDS = ["build", "fix"]
export const REVIEW_KINDS = ["review", "review-chat", "review-resolve"]
export const QA_KINDS = ["check", "test", "smoke", "launch-check"]
/** Planning runs belong to no one project: they are one "Planning" row. */
export const PLANNING_KINDS = ["lead", "lead-week", "pm", "area-pm", "brainstorm", "coach", "coach-skills", "scout", "cos", "program", "onboard", "explain"]
export const roleOf = (kind: string) => (BUILDER_KINDS.includes(kind) ? "Builder" : REVIEW_KINDS.includes(kind) ? "Reviewer" : QA_KINDS.includes(kind) ? "Tester" : "Other roles")
export const ROLES = ["Builder", "Reviewer", "Tester", "Other roles"] as const

export type Limits = { five: { used: number; resetsAt: number | null }; week: { used: number; cap: number; resetsAt: number } } | { state: "unknown" } | null | undefined
export type Billing = { mode?: "plan" | "apiKey"; dailyUsd?: number; weeklyUsd?: number } | undefined
export type SpendRow = { name: string; pct: number; usd: number; merged: number | null; perMerged: number | null; count: number | null; countWord: string }
export type PastWeek = { start: number; landed: number | null; usd: number; series: { t: number; pct: number }[] }

/** Dollars per 1% of the week: the median of the last 50 measured steps (usage.ts poll stores one at each +1% of the plan), else the configured rate (ticketBudget.usdPerWeekPoint). */
export const measuredUsdPerPoint = (db: DB, since = planSinceMs()) => usdPerPointFor(db, since)

/**
 * The week every "share of the week" counts in, and how much of it Dobby's runs took: the plan's week (its reset minus 7 days), or the last 7 days
 * on an API key or before Claude has reported a week. Usage's rows and the Team screen both read their percentages from this, so they agree.
 */
export function weekShare(db: DB, now: number, limits: Limits, billing: Billing = undefined) {
  const apiKey = billing?.mode === "apiKey"
  const week = limits && "week" in limits ? limits.week : null
  const weeklyUsd = billing?.weeklyUsd ?? (billing?.dailyUsd ?? 20) * 7
  const from = !apiKey && week ? week.resetsAt - WEEK : windowStart(7, now) // the plan week, else the same 7 calendar days as every page
  // a run recorded under its repo's name (dobby-private) or with a ticket belongs to that ticket's or that repo's project
  const map = repoProjects(db)
  const runs = q<{ project: string; tp: string | null; kind: string; ticket: number | null; cost_usd: number }>(
    db,
    "SELECT r.project, t.project tp, r.kind, r.ticket, r.cost_usd FROM runs r LEFT JOIN tickets t ON t.id = r.ticket WHERE r.at>=? AND r.cost_usd>0 AND (r.credit IS NULL OR ?)",
    new Date(from).toISOString(),
    apiKey ? 1 : 0,
  ) // on a plan, runs billed to the API credits never moved the plan's week
    .map((r) => ({ ...r, project: runProject(map, r) }))
  const total = runs.reduce((a, r) => a + r.cost_usd, 0)
  const used = apiKey ? Math.round((100 * total) / weeklyUsd) : (week?.used ?? 0)
  // On a plan the week also holds your own Claude use: Dobby's part is its runs' dollars at the measured rate, never more than was used.
  // Before Claude reports a week there is no "used" to cap it with: Dobby's part is the measured rate alone (an estimate, shown as dollars).
  const points = total / measuredUsdPerPoint(db)
  const dobbyPct = apiKey ? used : week ? Math.min(used, Math.round(points)) : Math.round(points * 10) / 10
  /** Several rows' shares to a tenth of a percent that add up to exactly Dobby's part (largest remainder). */
  const pctsOf = (usds: number[]) => shares(usds, dobbyPct * 10).map((x) => x / 10)
  return { apiKey, week, weeklyUsd, from, known: apiKey || !!week, runs, total, used, dobbyPct, pctsOf }
}

/** Whole-number shares that add up to exactly `total` (largest remainder), in the order given. */
export function shares(parts: number[], total: number): number[] {
  const sum = parts.reduce((a, b) => a + b, 0)
  if (sum <= 0 || total <= 0) return parts.map(() => 0)
  const raw = parts.map((p) => (p / sum) * total),
    out = raw.map(Math.floor)
  let left = Math.round(total) - out.reduce((a, b) => a + b, 0)
  for (const i of raw
    .map((r, i) => [r - Math.floor(r), i] as const)
    .sort((a, b) => b[0] - a[0])
    .map((x) => x[1])) {
    if (left-- <= 0) break
    out[i]++
  }
  return out
}

/** The stored readings that fall in the week that ended at `resetsAt` (reset times drift by seconds, so match to the nearest week). */
function weekReadings(db: DB, resetsAt: number) {
  const rows = q<{ at: number; week: number; week_reset: number }>(
    db,
    "SELECT at, week, week_reset FROM usage_ticks WHERE week_reset BETWEEN ? AND ? ORDER BY at",
    resetsAt - WEEK / 2,
    resetsAt + WEEK / 2,
  )
  // a week only goes up: a stray low reading (a 0 from a failed read) would draw the line dropping to 0 halfway across
  let top = 0
  return rows.map((r) => ({ t: r.at, pct: (top = Math.max(top, r.week)) }))
}
const thin = <T>(xs: T[], max = 40) => {
  const step = Math.ceil(xs.length / max) || 1
  return xs.filter((_, i) => i % step === 0 || i === xs.length - 1)
}

export function spendPage(db: DB, now: number, limits: Limits, billing: Billing = undefined) {
  // Plan: the window is the plan's week (its reset minus 7 days). API key, or no week reported yet: the last 7 days, so who used it still shows.
  const { apiKey, week, weeklyUsd, from, known, runs, total, used, dobbyPct, pctsOf } = weekShare(db, now, limits, billing)
  const five = limits && "five" in limits ? limits.five : null
  const shipped = q<{ project: string }>(db, `SELECT project FROM tickets WHERE ${MERGED} AND updated_at>=?`, new Date(from).toISOString())
  // pull requests reviewed, not review rounds: the unit the Reviews page counts in
  const reviewsN = q<{ n: number }>(db, "SELECT count(DISTINCT repo || '#' || pr) n FROM reviews WHERE at>=? AND verdict IN ('pass','fail')", new Date(from).toISOString())[0]?.n ?? 0

  // Each row's share of what was used: the usd split, scaled so the rows add up to the week's used % (API key: to the dollars).
  type G = { usd: number; tickets: Set<number>; runs: number }
  const group = (key: (r: (typeof runs)[number]) => string) => {
    const m = new Map<string, G>()
    for (const r of runs) {
      const g = m.get(key(r)) ?? m.set(key(r), { usd: 0, tickets: new Set(), runs: 0 }).get(key(r))!
      g.usd += r.cost_usd
      g.runs++
      if (r.ticket) g.tickets.add(r.ticket)
    }
    return m
  }
  // The rest of the week is its own row, so Spend no longer says one project "took most of it" when you did (UAT 3 Nov: 77% shown for one project, 6% real).
  const outside = (): SpendRow[] =>
    apiKey || used - dobbyPct < 1 ? [] : [{ name: "Outside Dobby", pct: used - dobbyPct, usd: 0, merged: null, perMerged: null, count: null, countWord: "your own Claude use" }]
  const rows = (groups: Map<string, G>, order: readonly string[] | undefined, more: (name: string, g: G, pct: number) => Partial<SpendRow>): SpendRow[] => {
    const names = order ? order.filter((n) => groups.has(n)) : [...groups.keys()].sort((a, b) => groups.get(b)!.usd - groups.get(a)!.usd)
    const pcts = apiKey ? names.map((n) => Math.round((100 * groups.get(n)!.usd) / (weeklyUsd || 1))) : pctsOf(names.map((n) => groups.get(n)!.usd))
    return names.map((name, i) => ({
      name,
      pct: pcts[i],
      usd: Math.round(groups.get(name)!.usd * 100) / 100,
      merged: null,
      perMerged: null,
      count: null,
      countWord: "",
      ...more(name, groups.get(name)!, pcts[i]),
    }))
  }
  const byProject = group((r) => (PLANNING_KINDS.includes(r.kind) ? "Planning" : r.project))
  const byRole = group((r) => roleOf(r.kind))
  const projects = rows(byProject, undefined, (name, g, pct) => {
    if (name === "Planning") return { countWord: "planning runs" }
    const merged = shipped.filter((s) => s.project === name).length
    // per merge to the hundredth: dollars on a key or before a week is reported (the unit the row shows), else percent of the plan
    // the row's own dollars (planning runs are their own row), as "Per merge" under What it bought counts them
    return { merged, perMerged: merged ? Math.round(((known && !apiKey ? pct : g.usd) / merged) * 100) / 100 : null, countWord: `${merged} merged${known && !apiKey ? " this plan week" : ""}` } // Per merge below counts 7 days
  }).concat(outside())
  const roles = rows(byRole, ROLES, (name, g) => {
    const [n, word] = name === "Builder" ? [g.tickets.size, "ticket"] : name === "Reviewer" ? [reviewsN, "pull request"] : name === "Tester" ? [g.runs, "run"] : [0, ""]
    return { count: word ? n : null, countWord: word ? `${n} ${word}${n === 1 ? "" : "s"}` : "" }
  }).concat(outside())

  // Past weeks: where each of the last 8 landed, from the stored readings; a week with none says so (null), never 0.
  const cap = week?.cap ?? null
  const past: PastWeek[] = []
  const anchor = week?.resetsAt ?? q<{ w: number }>(db, "SELECT max(week_reset) w FROM usage_ticks")[0]?.w ?? null
  const firstRun = apiKey ? (q<{ f: string | null }>(db, "SELECT min(at) f FROM runs")[0]?.f ?? null) : null // a key week before the first run is not "unused budget"
  for (let i = 1; i <= 8; i++) {
    const end = apiKey ? windowStart(7, now) - (i - 1) * WEEK : anchor === null ? null : anchor - i * WEEK // a key's weeks: the 7-day windows before this one
    if (end === null) {
      past.push({ start: windowStart(7, now) - i * WEEK, landed: null, usd: 0, series: [] })
      continue
    }
    const usd = q<{ s: number }>(db, "SELECT COALESCE(SUM(cost_usd),0) s FROM runs WHERE at>=? AND at<?", new Date(end - WEEK).toISOString(), new Date(end).toISOString())[0]?.s ?? 0
    const series = apiKey ? [] : weekReadings(db, end)
    const landed = apiKey ? (firstRun === null || new Date(end).toISOString() <= firstRun ? null : Math.round((100 * usd) / weeklyUsd)) : series.length ? Math.max(...series.map((p) => p.pct)) : null
    past.push({ start: end - WEEK, landed, usd: Math.round(usd * 100) / 100, series: thin(series) })
  }
  // Unused plan: what the last 4 weeks left under the cap, counted only for weeks that have a reading, as a share of one week.
  const last4 = past.slice(0, 4).filter((p) => p.landed !== null)
  const capPct = apiKey ? 100 : cap
  // the average week's unused share (a sum over four weeks read as "57% unused" when it was about 14% a week)
  const unused =
    capPct === null
      ? null
      : {
          pct: last4.length ? Math.round(last4.reduce((a, p) => a + Math.max(0, capPct - p.landed!), 0) / last4.length) : 0,
          weeks: last4.length,
          usd: apiKey ? Math.round(last4.reduce((a, p) => a + Math.max(0, weeklyUsd - p.usd), 0) * 100) / 100 : null,
        }

  const fiveSeries =
    five && five.resetsAt
      ? thin(
          q<{ at: number; five: number }>(db, "SELECT at, five FROM usage_ticks WHERE five_reset BETWEEN ? AND ? ORDER BY at", five.resetsAt - 600_000, five.resetsAt + 600_000).map((r) => ({
            t: r.at,
            pct: r.five,
          })),
        )
      : []
  const today = apiKey ? Math.round(100 * (q<{ s: number }>(db, "SELECT COALESCE(SUM(cost_usd),0) s FROM runs WHERE at>=?", new Date(windowStart(1, now)).toISOString())[0]?.s ?? 0)) / 100 : null // since 00:00 in the configured zone
  return {
    at: now,
    mode: apiKey ? ("apiKey" as const) : ("plan" as const),
    used,
    cap: apiKey ? 100 : cap,
    startsAt: from,
    resetsAt: week?.resetsAt ?? null,
    five: five ? { used: five.used, resetsAt: five.resetsAt, series: fiveSeries } : null,
    top: projects.find((p) => p.name !== "Planning")?.name ?? null,
    projects,
    roles,
    past,
    unused,
    api: apiKey ? { spentUsd: Math.round(total * 100) / 100, weeklyUsd, weeklySet: billing?.weeklyUsd !== undefined, dailyUsd: billing?.dailyUsd ?? 20, todayUsd: today } : null,
  }
}
export type SpendPage = ReturnType<typeof spendPage>
