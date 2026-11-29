// Experiments, part 4 (#1801): what the dashboard card and the Monday summary line show for each running experiment: its arms, the tickets in each
// and one headline metric (experiment.headline, default "cost") as each later arm's difference from the first arm. Built-in metrics only, no model and no command,
// so the dashboard can ask on every refresh. The full numbers stay in `dobby experiment report`.
import { baseConfig, type Config } from "./config.ts"
import type { DB } from "./db.ts"
import { armStoppedWhy, refusal } from "./experiments.ts"
import { armTickets, builtins, cell, stats, Z } from "./experiment-report.ts"

export type ExperimentCard = {
  name: string
  arms: { name: string; tickets: number; stopped: string | null }[] // stopped = why the safety stop stopped it
  headline: { metric: string; unit: string | null; diffs: { arm: string; text: string; mean: number; err: number | null }[] } | null // null: no such built-in metric, or no ticket has a number yet
}

/** One card per running experiment (not stopped, not refused). */
export function experimentCards(db: DB, cfg: Config = baseConfig()): ExperimentCard[] {
  const live = (cfg.experiments ?? []).filter((e) => !e.stopped && !refusal(e, cfg))
  if (!live.length) return []
  const metrics = builtins(db)
  return live.map((e) => {
    const all = armTickets(db, e.name),
      z = Z[e.confidence ?? 0.95]
    const byArm = e.arms.map((a) => all.filter((t) => t.experiment === `${e.name}/${a.name}`))
    const m = metrics.find((x) => x.name === (e.headline ?? "cost"))
    const st = m ? byArm.map((ts) => stats(ts.map((t) => m.of(t) as number | null).filter((v): v is number => v !== null))) : []
    const diffs = st
      .slice(1)
      .flatMap((s, i) =>
        s.n && st[0].n ? [{ arm: e.arms[i + 1].name, mean: s.mean - st[0].mean, err: Number.isFinite(s.se) && Number.isFinite(st[0].se) ? z * Math.hypot(s.se, st[0].se) : null }] : [],
      )
    return {
      name: e.name,
      arms: e.arms.map((a, i) => ({ name: a.name, tickets: byArm[i].length, stopped: armStoppedWhy(db, `${e.name}/${a.name}`) ?? null })),
      headline: m && diffs.length ? { metric: m.name, unit: m.unit ?? null, diffs: diffs.map((d) => ({ ...d, text: cell(d.mean, d.err, true) })) } : null,
    }
  })
}

/** The Monday summary line of one card, e.g. "Experiment retry: a 12 tickets, b 11 tickets; cost (% of week) b − a: -0.4 ±0.3". */
export function experimentLine(c: ExperimentCard): string {
  const arms = c.arms.map((a) => `${a.name} ${a.tickets} ticket${a.tickets === 1 ? "" : "s"}${a.stopped ? " (stopped)" : ""}`).join(", ")
  const h = c.headline
  return `Experiment ${c.name}: ${arms}; ${h ? `${h.metric}${h.unit ? ` (${h.unit})` : ""} ${h.diffs.map((d) => `${d.arm} − ${c.arms[0].name}: ${d.text}`).join(", ")}` : "no headline number yet"}`
}
