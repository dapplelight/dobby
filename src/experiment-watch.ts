// Experiments, watch kind (#2524): before/after monitoring of ONE config change, no arms. `dobby experiment watch <name> --keys <k,...> --metrics <m,...> [--days N]`
// backs up the private config, records the last N days of each metric as the baseline and then saves one row of metrics per finished day (the tick, or any report, catches up).
// The state is one kv row (watch:<name>), so arm experiments, the dashboard card and the usage stats never see it. Days are UTC dates, like runs.at.
// ponytail: UTC days, not the configured timezone; upgrade to the config timezone if a day boundary at the wrong hour matters.
import { copyFileSync, existsSync, writeFileSync } from "node:fs"
import { baseConfig, privatePath } from "./config.ts"
import { ConfigError, resolve, writeAtomic, readPrivate, setAt, unsetAt, valueAt } from "./config-edit.ts"
import { kvGet, kvSet, type DB } from "./db.ts"
import { cell } from "./experiment-report.ts"
import { measuredUsdPerPoint } from "./spend.ts"

const KEY = "watch:"
const DAY = 86_400_000
type Day = string // YYYY-MM-DD, UTC
type Values = Record<string, number | null>
export type Watch = {
  name: string
  keys: string[]
  metrics: string[]
  days: number
  start: Day
  file: string
  backup: string
  baseline: { day: Day; values: Values }[]
  rows: { day: Day; values: Values }[]
  decision?: "kept" | "rolled back"
}

const day = (d: Date): Day => d.toISOString().slice(0, 10)
const plus = (d: Day, n: number): Day => day(new Date(Date.parse(d) + n * DAY))
const mean = (xs: (number | null)[]) => {
  const v = xs.filter((x): x is number => x !== null)
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null
}

/** The metrics a watch may follow. dir = the way that is better: -1 lower, 1 higher, 0 neither (never flagged). A day with no runs at all has no value for a run-based metric. */
type Def = { unit?: string; dir: -1 | 0 | 1; of: (db: DB, from: string, to: string, perPoint: number) => number | null }
type RunRow = { kind: string; cost_usd: number | null; credit: number | null }
const runRows = (db: DB, a: string, b: string) => db.prepare("SELECT kind, cost_usd, credit FROM runs WHERE at>=? AND at<?").all(a, b) as RunRow[]
const fromRuns =
  (f: (rows: RunRow[], perPoint: number) => number): Def["of"] =>
  (db, a, b, p) => {
    const r = runRows(db, a, b)
    return r.length ? f(r, p) : null
  }
const usd = (r: RunRow[]) => r.reduce((s, x) => s + (x.cost_usd ?? 0), 0)
const kindCount = (k: string) => fromRuns((r) => r.filter((x) => x.kind === k).length)
/** The day's pass or fail reviews with their place in their PR: 0 = the PR's first review. */
const reviewsOf = (db: DB, a: string, b: string) =>
  db
    .prepare(
      "SELECT verdict, (SELECT COUNT(*) FROM reviews x WHERE x.repo=r.repo AND x.pr=r.pr AND x.verdict IN ('pass','fail') AND x.at<r.at) n FROM reviews r WHERE r.verdict IN ('pass','fail') AND r.at>=? AND r.at<?",
    )
    .all(a, b) as { verdict: string; n: number }[]
export const WATCH_METRICS: Record<string, Def> = {
  "plan-usage": { unit: "% of week", dir: -1, of: fromRuns((r, p) => usd(r.filter((x) => !x.credit)) / p) },
  "api-credit": { unit: "$", dir: -1, of: fromRuns((r) => usd(r.filter((x) => x.credit))) },
  cost: { unit: "$", dir: -1, of: fromRuns((r) => usd(r)) },
  "runs-build": { dir: 1, of: kindCount("build") },
  "runs-fix": { dir: -1, of: kindCount("fix") },
  "runs-review": { dir: 0, of: kindCount("review") },
  "runs-check": { dir: 0, of: kindCount("check") },
  "first-review-pass": {
    unit: "rate",
    dir: 1,
    of: (db, a, b) =>
      mean(
        reviewsOf(db, a, b)
          .filter((x) => x.n === 0)
          .map((x) => +(x.verdict === "pass")),
      ),
  },
  "fix-rounds": {
    dir: -1,
    of: (db, a, b) => {
      const r = reviewsOf(db, a, b)
      return r.length ? r.filter((x) => x.n > 0).length : null
    },
  }, // reviews after a PR's first: one per fix round
}

const valuesOf = (db: DB, w: { metrics: string[] }, d: Day): Values => {
  const from = `${d}T00:00:00.000Z`,
    to = `${plus(d, 1)}T00:00:00.000Z`,
    p = measuredUsdPerPoint(db)
  return Object.fromEntries(w.metrics.map((m) => [m, WATCH_METRICS[m].of(db, from, to, p)]))
}

const settings = () => ({ days: baseConfig().watchExperiment?.days ?? 7, threshold: baseConfig().watchExperiment?.threshold ?? 10 })
const file = (f?: string) => f ?? (process.env.NODE_TEST_CONTEXT && !process.env.DOBBY_CONFIG ? "" : privatePath())
const load = (db: DB, name: string): Watch | null => {
  const v = kvGet(db, KEY + name)
  return v ? (JSON.parse(v) as Watch) : null
}
const save = (db: DB, w: Watch) => kvSet(db, KEY + w.name, JSON.stringify(w))
const all = (db: DB) => (db.prepare("SELECT v FROM kv WHERE k LIKE 'watch:%' ORDER BY k").all() as { v: string }[]).map((r) => JSON.parse(r.v) as Watch)
const decideBy = (w: Watch) => plus(w.start, w.days)

/** Saves a row for every finished day since the start (at most `days` rows), up to yesterday. A decided watch stays as it is. */
export function catchUp(db: DB, w: Watch, now = new Date()): Watch {
  if (w.decision) return w
  const today = day(now)
  let d = plus(w.rows.at(-1)?.day ?? w.start, 1),
    changed = false
  while (d < today && w.rows.length < w.days) {
    w.rows.push({ day: d, values: valuesOf(db, w, d) })
    d = plus(d, 1)
    changed = true
  }
  if (changed) save(db, w)
  return w
}
/** The tick: the daily snapshot of every running watch. Returns nothing to say. */
export function watchScan(db: DB, now = new Date()) {
  for (const w of all(db)) catchUp(db, w, now)
}

/** `dobby experiment watch <name> --keys <k,...> --metrics <m,...> [--days N]`. Returns the lines to show. */
export function startWatch(db: DB, name: string, o: { keys?: string[]; metrics?: string[]; days?: number; file?: string; now?: Date } = {}): string {
  const usage = "usage: dobby experiment watch <name> --keys <k,...> --metrics <m,...> [--days N]"
  const keys = o.keys ?? [],
    metrics = o.metrics ?? []
  const dflt = o.days === undefined,
    days = o.days ?? settings().days
  if (!/^[\w-]{1,40}$/.test(name) || !keys.length || !metrics.length || !Number.isInteger(days) || days < 2 || days > 90) throw new ConfigError(usage)
  if (load(db, name) || (baseConfig().experiments ?? []).some((e) => e.name === name)) throw new ConfigError(`an experiment called ${name} already exists`)
  const bad = metrics.find((m) => !WATCH_METRICS[m])
  if (bad) throw new ConfigError(`unknown metric ${bad} (known: ${Object.keys(WATCH_METRICS).join(", ")})`)
  const badKey = keys.find((k) => "error" in resolve(k))
  if (badKey) throw new ConfigError(`unknown config key ${badKey}`)
  const f = file(o.file)
  if (!f) throw new ConfigError("Under tests a config file has to be named (DOBBY_CONFIG); the owner's real one is never written.")
  readPrivate(f) // refuses a file that is not a JSON object before anything is copied
  const now = o.now ?? new Date(),
    start = day(now)
  const backup = `${f}.bak-${now.toISOString().replace(/[:.]/g, "-")}`
  if (existsSync(f)) copyFileSync(f, backup)
  else writeFileSync(backup, "{}\n", { mode: 0o600 }) // no file yet: rolling back restores "no settings"
  const w: Watch = { name, keys, metrics, days, start, file: f, backup, baseline: [], rows: [] }
  for (let i = days; i >= 1; i--) w.baseline.push({ day: plus(start, -i), values: valuesOf(db, w, plus(start, -i)) })
  save(db, w)
  const empty = metrics.filter((m) => mean(w.baseline.map((b) => b.values[m])) === null)
  return [
    `experiment ${name} watching: keys ${keys.join(", ")}, metrics ${metrics.join(", ")}, ${days} days${dflt ? " (default)" : ""}. Baseline saved (last ${days} days). Config backup ${backup}. Decide by ${decideBy(w)}: dobby experiment report ${name}`,
    ...empty.map((m) => `baseline for ${m} has no numbers yet: its before column will show –`),
  ].join("\n")
}

const label = (m: string) => (WATCH_METRICS[m].unit ? `${m} (${WATCH_METRICS[m].unit})` : m)
/** `dobby experiment report <name>` for a watch, or null when there is no such watch. */
export function watchReport(db: DB, name: string, o: { now?: Date } = {}): string | null {
  const w0 = load(db, name)
  if (!w0) return null
  const now = o.now ?? new Date(),
    w = catchUp(db, w0, now),
    th = settings().threshold
  const ready = day(now) >= decideBy(w),
    range = (xs: { day: Day }[]) => (xs.length ? `${xs[0].day}–${xs.at(-1)!.day}` : "–")
  const head = ["metric", "before", "after", "change", ""]
  const body = w.metrics.map((m) => {
    const before = mean(w.baseline.map((b) => b.values[m])),
      after = mean(w.rows.map((r) => r.values[m]))
    const delta = before !== null && after !== null ? after - before : null,
      dir = WATCH_METRICS[m].dir
    const pct = delta === null ? 0 : before === 0 ? (delta === 0 ? 0 : Infinity) : (Math.abs(delta) / Math.abs(before!)) * 100
    const worse = delta !== null && dir !== 0 && (dir < 0 ? delta > 0 : delta < 0) && pct > th
    return [label(m), cell(before, null), cell(after, null), cell(delta, null, true), worse ? "⚠ worse" : ""]
  })
  const wd = head.map((_, i) => Math.max(...[head, ...body].map((r) => r[i].length)))
  const line = (r: string[]) =>
    r
      .map((c, i) => c.padEnd(wd[i]))
      .join("  ")
      .trimEnd()
  return [
    `experiment ${name} (watch)  before: ${range(w.baseline)}  after: ${range(w.rows)} (${w.rows.length} days so far)`,
    `Value = daily mean; worse = moved the wrong way by more than ${th}%.`,
    "",
    line(head),
    ...body.map(line),
    ...(w.rows.length ? [] : ["", "no daily snapshot yet: the first is saved within a day"]),
    "",
    w.decision
      ? `Decided: ${w.decision}.`
      : ready
        ? `Keep: dobby experiment keep ${name}   Roll back: dobby experiment rollback ${name} (restores ${w.backup})`
        : `Not ready: decide on ${decideBy(w)}. Numbers so far are partial.`,
  ].join("\n")
}

/** `dobby experiment keep|rollback <name>`. Rollback puts only the watched keys back to their value in the start backup (other settings changed since stay), after backing up the current file. */
export function decideWatch(db: DB, name: string, how: "kept" | "rolled back"): string {
  const w = load(db, name)
  if (!w) throw new ConfigError(`no watch experiment ${name}`)
  if (w.decision) return `experiment ${name} already ${w.decision}.`
  let saved = ""
  if (how === "rolled back") {
    if (!existsSync(w.backup)) throw new ConfigError(`backup ${w.backup} is gone: nothing restored`)
    const old = readPrivate(w.backup),
      cur = readPrivate(w.file)
    if (existsSync(w.file)) {
      saved = `${w.file}.bak-rollback-${new Date().toISOString().replace(/[:.]/g, "-")}`
      copyFileSync(w.file, saved)
    } // so the settings changed since can still be found
    for (const k of w.keys) {
      const p = k.split("."),
        v = valueAt(old, p)
      if (v === undefined) unsetAt(cur, p)
      else setAt(cur, p, structuredClone(v))
    }
    writeAtomic(w.file, cur)
  }
  save(db, { ...w, decision: how })
  return how === "kept"
    ? `experiment ${name} kept: config unchanged.`
    : `experiment ${name} rolled back: ${w.keys.join(", ")} in ${w.file} restored from ${w.backup}; other settings left as they are${saved ? ` (file before rollback saved as ${saved})` : ""}.`
}

/** The watch rows of `dobby experiment list`. */
export function watchRows(db: DB, now = new Date()): string[] {
  return all(db).map((w) => {
    if (w.decision) return `${w.name}  ${w.decision}`
    const ready = day(now) >= decideBy(w),
      d = Math.min(w.days, Math.max(1, Math.round((Date.parse(day(now)) - Date.parse(w.start)) / DAY) + 1))
    return `${w.name}  ${ready ? "ready to decide" : "watching"} (kind watch)  day ${d} of ${w.days}  keys: ${w.keys.join("|")}`
  })
}
