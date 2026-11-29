// dobby eval: replay shipped tickets from the commit they were built on, in throwaway worktrees, and score each model.
// A replay passes when the project's verify command passes AND the tester accepts the diff against the ticket's DONE WHEN
// (the same two gates a real build goes through). Nothing is pushed: the worktrees are detached, local, and removed after each run.
import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import type { DB } from "./db.ts"

export type Case = { id: number; project: string; title: string; done_when: string; size: string; base: string }
export type Outcome = { id: number; project: string; model: string; verify: boolean; done: boolean | null; pass: boolean; cost: number; ms: number; note: string }
/** The steps a replay needs. The real ones (realDeps) run Claude; tests pass fakes. */
export type Deps = {
  worktree(c: Case, tag: string): string // a detached checkout of c.base, returns its path
  remove(c: Case, wt: string): void
  build(c: Case, wt: string, model: string): Promise<{ ok: boolean; cost?: number; summary?: string; reason?: string }>
  verify(c: Case, wt: string): Promise<{ ok: boolean; out: string }>
  check(c: Case, wt: string, summary: string): Promise<{ pass: boolean; reason: string; cost?: number }> // tester's verdict on the diff against DONE WHEN
}

const PR = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/
const git = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return null
  }
}

/**
 * The newest `n` shipped tickets (not fix pushes onto a PR) whose PR is findable in the repo's history. A ticket's base is the first parent of
 * the commit on the base branch that mentions "(#<pr>)" (a squash or rebase merge); one that cannot be found is listed in `skipped`, not guessed.
 */
export function shippedCases(db: DB, projects: Record<string, { repo: string; base: string }>, n: number, only?: string): { cases: Case[]; skipped: string[] } {
  const rows = db.prepare("SELECT id, project, title, done_when, size, note FROM tickets WHERE status='shipped' AND onto IS NULL ORDER BY id DESC").all() as (Omit<Case, "base"> & {
    note: string | null
  })[]
  const cases: Case[] = [],
    skipped: string[] = [],
    branch = new Map<string, string>()
  // Dobby only fetches origin/<base> and never moves the local branch, so recent merges live on the remote ref: fetch it once per repo, use it when it exists.
  const ref = (p: { repo: string; base: string }) => {
    if (!branch.has(p.repo)) {
      git(p.repo, "fetch", "-q", "origin", p.base)
      branch.set(p.repo, git(p.repo, "rev-parse", "--verify", "-q", `origin/${p.base}`) ? `origin/${p.base}` : p.base)
    }
    return branch.get(p.repo)!
  }
  for (const { note, ...t } of rows) {
    if (cases.length >= n) break
    const p = projects[t.project]
    if (!p || (only && t.project !== only)) continue
    const pr = note?.match(PR)?.[1]
    const merged = pr && git(p.repo, "log", "--first-parent", "--fixed-strings", `--grep=(#${pr})`, "-n1", "--format=%H", ref(p))
    const base = merged && git(p.repo, "rev-parse", "--verify", "-q", `${merged}^`)
    if (base) cases.push({ ...t, base })
    else skipped.push(`#${t.id}: ${pr ? `no commit for PR #${pr} on ${p.base}` : "no PR link in its note"}`)
  }
  return { cases, skipped }
}

/** Replay every case with every model, one at a time. Outcomes are pushed to `out` as they finish, so a run cut short (usage limit) still has its results. */
export async function evalRun(cases: Case[], models: string[], d: Deps, out: Outcome[] = [], hooks: { before?(): void; record?(o: Outcome): void } = {}): Promise<Outcome[]> {
  for (const c of cases)
    for (const model of models) {
      hooks.before?.() // throws to end the run (spend cap), the outcomes so far are kept in `out`
      const t0 = Date.now(),
        wt = d.worktree(c, `${out.length}`)
      const o: Outcome = { id: c.id, project: c.project, model, verify: false, done: null, pass: false, cost: 0, ms: 0, note: "" }
      try {
        const b = await d.build(c, wt, model)
        o.cost += b.cost ?? 0
        if (!b.ok) o.note = `build failed: ${b.reason ?? "error"}`
        else {
          const v = await d.verify(c, wt)
          o.verify = v.ok
          if (!v.ok) o.note = `verify failed: ${v.out.trim().split("\n").pop() ?? ""}`.slice(0, 200)
          else {
            const k = await d.check(c, wt, b.summary ?? "")
            o.cost += k.cost ?? 0
            o.done = k.pass
            o.note = k.pass ? "" : `tester: ${k.reason}`.slice(0, 200)
          }
        }
        o.pass = o.verify && o.done === true
      } finally {
        o.ms = Date.now() - t0
        out.push(o)
        hooks.record?.(o)
        d.remove(c, wt)
      }
    }
  return out
}

export type Row = { model: string; runs: number; verify: number; done: number; pass: number; cost: number; ms: number }
/** One row per model: counts, total cost, and average time per replay. Rates are shown by `text`. */
export function scoreboard(outcomes: Outcome[]): Row[] {
  const rows = new Map<string, Row>()
  for (const o of outcomes) {
    const r = rows.get(o.model) ?? rows.set(o.model, { model: o.model, runs: 0, verify: 0, done: 0, pass: 0, cost: 0, ms: 0 }).get(o.model)!
    r.runs++
    r.verify += +o.verify
    r.done += +(o.done === true)
    r.pass += +o.pass
    r.cost += o.cost
    r.ms += o.ms
  }
  return [...rows.values()].sort((a, b) => b.pass / b.runs - a.pass / a.runs || a.cost - b.cost)
}

const pct = (a: number, n: number) => `${n ? Math.round((100 * a) / n) : 0}%`
export function text(rows: Row[], skipped: string[] = []): string {
  const head = ["model", "runs", "verify", "done rule", "pass", "cost", "$/pass", "avg time"]
  const body = rows.map((r) => [
    r.model,
    String(r.runs),
    pct(r.verify, r.runs),
    pct(r.done, r.runs),
    pct(r.pass, r.runs),
    `$${r.cost.toFixed(2)}`,
    r.pass ? `$${(r.cost / r.pass).toFixed(2)}` : "-",
    `${Math.round(r.ms / r.runs / 1000)}s`,
  ])
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)))
  const line = (c: string[]) =>
    c
      .map((x, i) => x.padEnd(w[i]))
      .join("  ")
      .trimEnd()
  return [line(head), ...body.map(line), ...(skipped.length ? ["", `skipped ${skipped.length}:`, ...skipped.map((s) => `  ${s}`)] : [])].join("\n")
}

/** Save the run as <dir>/<stamp>.json (rows, every outcome, skipped) and print-ready text beside it. Returns the json path. */
export function save(dir: string, outcomes: Outcome[], skipped: string[], now = new Date()): string {
  mkdirSync(dir, { recursive: true })
  const stamp = now.toISOString().replace(/[:.]/g, "-"),
    rows = scoreboard(outcomes)
  writeFileSync(`${dir}/${stamp}.json`, JSON.stringify({ at: now.toISOString(), rows, outcomes, skipped }, null, 2))
  writeFileSync(`${dir}/${stamp}.txt`, text(rows, skipped) + "\n")
  return `${dir}/${stamp}.json`
}

/** Plain git worktrees (detached: no branch, nothing to push) and the real Claude builder and tester. */
export async function realDeps(db: DB, projects: Record<string, import("./lib.ts").Project>, wtRoot: string): Promise<Deps> {
  const { buildPrompt, checkPrompt, builderTools, BUILDER_DENY, checkerArgs, didNotStart } = await import("./graphs/ticket.ts")
  const { claude, loadRole, parseVerdict, stepSh, timeoutMs, stopError } = await import("./lib.ts")
  const { inWorktree } = await import("./merge.ts")
  const stop = (r: { ok: boolean; reason?: string | null; text?: string }) => {
    const e = stopError(r) ?? (didNotStart(r) ? new Error(`Claude did not start: ${r.reason}`.slice(0, 200)) : null)
    if (e) throw e
  } // not the model's fault: end the eval, keep the results so far
  const repo = (c: Case) => projects[c.project].repo
  return {
    worktree(c, tag) {
      const wt = `${wtRoot}/eval-${c.project}-${c.id}-${process.pid}-${tag}` // pid: two evals never share a path
      git(repo(c), "worktree", "remove", "--force", wt) // a killed run leaves its worktree behind
      rmSync(wt, { recursive: true, force: true })
      git(repo(c), "worktree", "prune")
      execFileSync("git", ["worktree", "add", "--detach", wt, c.base], { cwd: repo(c), stdio: "ignore" })
      return wt
    },
    remove(c, wt) {
      git(repo(c), "worktree", "remove", "--force", wt)
    },
    async build(c, wt, model) {
      const p = projects[c.project],
        role = loadRole("builder")
      const inst = await stepSh(p.install, wt, "install", 4000, { timeoutMs: timeoutMs("install") })
      if (!inst.ok) return { ok: false, reason: `install failed: ${inst.out.trim().split("\n").pop()}` }
      const t = { title: c.title, onto: null }
      const r = await claude(db, {
        project: c.project,
        kind: "build",
        model,
        effort: role.meta.effort,
        cwd: wt,
        prompt: buildPrompt(role.body, { rules: p.rules, id: c.id, title: c.title, doneWhen: c.done_when, verify: p.verify, retry: "", work: "" }),
        args: ["--setting-sources", "project", "--allowedTools", builderTools(t, p).join(","), "--disallowedTools", BUILDER_DENY.join(",")],
      })
      stop(r)
      return { ok: r.ok, cost: r.cost, summary: r.text.slice(0, 1500), reason: r.reason }
    },
    verify: (c, wt) => stepSh(inWorktree(projects[c.project].verify), wt, "verify", Infinity, { timeoutMs: timeoutMs("verify") }),
    async check(c, wt, summary) {
      const p = projects[c.project],
        role = loadRole("checker")
      execFileSync("git", ["add", "-A"], { cwd: wt, stdio: "ignore" })
      const diff = execFileSync("git", ["diff", "--cached", c.base], { cwd: wt, encoding: "utf8", maxBuffer: 64 << 20 }).slice(0, 200_000)
      if (!diff.trim()) return { pass: false, reason: "the build changed nothing" }
      // one tester model for every builder under test, so the scores compare builders and not testers
      const r = await claude(db, {
        project: c.project,
        kind: "check",
        model: role.meta.model_large ?? "sonnet",
        effort: role.meta.effort,
        cwd: wt,
        args: checkerArgs(c.done_when, !!p.device),
        prompt: checkPrompt(role.body, { title: c.title, doneWhen: c.done_when, verify: p.verify, baseNote: "", summary, diff }),
      })
      stop(r)
      return { ...parseVerdict(r.text), cost: r.cost }
    },
  }
}
