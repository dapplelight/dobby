// The A/B experiment fields of the usage stats heartbeat (src/stats-schema.ts). Only fixed setting names, counts and ranges: no experiment name, arm name, arm value,
// prompt text or custom metric ever goes into the result. Custom metrics are not run here (they can be commands), only the built-in numbers are read.
import { type Config } from "./config.ts"
import { type DB } from "./db.ts"
import { armStoppedWhy } from "./experiments.ts"
import { reportData, type Report } from "./experiment-report.ts"
import { firstExperiments, jevMergeFloorExperiment, oracleCheckExperiment, sizeSignalsExperiment } from "./experiments-first.ts"
import { ARM_TICKETS, countBucket, EXPERIMENT_ENDS, EXPERIMENT_KEYS, GAPS } from "./stats-schema.ts"
import { median, range } from "./stats.ts"

type End = { name: string; how: (typeof EXPERIMENT_ENDS)[number]; arm?: string }

/** The experiment's winning arm (index) against the first arm: the promoted one, else the later arm with the best shipped rate that is above the control's. */
function winner(db: DB, r: Report, e: End): number {
  if (e.how === "promoted") return r.armNames.indexOf(e.arm ?? "")
  const shipped = r.rows.find((x) => x.metric === "shipped")
  let best = -1,
    top = 0
  r.armNames.forEach((a, i) => {
    const m = shipped?.diffs[i - 1]?.mean
    if (i > 0 && m !== undefined && Number.isFinite(m) && m > top && !armStoppedWhy(db, `${r.name}/${a}`)) [best, top] = [i, m]
  })
  return best
}

export async function experimentProps(db: DB, cfg: Config, wkMs: number): Promise<Record<string, unknown>> {
  const all = cfg.experiments ?? []
  if (!all.length) return {}
  const builtIn = new Set([...firstExperiments(cfg), jevMergeFloorExperiment(), oracleCheckExperiment(), sizeSignalsExperiment(cfg)].map((e) => e.name))
  const isBuiltIn = (name: string) => builtIn.has(name) || name.startsWith("flows-enforce-")
  const keys = new Set(all.flatMap((e) => e.arms.flatMap((a) => Object.keys(a.set ?? {}).map((k) => k.split(".")[0]))))
  const out: Record<string, unknown> = {
    experiment_keys: EXPERIMENT_KEYS.filter((k) => keys.has(k)),
    experiments: { built_in: countBucket(all.filter((e) => isBuiltIn(e.name)).length), custom: countBucket(all.filter((e) => !isBuiltIn(e.name)).length) },
  }
  // the experiment's name is in the key, and stays on this machine
  const named = (db.prepare("SELECT k, v FROM kv WHERE k LIKE 'stats:expend:%'").all() as { k: string; v: string }[]).flatMap((r) => {
    try {
      const e = JSON.parse(r.v) as End & { at: number }
      return e.at >= wkMs && EXPERIMENT_ENDS.includes(e.how) ? [{ ...e, name: r.k.slice("stats:expend:".length) }] : []
    } catch {
      return []
    }
  })
  const ends = Object.fromEntries(
    EXPERIMENT_ENDS.map((h) => [h, named.filter((e) => e.how === h).length] as const)
      .filter(([, n]) => n > 0)
      .map(([h, n]) => [h, countBucket(n)]),
  )
  if (Object.keys(ends).length) out.experiment_ends = ends
  const gaps: Record<"shipped" | "sent_back" | "cost", number[]> = { shipped: [], sent_back: [], cost: [] },
    sizes: number[] = []
  for (const e of named) {
    let r: Report
    try {
      r = await reportData(db, e.name, { ...cfg, experiments: all.map((x) => (x.name === e.name ? { ...x, metrics: [] } : x)) })
    } catch {
      continue
    }
    sizes.push(Math.min(...r.tickets))
    const i = winner(db, r, e),
      row = (m: string) => r.rows.find((x) => x.metric === m)
    if (i < 1) continue
    const ship = row("shipped")?.diffs[i - 1]?.mean,
      pass = row("first-review pass")?.diffs[i - 1]?.mean,
      cost = row("cost $"),
      c = cost?.diffs[i - 1]?.mean,
      base = cost?.arms[0]?.mean
    if (ship !== undefined && Number.isFinite(ship)) gaps.shipped.push(ship * 100)
    if (pass !== undefined && Number.isFinite(pass)) gaps.sent_back.push(pass * 100) // a first-review pass is the opposite of a send-back, so a higher pass rate = fewer sent back
    if (c !== undefined && Number.isFinite(c) && base) gaps.cost.push((-c / base) * 100) // cheaper = better
  }
  const win = Object.fromEntries((Object.keys(gaps) as (keyof typeof gaps)[]).filter((k) => gaps[k].length).map((k) => [k, range(median(gaps[k]), [0, 5, 15], [...GAPS])]))
  if (Object.keys(win).length) out.experiment_win = win
  if (sizes.length) out.experiment_tickets = range(median(sizes), [10, 20, 40], [...ARM_TICKETS])
  return out
}
