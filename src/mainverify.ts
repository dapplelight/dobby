// After a merge: run the project's verify once on the new base branch (one at a time per repo). Red = name the PR that broke it
// (compared with the last green merge) and file ONE fix ticket that links it. Config: merge.verifyMainAfter (default on).
import { heavy, keyedMutex, netRun, stepSh, timeoutMs, type ARun, type Out, type Project } from "./lib.ts"
import { WT, kvGet, kvSet, type DB } from "./db.ts"
import { config } from "./config.ts"
import { inWorktree } from "./merge.ts"
import { errorLine } from "./notify.ts"
import { failKey, failedByFile, failedTests, ticketBrokenOnBase } from "./graphs/ticket.ts"

const lane = keyedMutex()
type Green = { sha: string; pr: number }

/** PR numbers of the first-parent commits in `log` ("<sha>\t<subject>" lines): squash "(#12)" or merge-commit "Merge pull request #12". A commit with no number stays as its short sha. */
export const mergedPrs = (log: string): string[] =>
  log
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, ...s] = l.split("\t")
      const m = s.join("\t").match(/\(#(\d+)\)\s*$|^Merge pull request #(\d+)/)
      return m ? `#${m[1] ?? m[2]}` : sha.slice(0, 7)
    })

/** Who broke it: the one merge since the last green main, else the candidates; with no green on record, the PR just merged (a suspect, not proven). */
export const culprit = (repo: string, prs: string[], justMerged: number, last?: Green): string => {
  const link = (p: string) => (p.startsWith("#") ? `PR ${p} (https://github.com/${repo}/pull/${p.slice(1)})` : `commit ${p}`)
  if (!last) return `${link(`#${justMerged}`)}, the merge that was verified (no earlier green main on record to compare with)`
  if (prs.length === 1) return link(prs[0])
  return prs.length ? `one of ${prs.map(link).join(", ")} (merged since the last green main, PR #${last.pr})` : link(`#${justMerged}`)
}

export type MainOpts = {
  project: string
  p: Pick<Project, "repo" | "base" | "verify" | "install" | "gates">
  repo: string
  pr: number
  ticket?: number
  run?: ARun
  install?: (wt: string) => Promise<Out>
  verify?: (wt: string) => Promise<Out>
}

/** Returns a one-line outcome ("" = nothing to say). Never throws on a failed git step: it reports it. */
export function verifyMainAfterMerge(db: DB, o: MainOpts): Promise<string> {
  if (config().merge?.verifyMainAfter === false) return Promise.resolve("")
  return lane(o.p.repo, async () => {
    const { p } = o,
      r = o.run ?? netRun
    const doneKey = `mainverify:done:${o.repo}#${o.pr}`
    if (kvGet(db, doneKey)) return "" // this merge was already looked at (the sweep finds a merge the lander also reported)
    kvSet(db, doneKey, String(Date.now()))
    if (!(await r("git", ["fetch", "-q", "origin", p.base], p.repo)).ok) return `verify ${p.base} after #${o.pr}: could not fetch`
    const sha = (await r("git", ["rev-parse", `refs/remotes/origin/${p.base}`], p.repo)).out.trim()
    const greenKey = `mainverify:green:${o.project}`
    const last = JSON.parse(kvGet(db, greenKey) ?? "null") as Green | null
    if (!sha || last?.sha === sha) return ""
    const wt = `${WT}/${o.project}-mainverify`
    await r("git", ["worktree", "remove", "--force", wt], p.repo)
    if (!(await r("git", ["worktree", "add", "--detach", wt, sha], p.repo)).ok) return `verify ${p.base} after #${o.pr}: could not check it out`
    let v: Out
    try {
      const ins = await (o.install ?? ((w) => heavy(`install in ${w}`, () => stepSh(p.install, w, "install", 4000, { timeoutMs: timeoutMs("install") }))))(wt)
      v = ins.ok
        ? await (o.verify ?? ((w) => heavy(`verify in ${w}`, () => stepSh(inWorktree(p.verify), w, "verify", Infinity, { timeoutMs: timeoutMs("verify") }))))(wt)
        : { ok: false, out: `install failed: ${ins.out}` }
    } finally {
      await r("git", ["worktree", "remove", "--force", wt], p.repo)
    }
    if (v.ok) {
      kvSet(db, greenKey, JSON.stringify({ sha, pr: o.pr }))
      return `${o.project}: ${p.base} is green after #${o.pr}`
    }
    const log = last ? (await r("git", ["log", "--first-parent", "--format=%H%x09%s", `${last.sha}..${sha}`], p.repo)).out : ""
    const who = culprit(o.repo, mergedPrs(log), o.pr, last ?? undefined)
    // no runner-format test names (typecheck, a crash): the failure line stands in as the name, so the same failure never files a second ticket
    const names = failedTests(v.out)
    ticketBrokenOnBase(db, o.project, p, names.length ? names : [`verify: ${failKey(errorLine(v.out, 100)) || "failed"}`], names.length ? failedByFile(v.out) : {}, "broken", who)
    return `${o.project}: ${p.base} is red after #${o.pr}. Broken by ${who}. Fix ticket filed or updated.`
  })
}
