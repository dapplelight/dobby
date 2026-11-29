// `dobby usage --overspend` / dobby_read view overspend: spend above what the setup says it should be. No model call. Settings: config usageReport.*.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { baseConfig } from "./config.ts"
import type { DB } from "./db.ts"
import { loadRole } from "./lib.ts"
import { sizeOf } from "./sizes.ts"
import { ensure, price } from "./usage.ts"
import { group, rows, section, U, usd } from "./usage-drain.ts"

const ROLE: Record<string, string> = { build: "builder", check: "checker", design: "designer", review: "reviewer" }
/** The models the base config gives a run: its size's, else its role's (a role file with no such name: no expectation). */
const memo = new Map<string, string[]>() // per call: one role-file read per kind and size, not per run
const base = (kind: string, size: string | null): string[] => memo.get(`${kind}/${size}`) ?? (memo.set(`${kind}/${size}`, expected(kind, size)), memo.get(`${kind}/${size}`)!)
const expected = (kind: string, size: string | null) => {
  const m = kind === "build" && size ? baseConfig().sizes.find((s) => s.name === size)?.model : undefined
  if (m) return [m]
  try {
    const r = loadRole(ROLE[kind] ?? kind).meta
    return [r.model, r.model_large].filter(Boolean) as string[]
  } catch {
    return []
  }
}

export function overspend(db: DB, days = U().days, settings = `${homedir()}/.claude/settings.json`, now = Date.now()): string {
  ;(ensure(db), memo.clear())
  const u = U(),
    since = now - days * 86_400_000,
    iso = new Date(since).toISOString()
  const t = rows<{ id: number; size: string; status: string; usd: number; builds: number; ceil: number; rounds: number }>(
    db,
    `SELECT t.id, t.size, t.status, SUM(r.cost_usd) usd, COUNT(CASE WHEN r.kind='build' THEN 1 END) builds, COUNT(CASE WHEN r.end_reason='ceiling' THEN 1 END) ceil,
    (SELECT COUNT(*) FROM trace x WHERE x.ticket=t.id AND x.name LIKE 'review round%') rounds FROM tickets t JOIN runs r ON r.ticket=t.id WHERE t.updated_at>=? GROUP BY t.id`,
    iso,
  )
  const shipped = t.filter((x) => x.status === "shipped"),
    avg = new Map([...group(shipped, (x) => x.size)].map(([s, v]) => [s, v.reduce((n, x) => n + x.usd, 0) / v.length]))
  const odd = rows<{ ticket: number | null; kind: string; model: string; ex: string | null; usd: number; project: string; size: string | null }>(
    db,
    "SELECT r.ticket, r.kind, r.model, r.experiment ex, r.cost_usd usd, COALESCE(t.project, r.project) project, t.size FROM runs r LEFT JOIN tickets t ON t.id=r.ticket WHERE r.at>=? AND r.model IS NOT NULL AND r.cost_usd IS NOT NULL ORDER BY r.cost_usd DESC",
    iso,
  ).filter((r) => {
    const b = base(r.kind, r.size)
    return b.length && !b.some((m) => r.model.toLowerCase().includes(m.toLowerCase()))
  })
  const cause = (r: (typeof odd)[number]) =>
    r.ex
      ? `experiment arm ${r.ex}`
      : r.size && sizeOf(r.size, r.project)?.model && sizeOf(r.size, r.project)?.model !== sizeOf(r.size)?.model
        ? `project file ${r.project}.md (size_${r.size})`
        : "no experiment or project file: a role or config setting"
  let win = 0
  try {
    win = Number(JSON.parse(readFileSync(settings, "utf8")).autoCompactWindow) || 0
  } catch {}
  const over = win
    ? rows<{ session: string; model: string; n: number; usd: number }>(
        db,
        "SELECT session, model, COUNT(*) n, SUM(usd) usd FROM usage_calls WHERE at>=? AND input+write5m+write1h+read>? GROUP BY session, model ORDER BY usd DESC",
        since,
        win,
      )
    : []
  const setup = rows<{ kind: string; model: string; n: number; w: number; usd: number }>(
    db,
    "SELECT kind, COALESCE(model,'') model, COUNT(*) n, SUM(first_turn_cache_write) w, SUM(cost_usd) usd FROM runs WHERE at>=? AND turns<=? AND first_turn_cache_write IS NOT NULL GROUP BY kind, model ORDER BY usd DESC",
    iso,
    u.shortRunTurns,
  )
  return [
    `Overspend, last ${days} days`,
    section(
      `1. Shipped tickets over ${u.overspendFactor}x the average for their size`,
      shipped
        .filter((x) => x.usd > u.overspendFactor * avg.get(x.size)!)
        .sort((a, b) => b.usd - a.usd)
        .map((x) => `#${x.id} (${x.size}) ${usd(x.usd)} vs average ${usd(avg.get(x.size))}: ${x.builds} builds, ${x.rounds} review rounds, ${x.ceil} ceiling hits`),
    ),
    section(
      "2. Runs on a model other than the base config",
      odd.map((r) => `${r.ticket ? `#${r.ticket} ` : ""}${r.kind} ran ${r.model}, base ${base(r.kind, r.size).join("/")}: ${cause(r)} ${usd(r.usd)}`),
    ),
    section(
      `3. Sessions with calls past autoCompactWindow${win ? ` (${win} tokens)` : ""}`,
      win ? over.map((o) => `session ${o.session.slice(0, 8)} ${o.model}: ${o.n} calls ${usd(o.usd)}`) : ["autoCompactWindow is not set in ~/.claude/settings.json"],
    ),
    section(
      `4. Fixed setup cost of short runs (${u.shortRunTurns} turns or fewer)`,
      setup.map((s) => {
        const c = (s.w * price(s.model, s.w / s.n).in * 1.25) / 1e6
        return `${s.kind} (${s.model || "?"}): ${s.n} runs, first-turn cache write ${usd(c)} of ${usd(s.usd)} (${Math.round((100 * c) / (s.usd || 1))}%)`
      }),
    ),
    section(
      `5. Tickets with more than ${u.maxRounds} review rounds`,
      t
        .filter((x) => x.rounds > u.maxRounds)
        .sort((a, b) => b.rounds - a.rounds)
        .map((x) => `#${x.id} ${x.status}: ${x.rounds} rounds ${usd(x.usd)}`),
    ),
  ].join("\n")
}
