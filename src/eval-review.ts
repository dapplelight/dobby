// dobby eval-review (#1737, verification 6/6): measures the PR reviewer against answer keys. Manual only: nothing in the tick calls it.
// A case is a PR head (repo, base, head) plus an answer key: the file lines of a known bug. A case with no key is a clean control: the
// reviewer should block nothing there. Each case is reviewed `runs` times (the replay: how stable the verdict is), then scored per stage:
// found = any finding on a key line, blocking = a finding that would fail the review (high or medium). Cases split into tune (adjust the
// reviewer on these) and test (held out: the honest number) by a stable hash of the id, or by the case's own `split`.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"

export type Key = { path: string; from?: number; to?: number } // from/to: the buggy lines; none = anywhere in the file
export type Case = { id: string; project: string; base: string; head: string; title?: string; key?: Key[]; split?: "tune" | "test" }
export type Hit = { path: string; line: number }
type Seen = { found: Hit[]; blocking: Hit[] } // what the reviewer said, by stage
export type Deps = { review(c: Case, run: number): Promise<Seen> }
export type Settings = { cases: number; controls: number; runs: number; testPercent: number; slack: number }
export const DEFAULTS: Settings = { cases: 20, controls: 10, runs: 2, testPercent: 50, slack: 3 }
const STAGES = ["found", "blocking"] as const
type Stage = (typeof STAGES)[number]
export type Result = { id: string; split: "tune" | "test"; bug: boolean; runs: { hit: Record<Stage, number>; total: number; blocked: boolean }[] }

export const splitOf = (c: Case, testPercent = DEFAULTS.testPercent): "tune" | "test" =>
  c.split ?? (parseInt(createHash("sha1").update(c.id).digest("hex").slice(0, 8), 16) % 100 < testPercent ? "test" : "tune")

const norm = (p: string) => p.replace(/^\.\//, "")
/** A finding sits on a key entry when the file matches and the line is inside from..to (plus `slack` lines either side). */
export const onKey = (k: Key, h: Hit, slack = DEFAULTS.slack) => norm(k.path) === norm(h.path) && (k.from === undefined || (h.line >= k.from - slack && h.line <= (k.to ?? k.from) + slack))

/** Pick the first `cases` bug cases and the first `controls` clean cases of the file, in file order. */
export function pick(all: Case[], s: Settings = DEFAULTS): Case[] {
  const bugs = all.filter((c) => c.key?.length),
    clean = all.filter((c) => !c.key?.length)
  return [...bugs.slice(0, s.cases), ...clean.slice(0, s.controls)]
}

/** Review every case `runs` times, one at a time. Results are pushed to `out` as they finish, so a stopped run (spend cap) keeps what it has. */
export async function evalReview(cases: Case[], d: Deps, s: Settings = DEFAULTS, out: Result[] = [], before?: () => void): Promise<Result[]> {
  for (const c of cases) {
    const r: Result = { id: c.id, split: splitOf(c, s.testPercent), bug: !!c.key?.length, runs: [] }
    for (let run = 0; run < s.runs; run++) {
      before?.() // throws to end the run (spend cap)
      const seen = await d.review(c, run)
      const hit = (hs: Hit[]) => (c.key ?? []).filter((k) => hs.some((h) => onKey(k, h, s.slack))).length
      r.runs.push({ hit: { found: hit(seen.found), blocking: hit(seen.blocking) }, total: c.key?.length ?? 0, blocked: seen.blocking.length > 0 })
    }
    out.push(r)
  }
  return out
}

export type Summary = { split: string; bugs: number; controls: number; recall: Record<Stage, number | null>; falseAlarm: number | null; unstable: number }
const pct = (a: number, n: number) => (n ? Math.round((100 * a) / n) : null)
/** Per split (tune, test, all): per-stage recall over key lines, the false-alarm rate on clean controls, and cases whose runs disagreed on blocking. */
export function summarize(results: Result[]): Summary[] {
  return (["tune", "test", "all"] as const).map((split) => {
    const rs = results.filter((r) => split === "all" || r.split === split),
      bugs = rs.filter((r) => r.bug),
      clean = rs.filter((r) => !r.bug)
    const runs = (x: Result[]) => x.flatMap((r) => r.runs),
      total = runs(bugs).reduce((n, r) => n + r.total, 0)
    const cr = runs(clean)
    return {
      split,
      bugs: bugs.length,
      controls: clean.length,
      recall: {
        found: pct(
          runs(bugs).reduce((n, r) => n + r.hit.found, 0),
          total,
        ),
        blocking: pct(
          runs(bugs).reduce((n, r) => n + r.hit.blocking, 0),
          total,
        ),
      },
      falseAlarm: pct(cr.filter((r) => r.blocked).length, cr.length),
      unstable: rs.filter((r) => new Set(r.runs.map((x) => x.blocked)).size > 1).length,
    }
  })
}

const show = (n: number | null) => (n === null ? "-" : `${n}%`)
export function text(results: Result[]): string {
  const head = ["split", "bugs", "controls", "recall found", "recall blocking", "false alarms", "unstable"]
  const body = summarize(results).map((s) => [s.split, String(s.bugs), String(s.controls), show(s.recall.found), show(s.recall.blocking), show(s.falseAlarm), String(s.unstable)])
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)))
  const line = (c: string[]) =>
    c
      .map((x, i) => x.padEnd(w[i]))
      .join("  ")
      .trimEnd()
  return [line(head), ...body.map(line), "", "Adjust the reviewer on tune only; test is the held-out number."].join("\n")
}

/** Save as <dir>/<stamp>.json (summary + every result) and the table beside it. Returns the json path. */
export function save(dir: string, results: Result[], now = new Date()): string {
  mkdirSync(dir, { recursive: true })
  const stamp = now.toISOString().replace(/[:.]/g, "-")
  writeFileSync(`${dir}/${stamp}.json`, JSON.stringify({ at: now.toISOString(), summary: summarize(results), results }, null, 2))
  writeFileSync(`${dir}/${stamp}.txt`, text(results) + "\n")
  return `${dir}/${stamp}.json`
}

/** The cases file: a JSON list. A bad entry is an error naming it, not a silent skip. */
export function readCases(file: string): Case[] {
  const list = JSON.parse(readFileSync(file, "utf8")) as Case[]
  if (!Array.isArray(list)) throw new Error(`${file}: expected a JSON list of cases`)
  const ids = new Set<string>()
  for (const [i, c] of list.entries()) {
    for (const f of ["id", "project", "base", "head"] as const) if (typeof c?.[f] !== "string" || !c[f]) throw new Error(`${file}: case ${i} needs "${f}"`)
    if (ids.has(c.id)) throw new Error(`${file}: duplicate case id ${c.id}`)
    ids.add(c.id)
  }
  return list
}

const git = (cwd: string, ...args: string[]) => {
  try {
    execFileSync("git", args, { cwd, stdio: "ignore" })
  } catch {}
}
/** The real reviewer (src/reviewer/local.ts, one read-only Claude call) on a detached worktree of the case's head, removed afterwards. */
/** One review's spend, for the runs table (the pacing gate and weekly numbers see it). */
export type Spent = { project: string; model: string; ok: boolean; usd: number; ms: number }
export async function realDeps(projects: Record<string, { repo: string }>, wtRoot: string, config: unknown, spent?: (s: Spent) => void): Promise<Deps> {
  const { reviewLocal, CLAUDE_ARGS } = await import("./reviewer/local.ts")
  const { blocks } = await import("./reviewer/report.ts")
  const { spawnSync } = await import("node:child_process")
  // the reviewer's own call, asked for JSON so its cost is known; the answer text is the same
  const priced = (project: string) => (prompt: string, model: string, cwd: string) => {
    const t0 = Date.now()
    const r = spawnSync("claude", ["-p", "--model", model, "--output-format", "json", ...CLAUDE_ARGS], { cwd, input: prompt, encoding: "utf8", maxBuffer: 256 << 20, timeout: 45 * 60_000 })
    let out = r.error ? String(r.error) : (r.stdout ?? ""),
      usd = 0
    try {
      const j = JSON.parse(out) as { result?: string; total_cost_usd?: number }
      out = j.result ?? ""
      usd = j.total_cost_usd ?? 0
    } catch {}
    spent?.({ project, model, ok: r.status === 0, usd, ms: Date.now() - t0 })
    return { ok: r.status === 0, out }
  }
  return {
    async review(c, run) {
      const repo = projects[c.project]?.repo
      if (!repo) throw new Error(`case ${c.id}: unknown project ${c.project}`)
      const wt = `${wtRoot}/eval-review-${c.project}-${process.pid}-${run}`
      git(repo, "worktree", "remove", "--force", wt)
      rmSync(wt, { recursive: true, force: true })
      git(repo, "worktree", "prune")
      execFileSync("git", ["worktree", "add", "--detach", wt, c.head], { cwd: repo, stdio: "ignore" })
      try {
        const r = reviewLocal({ cwd: wt, base: c.base, config, claude: priced(c.project) })
        if (r.verdict === "error") throw new Error(`case ${c.id}: ${r.markdown.slice(0, 200)}`) // not a miss: end the eval, keep the results so far
        const f = r.report?.findings ?? []
        return { found: f, blocking: f.filter((x) => blocks(x.severity)) }
      } finally {
        git(repo, "worktree", "remove", "--force", wt)
      }
    },
  }
}
