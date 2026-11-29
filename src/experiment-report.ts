// Experiments, part 2 (#1799): `dobby experiment report <name>`. One number per ticket per metric, then each arm's mean with an error range and its
// difference from the first arm (the control). Built-in metrics come from runs, reviews and the ticket row; cost uses the live usage reading
// (measuredUsdPerPoint: the median $ per 1% of the week the plan reported). Custom metrics (config experiments[].metrics) are one read-only SQL or one command.
import { execFile } from "node:child_process"
import { baseConfig, type Config, type Experiment } from "./config.ts"
import { MERGED, type DB } from "./db.ts"
import { watchReport } from "./experiment-watch.ts"
import { labelsOf } from "./experiments.ts"
import { CEILING, PR_RE } from "./savings.ts"
import { measuredUsdPerPoint } from "./spend.ts"

export type Ticket = { id: number; status: string; onto: string | null; note: string | null; created_at: string; updated_at: string }
/** A per-ticket number, or null when it does not apply to that ticket (a ticket with no PR has no review rounds). */
type Value = number | null
export type Metric = { name: string; unit?: string; of: (t: Ticket) => Value | Promise<Value> }

export const Z: Record<number, number> = { 0.8: 1.2816, 0.9: 1.6449, 0.95: 1.96, 0.99: 2.5758 }

/** The built-in metrics. `perPoint` = $ per 1% of the week (live reading). Each reads one ticket's rows. */
export function builtins(db: DB, perPoint = measuredUsdPerPoint(db)): Metric[] {
  const sum = (col: string, id: number, where = "") => (db.prepare(`SELECT COALESCE(SUM(${col}),0) s FROM runs WHERE ticket=? ${where}`).get(id) as { s: number }).s
  /** The PR's review rows, oldest first: pass or fail only (a skipped, errored or running review is not a round). */
  // a fix ticket (onto = the PR's head branch: "dobby/<id>", "dobby/<id>-fresh" or a custom ticket.branch) has no PR link of its own: it takes the PR of the ticket that owns that branch
  const prOf = (t: Ticket): RegExpMatchArray | null => {
    const own = (t.note ?? "").match(PR_RE) ?? (t.onto ?? "").match(PR_RE)
    if (own || !t.onto) return own
    const id = Number(t.onto.match(/^(?:dobby|foreman)\/(\d+)/)?.[1]) || 0
    return ((db.prepare("SELECT note FROM tickets WHERE (branch=? OR id=?) AND id!=? ORDER BY id DESC").get(t.onto, id, t.id) as { note: string | null } | undefined)?.note ?? "").match(PR_RE)
  }
  const same = (repo: string, m: RegExpMatchArray) => repo === m[1] || repo.split("/")[1] === m[1].split("/")[1]
  const reviews = (t: Ticket) => {
    const m = prOf(t)
    if (!m) return []
    const rows = db.prepare("SELECT repo, verdict FROM reviews WHERE pr=? AND verdict IN ('pass','fail') ORDER BY at").all(Number(m[2])) as { repo: string; verdict: string }[]
    return rows.filter((r) => r.repo === m[1] || r.repo.split("/")[1] === m[1].split("/")[1])
  }
  const finished = (t: Ticket) => ["shipped", "declined", "failed"].includes(t.status)
  return [
    { name: "cost", unit: "% of week", of: (t) => sum("cost_usd", t.id) / perPoint },
    { name: "cost $", unit: "$", of: (t) => sum("cost_usd", t.id) },
    { name: "tokens", unit: "tokens", of: (t) => sum("COALESCE(input_tokens,0)+COALESCE(output_tokens,0)+COALESCE(cache_read,0)+COALESCE(cache_write,0)", t.id) },
    { name: "turns", of: (t) => sum("turns", t.id) },
    { name: "ceiling hits", of: (t) => (db.prepare("SELECT COUNT(*) n FROM runs WHERE ticket=? AND COALESCE(reason,'') LIKE ?").get(t.id, `${CEILING}%`) as { n: number }).n },
    {
      name: "first-review pass",
      unit: "rate",
      of: (t) => {
        const r = reviews(t)[0]
        return r ? +(r.verdict === "pass") : null
      },
    },
    { name: "review rounds", of: (t) => reviews(t).length || null },
    { name: "shipped", unit: "rate", of: (t) => (finished(t) ? +(t.status === "shipped") : null) },
    { name: "reverted", unit: "rate", of: (t) => (t.status === "shipped" ? +!!db.prepare("SELECT 1 x FROM runs WHERE ticket=? AND human='reverted' LIMIT 1").get(t.id) : null) },
    // misses (audit): the ticket's PR passed review, merged, and a different model's silent audit found a high problem (1) or not (0); no audit = no value
    {
      name: "misses (audit)",
      of: (t) => {
        const m = prOf(t)
        if (!m) return null
        const a = (db.prepare("SELECT repo, high FROM audits WHERE pr=? AND high IS NOT NULL").all(Number(m[2])) as { repo: string; high: number }[]).filter((r) => same(r.repo, m))
        return a.length ? +a.some((r) => r.high > 0) : null
      },
    },
    // post-ship bugs: tickets whose caused_by is the ticket's PR (misses.ts traceCauses, needs review.traceMisses); only a shipped ticket has a value
    {
      name: "post-ship bugs",
      of: (t) => {
        const m = prOf(t)
        if (!m || t.status !== "shipped") return null
        return (db.prepare("SELECT caused_by c FROM tickets WHERE caused_by LIKE ?").all(`%/pull/${m[2]}`) as { c: string }[]).filter((r) => {
          const c = r.c.match(PR_RE)
          return c && c[2] === m[2] && same(c[1], m)
        }).length
      },
    },
    {
      name: "time to merge",
      unit: "min",
      of: (t) =>
        (t.onto ? t.status === "shipped" : db.prepare(`SELECT 1 x FROM tickets WHERE id=? AND ${MERGED}`).get(t.id))
          ? Math.max(0, (Date.parse(t.updated_at) - Date.parse(t.created_at)) / 60_000)
          : null,
    },
  ]
}

const num = (s: unknown): Value => {
  const n = typeof s === "number" ? s : Number(String(s ?? "").trim())
  return String(s ?? "").trim() === "" || !Number.isFinite(n) ? null : n
}
const run = (cmd: string[], env: Record<string, string>, ms: number) =>
  new Promise<string>((res, rej) =>
    execFile(cmd[0], cmd.slice(1), { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, timeout: ms, maxBuffer: 1 << 16 }, (e, out) => (e ? rej(e) : res(out))),
  )

/** A custom metric of an experiment: SQL (read-only, one statement, `:ticket`) or a command (argument list, no shell, a timeout). A failure for one ticket is that ticket's null. */
export function custom(db: DB, e: Experiment, m: NonNullable<Experiment["metrics"]>[number], arm: (id: number) => string): Metric {
  if (m.sql !== undefined) {
    const st = db.prepare(m.sql)
    if (!st.readonly || !st.reader) throw new Error(`metric ${m.name}: sql must be one read-only SELECT`)
    return {
      name: m.name,
      of: (t) => {
        const r = st.get(st.source.includes(":ticket") ? { ticket: t.id } : {}) as Record<string, unknown> | undefined
        return r ? num(Object.values(r)[0]) : null
      },
    }
  }
  return {
    name: m.name,
    of: async (t) => {
      try {
        return num(await run(m.command!, { DOBBY_TICKET: String(t.id), DOBBY_EXPERIMENT: e.name, DOBBY_ARM: arm(t.id) }, (m.timeoutSec ?? 30) * 1000))
      } catch {
        return null
      }
    },
  }
}

export const stats = (xs: number[]) => {
  const n = xs.length,
    mean = n ? xs.reduce((a, b) => a + b, 0) / n : NaN
  const se = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) / n) : NaN // ponytail: normal approximation; too narrow with fewer than ~10 tickets an arm, upgrade to Student's t if that matters
  return { n, mean, se }
}
export type Cell = { n: number; mean: number | null; err: number | null }
export type Row = { metric: string; unit?: string; arms: Cell[]; diffs: { mean: number; err: number | null }[] }
export type Report = { name: string; confidence: number; stopped: boolean; armNames: string[]; tickets: number[]; rows: Row[] }

/** Every ticket assigned to an arm of the experiment, oldest first; `experiment` = "<name>/<arm>" (a ticket may also hold arms of other experiments). */
export const armTickets = (db: DB, name: string) =>
  (
    db
      .prepare("SELECT id, status, onto, note, created_at, updated_at, experiment FROM tickets WHERE experiment LIKE ? ESCAPE '\\' ORDER BY id")
      .all(`%${name.replace(/[\\%_]/g, "\\$&")}/%`) as (Ticket & { experiment: string })[]
  ).flatMap((t) =>
    labelsOf(t.experiment)
      .filter((l) => l.startsWith(`${name}/`))
      .map((l) => ({ ...t, experiment: l })),
  )

/** The numbers of an experiment. Throws when no such experiment is in the config. */
export async function reportData(db: DB, name: string, cfg: Config = baseConfig()): Promise<Report> {
  const e = (cfg.experiments ?? []).find((x) => x.name === name)
  if (!e) throw new Error(`no experiment ${name}${(cfg.experiments ?? []).length ? ` (known: ${(cfg.experiments ?? []).map((x) => x.name).join(", ")})` : ""}`)
  const z = Z[e.confidence ?? 0.95]
  const all = armTickets(db, name)
  const byArm = e.arms.map((a) => all.filter((t) => t.experiment === `${name}/${a.name}`))
  const armOf = new Map(all.map((t) => [t.id, t.experiment.slice(name.length + 1)]))
  const metrics = [...builtins(db), ...(e.metrics ?? []).map((m) => custom(db, e, m, (id) => armOf.get(id) ?? ""))]
  const rows: Row[] = []
  for (const m of metrics) {
    const st: ReturnType<typeof stats>[] = []
    for (const ts of byArm) {
      const xs: number[] = []
      for (const t of ts) {
        const v = await m.of(t)
        if (v !== null) xs.push(v)
      }
      st.push(stats(xs))
    }
    const arms = st.map((s) => ({ n: s.n, mean: s.n ? s.mean : null, err: Number.isFinite(s.se) ? z * s.se : null }))
    const diffs = st.slice(1).map((s) => ({ mean: s.mean - st[0].mean, err: Number.isFinite(s.se) && Number.isFinite(st[0].se) ? z * Math.hypot(s.se, st[0].se) : null }))
    rows.push({ metric: m.name, unit: m.unit, arms, diffs })
  }
  return { name, confidence: e.confidence ?? 0.95, stopped: !!e.stopped, armNames: e.arms.map((a) => a.name), tickets: byArm.map((t) => t.length), rows }
}

const fmt = (x: number | null) => (x === null || !Number.isFinite(x) ? "–" : String(+x.toFixed(2)))
export const cell = (mean: number | null, err: number | null, plus = false) =>
  mean === null || !Number.isFinite(mean) ? "–" : `${plus && mean > 0 ? "+" : ""}${fmt(mean)}${err === null ? "" : ` ±${fmt(err)}`}`

/** The report as plain text: tickets per arm, then one line per metric with each arm's value ± error range and each later arm's difference from the first. */
export function renderReport(r: Report): string {
  const head = ["metric", ...r.armNames.map((a, i) => `${a}${i ? "" : " (control)"}`), ...r.armNames.slice(1).map((a) => `${a} − ${r.armNames[0]}`)]
  const body = r.rows.map((x) => [
    x.unit ? `${x.metric} (${x.unit})` : x.metric,
    ...x.arms.map((c, i) => cell(c.mean, c.err) + (c.n && c.n !== r.tickets[i] ? ` (n=${c.n})` : "")),
    ...x.diffs.map((d) => cell(d.mean, d.err, true)),
  ])
  const w = head.map((_, i) => Math.max(...[head, ...body].map((row) => row[i].length)))
  const line = (row: string[]) =>
    row
      .map((c, i) => c.padEnd(w[i]))
      .join("  ")
      .trimEnd()
  return [
    `experiment ${r.name}${r.stopped ? " (stopped)" : ""}  tickets: ${r.armNames.map((a, i) => `${a} ${r.tickets[i]}`).join(", ")}`,
    `Value = mean per ticket; ±range = ${Math.round(r.confidence * 100)}% error range. Rates are 0 to 1. A difference whose range includes 0 is not a clear result.`,
    "",
    line(head),
    ...body.map(line),
  ].join("\n")
}

const REVIEW_MODEL_KEYS = /^review\.(reviewer|strictReviewer|secondReviewer|rereviewModel)$/
/**
 * "" when `dobby experiment promote <name> <arm>` may go on. An arm that changes a review model is not promoted on cost alone: both arms need "misses (audit)" numbers
 * (review.auditRate), because a cheaper reviewer that lets more bugs through costs more later. Any other arm: "".
 */
export async function reviewModelWhy(db: DB, name: string, arm: string, cfg: Config = baseConfig()): Promise<string> {
  const e = (cfg.experiments ?? []).find((x) => x.name === name),
    a = e?.arms.find((x) => x.name === arm)
  if (!e || !a || !Object.keys(a.set ?? {}).some((k) => REVIEW_MODEL_KEYS.test(k))) return ""
  const r = await reportData(db, name, cfg),
    row = r.rows.find((x) => x.metric === "misses (audit)")
  const i = r.armNames.indexOf(arm)
  if (row?.arms[0]?.n && row.arms[i]?.n) return ""
  return `Not promoted: ${arm} changes the review model, and the report has no "misses (audit)" numbers for both ${r.armNames[0]} and ${arm} yet. A cheaper reviewer that misses more bugs costs more later, so cost alone does not decide it. Let review.auditRate collect audits, then read: dobby experiment report ${name}`
}

/** `dobby experiment report <name>` */
export async function experimentReport(db: DB, name: string, cfg: Config = baseConfig()) {
  if (!(cfg.experiments ?? []).some((x) => x.name === name)) {
    const w = watchReport(db, name)
    if (w) return w
  } // a watch experiment (src/experiment-watch.ts)
  return renderReport(await reportData(db, name, cfg))
}

/**
 * `dobby doctor` row "model overrides": a project file's `size_<S>: model=<m>` that disagrees with a stopped experiment on the same scope (project and size),
 * judged by the arm that won (first-review pass clearly above the control's error range) or else the control. Warns, never fails; names the report numbers.
 * Only size models are read: a project file has no role model line.
 */
export async function modelOverrideRow(db: DB, projects: Record<string, { sizes?: Record<string, { model?: string }> }>, cfg: Config = baseConfig()) {
  const armModel = (a: Experiment["arms"][number], size: string) => ((a.set?.sizes as Config["sizes"] | undefined) ?? cfg.sizes).find((s) => s.name === size)?.model ?? "default"
  const warns: string[] = []
  for (const e of (cfg.experiments ?? []).filter((x) => x.stopped)) {
    const hits = Object.entries(projects).flatMap(([p, pr]) =>
      Object.entries(pr.sizes ?? {})
        .filter(([s, o]) => o.model && (!e.scope?.projects?.length || e.scope.projects.includes(p)) && (!e.scope?.sizes?.length || e.scope.sizes.includes(s)) && e.arms.some((a) => a.set?.sizes))
        .map(([s, o]) => ({ p, s, model: o.model! })),
    )
    if (!hits.length) continue
    const r = await reportData(db, e.name, cfg),
      row = (m: string) => r.rows.find((x) => x.metric === m)
    const pass = row("first-review pass"),
      win = r.armNames.findIndex((_, i) => i > 0 && (pass?.diffs[i - 1]?.err ?? Infinity) < (pass?.diffs[i - 1]?.mean ?? 0))
    const ref = win > 0 ? win : 0
    const nums = ["first-review pass", "cost"].map((m) => `${m} ${r.armNames.map((a, i) => `${a} ${cell(row(m)?.arms[i]?.mean ?? null, null)}`).join(" vs ")}`).join(", ")
    for (const h of hits) {
      const want = armModel(e.arms[ref], h.s)
      if (want !== h.model)
        warns.push(`${h.p}.md size_${h.s} model=${h.model} differs from ${win > 0 ? "the winning" : "the control"} arm ${r.armNames[ref]} (${want}) of stopped experiment ${e.name}: ${nums}`)
    }
  }
  return {
    name: "model overrides",
    ok: !warns.length,
    detail: warns.join("; ") || "no project file overrides a size model against a stopped experiment",
    required: false,
    ...(warns.length ? { fix: "dobby experiment report <name>, then drop the size_ line from the project file or keep it on purpose" } : {}),
  }
}
