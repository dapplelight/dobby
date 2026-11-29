// Experiments, part 3 (#1800): the safety stop. Every tick (no AI, built-in metrics only) each running experiment's later arms are compared with its first arm (the control)
// on the quality metrics: first-review pass, shipped (lower is worse) and reverted (higher is worse). An arm that is expStopMargin points or more worse, once it and the control
// each have expStopAfter tickets with that number, is stopped (src/experiments.ts: no new tickets, its tickets run the control). Promoting a winner is the owner's call (`dobby experiment promote`).
import { baseConfig, type Config, type Experiment } from "./config.ts"
import { kvGet, kvSet, type DB } from "./db.ts"
import { armStoppedWhy, stopArm } from "./experiments.ts"
import { noteExpEnd } from "./stats.ts"
import { armTickets, builtins, experimentReport } from "./experiment-report.ts"

/** metric name -> which way is worse: -1 = lower is worse, 1 = higher is worse */
const QUALITY = { "first-review pass": -1, shipped: -1, reverted: 1 } as const

/** Stops every arm that is too far behind its experiment's first arm. Returns one plain-English line per arm stopped now (the owner is told with it). */
export async function stopScan(db: DB, cfg: Config = baseConfig()): Promise<string[]> {
  const out: string[] = []
  const metrics = builtins(db).filter((m) => m.name in QUALITY)
  for (const e of (cfg.experiments ?? []).filter((x) => !x.stopped)) {
    const margin = e.stopMargin ?? cfg.expStopMargin ?? 10,
      after = e.stopAfter ?? cfg.expStopAfter ?? 20
    const tickets = armTickets(db, e.name)
    const arms = e.arms.filter((a) => !armStoppedWhy(db, `${e.name}/${a.name}`))
    if (arms.length < 2 || arms[0] !== e.arms[0]) continue // the control is never stopped; with no one left to compare there is nothing to do
    const [control, ...rest] = arms
    const values = async (a: Experiment["arms"][number], m: (typeof metrics)[number]) => {
      const xs: number[] = []
      for (const t of tickets.filter((t) => t.experiment === `${e.name}/${a.name}`)) {
        const v = await m.of(t)
        if (v !== null) xs.push(v)
      }
      return xs
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
    for (const a of rest) {
      for (const m of metrics) {
        const [xs, cs] = [await values(a, m), await values(control, m)]
        if (xs.length < after || cs.length < after) continue
        const worse = Math.round((mean(cs) - mean(xs)) * -QUALITY[m.name as keyof typeof QUALITY] * 100 * 1e6) / 1e6 // points worse than the control
        if (worse < margin) continue
        const why = `${m.name} ${Math.round(mean(xs) * 100)}% against ${Math.round(mean(cs) * 100)}% for ${control.name} (${+worse.toFixed(1)} points worse; margin ${margin}, after ${after} tickets)`
        stopArm(db, `${e.name}/${a.name}`, why)
        noteExpEnd(db, e.name, "stopped_early") // a local note for the usage stats
        out.push(
          `🛑 Experiment ${e.name}: arm ${a.name} was stopped. Reason: ${why}. Its tickets now use the ${control.name} arm. Nothing was promoted. Run \`dobby experiment report ${e.name}\` for the numbers.`,
        )
        break
      }
    }
    const live = e.arms.filter((a) => !armStoppedWhy(db, `${e.name}/${a.name}`)),
      left = e.ticketsPerArm
    // ticketsPerArm reached: no new tickets join (src/experiments.ts); once every arm's tickets are all finished the owner gets the report, once
    if (
      left &&
      live.length === e.arms.length &&
      !kvGet(db, `expdone:${e.name}`) &&
      live.every((a) => tickets.filter((t) => t.experiment === `${e.name}/${a.name}` && !["backlog", "ready", "running", "approval", "fixing"].includes(t.status)).length >= left)
    ) {
      kvSet(db, `expdone:${e.name}`, new Date().toISOString())
      noteExpEnd(db, e.name, "out_of_tickets")
      out.push(
        `✅ Experiment ${e.name}: every arm has ${left} finished tickets. Nothing was promoted: \`dobby experiment promote ${e.name} <arm>\` is yours to run.\n${await experimentReport(db, e.name, cfg)}`,
      )
    }
  }
  return out
}
