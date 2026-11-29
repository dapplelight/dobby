// The one way Dobby merges a pull request, shared by the ticket graph's ship step and the review graph's automerge
// (a passed re-review after an auto-fix): checks green -> squash merge of the reviewed head (main moved: rebase once,
// re-verify, checks again, retry once) -> GitHub says MERGED. Only then may the caller deploy.
// gh and git get argument arrays only; `r` is stubbed in tests.
import { keyedMutex, type ARun, type Out } from "./lib.ts"
import { clip, redact } from "./notify.ts"
import { config } from "./config.ts"
import { LOCKFILE, mergeBase, type Judgement, type Plan } from "./conflicts.ts"
import { kvGet, kvSet, WT_ROOTS, type DB } from "./db.ts"
import { sep } from "node:path"
import { COST_MARK, PR_RE, prCost, prCostText } from "./savings.ts"

export type { Out }
/** transient: a network, timeout or unreadable-state failure (retry later); queued: a merge queue still held the PR; held: a pause stopped the merge (the reason). */
export type Land = Out & { conflicts?: string[]; transient?: boolean; queued?: boolean; held?: string }
/** Sleeps may be async (the real one) or sync (test stubs); both are awaited. */
type Sleep = (ms: number) => unknown
export type Check = { name: string; bucket: string; workflow?: string }

/** Dobby's own leftover GitHub Actions workflow "Claude Review" (its "review" job failed "Not logged in") and its "Claude Review" commit status: the review gates the merge separately, never as CI. */
export const foremanOwn = (c: Check) => c.workflow === "Claude Review" || c.name === "Claude Review" || c.name === "Dobby Review" // the app's check (review.app) is the same gate

const checkName = (c: Check) => (c.workflow ? `${c.name} (${c.workflow})` : c.name)
// DOBBY_SLEEP_SCALE: test-only multiplier for these waits (the end-to-end harness sets 0; unset = real time)
const sleepAsync = (ms: number) => new Promise<void>((r) => setTimeout(r, ms * Number(process.env.DOBBY_SLEEP_SCALE ?? 1)))

/**
 * setupFailures: a failed check whose jobs have no steps never ran (GitHub refused to start it: billing, spending limit or capacity), so it says nothing about the code.
 * Read only after a check failed, from each failed run's jobs; any doubt (no run link, unreadable jobs, a job with steps) = a real failure, as before.
 */
async function neverStarted(r: ARun, repo: string, pr: number, bad: Check[]): Promise<string> {
  if (config().setupFailures?.enabled !== true) return ""
  const l = await r("gh", ["pr", "checks", String(pr), "-R", repo, "--json", "name,bucket,link"])
  let links: { name: string; bucket: string; link?: string }[]
  try {
    links = JSON.parse(l.out.split("\n").find((x) => x.trim().startsWith("[")) ?? "")
  } catch {
    return ""
  }
  const runs = [...new Set(links.filter((x) => (x.bucket === "fail" || x.bucket === "cancel") && bad.some((b) => b.name === x.name)).map((x) => x.link?.match(/\/runs\/(\d+)/)?.[1]))]
  if (!runs.length || runs.some((x) => !x)) return ""
  for (const id of runs) {
    const j = await r("gh", ["run", "view", id!, "-R", repo, "--json", "jobs"])
    try {
      const jobs = (JSON.parse(j.out) as { jobs: { conclusion: string; steps?: unknown[] }[] }).jobs.filter((x) => x.conclusion === "failure" || x.conclusion === "cancelled")
      if (!jobs.length || jobs.some((x) => x.steps?.length)) return ""
    } catch {
      return ""
    }
  }
  return `GitHub never started the checks on ${repo} (billing or capacity): ${bad.map(checkName).join(", ")} ran no steps. PR left open.`
}

const NONE_POLLS = 6 // 30-second polls for a rebased head's checks to show up
const NET_WAIT_MS = 30 * 60_000 // how long a GitHub network error on the checks read is waited out before the sweep takes over
/**
 * Wait for the PR's checks, ignoring Dobby's own review workflow. By default only the repo's required checks count (every
 * check but Dobby's review when it requires none): a failing one blocks, a pending one is waited for (up to 40 min).
 * mergeChecks: "all" or DOBBY_CHECKS=all counts every check, as before. The first failing check's name leads the
 * message. No checks at all merges as before.
 * Polls with an async sleep (audit #26: the blocking sleep froze every other worker for up to 40 min).
 */
export async function waitChecks(
  r: ARun,
  repo: string,
  pr: number,
  sleep: Sleep = sleepAsync,
  polls = 80,
  requiredOnly = (process.env.DOBBY_CHECKS ?? config().mergeChecks) !== "all",
  expect = false,
): Promise<Out & { none?: boolean; transient?: boolean }> {
  if ((process.env.DOBBY_CHECKS ?? config().mergeChecks) === "none") return { ok: true, out: "GitHub checks skipped (mergeChecks none): merged on local tests and review" }
  await sleep(20_000) // GitHub needs a moment to register a new head's checks
  let required = requiredOnly,
    none = 0,
    netTries = 0,
    netWaited = 0
  for (let i = 0; ; i++) {
    const c = await r("gh", ["pr", "checks", String(pr), "-R", repo, ...(required ? ["--required"] : []), "--json", "name,bucket,workflow"])
    // GitHub unreachable (TLS timeout, reset, 5xx, rate limit): wait with backoff (30 s doubling to 5 min, 30 min in all) and read again; never a verdict on the PR
    if (!c.out.split("\n").some((l) => l.trim().startsWith("[")) && NET_ERR.test(c.out) && netWaited < NET_WAIT_MS) {
      const ms = Math.min(30_000 * 2 ** netTries++, 300_000)
      netWaited += ms
      i--
      await sleep(ms)
      continue
    }
    if (required && /no required checks reported/i.test(c.out)) {
      required = false
      i--
      continue
    }
    if (/no checks reported/i.test(c.out)) {
      if (!expect) return { ok: true, out: "no checks reported", none: true }
      // expect: the previous head had checks (a rebase's new head has not got its own yet), so none yet is pending, not a pass
      if (++none > NONE_POLLS) return { ok: false, out: `no checks appeared on the new head after ${NONE_POLLS / 2} min, although the old head had some. PR left open.` }
      await sleep(30_000)
      i--
      continue
    }
    let rows: Check[]
    try {
      rows = JSON.parse(c.out.split("\n").find((l) => l.trim().startsWith("[")) ?? "")
    } catch {
      return { ok: false, transient: true, out: `could not read the checks, PR left open: ${clip(c.out, 200)}` }
    }
    const mine = rows.filter((x) => !foremanOwn(x))
    const bad = mine.filter((x) => x.bucket === "fail" || x.bucket === "cancel")
    if (bad.length) {
      const never = await neverStarted(r, repo, pr, bad)
      return never ? { ok: false, transient: true, out: never } : { ok: false, out: `check failed: ${bad.map(checkName).join(", ")}. PR left open.` }
    }
    const pending = mine.filter((x) => x.bucket === "pending")
    if (!pending.length) return { ok: true, out: `${required ? "required " : ""}checks passed (${mine.length})` }
    if (i >= polls) return { ok: false, transient: true, out: `checks still running after 40 min: ${pending.map(checkName).join(", ")} (is the self-hosted runner up?). PR left open.` }
    await sleep(30_000)
  }
}

/** Merge; if gh says the PR conflicts with base, rebase once, wait for checks on the new head, and retry the merge once. A failed rebase is returned as is (conflicts lists the files). */
type P<T> = T | Promise<T>
export async function mergeOrRebase(
  merge: () => P<Out>,
  rebase: () => P<Out & { conflicts?: string[] }>,
  checks: () => P<Out & { transient?: boolean }> = () => ({ ok: true, out: "" }),
): Promise<Out & { conflicts?: string[]; transient?: boolean }> {
  const m = await merge()
  // "base branch policy prohibits the merge" also says "not mergeable": a rebase cannot fix a policy
  if (m.ok || !/not mergeable|merge conflicts?/i.test(m.out) || /base branch policy prohibits/i.test(m.out)) return m
  const r = await rebase()
  if (!r.ok) return { ...r, out: `${clip(m.out, 200)}; ${r.out}` }
  const c = await checks() // the force-push gave the PR a new head: its checks and mergeability must settle before the retry
  return c.ok ? merge() : c
}

/** Verify runs in a git worktree, which lacks untracked files: tests that read one (a live statement PDF) should skip when DOBBY_WORKTREE is set. */
export const inWorktree = (cmd: string) => `export DOBBY_WORKTREE=1; ${cmd}`

/**
 * Rebase `branch` (as it is on origin: a fix push may be newer than the local branch) on origin/<base> in a throwaway
 * worktree, re-verify, push with a lease on the head that was reviewed (`expect`; default: origin's head as fetched).
 * The branch moved since the review = refused. A conflicted rebase is aborted and its files returned. `sha` = the pushed head.
 */
export async function rebaseAndPush(
  r: ARun,
  repo: string,
  wt: string,
  branch: string,
  base: string,
  verify: (wt: string) => P<Out>,
  expect?: string,
  plan?: Plan,
): Promise<Out & { conflicts?: string[]; sha?: string; judgement?: Judgement; ai?: boolean; changed?: boolean; moved?: string[] }> {
  await r("git", ["worktree", "remove", "--force", wt], repo)
  try {
    if (!(await r("git", ["fetch", "-q", "origin", base, branch], repo)).ok) return { ok: false, out: `rebase: can't fetch origin/${base} and ${branch}` }
    const at = (await r("git", ["rev-parse", `refs/remotes/origin/${branch}`], repo)).out.trim()
    if (expect && at !== expect) return { ok: false, out: `rebase: ${branch} moved since the review (${at.slice(0, 7)}, reviewed ${expect.slice(0, 7)}); not rebasing` }
    const add = await r("git", ["worktree", "add", "-B", branch, wt, `refs/remotes/origin/${branch}`], repo)
    if (!add.ok) return { ok: false, out: `rebase: ${clip(add.out, 200)}` }
    let ai = false,
      merged = false
    const oldBase = (await r("git", ["merge-base", `origin/${base}`, at], wt)).out.trim()
    if (!(await r("git", ["rebase", `origin/${base}`], wt)).ok) {
      const conflicts = (await r("git", ["diff", "--name-only", "--diff-filter=U"], wt)).out.split("\n").filter(Boolean)
      await r("git", ["rebase", "--abort"], wt)
      // A rebase replays every commit, so one conflict can recur per commit: merge base in once instead, resolve it (src/conflicts.ts), push to the same branch (a fast-forward).
      if (!plan) return { ok: false, out: `rebase onto origin/${base} conflicts in ${conflicts.join(", ") || "?"}`, conflicts }
      const m = await mergeBase(r, wt, base, plan)
      if (!m.ok) return { ok: false, out: `merge with origin/${base} conflicts in ${conflicts.join(", ") || "?"}: ${m.out}`, conflicts: conflicts.length ? conflicts : m.files, judgement: m.judgement }
      ai = m.ai
      merged = true
    }
    const v = await verify(wt)
    // moved: the files the base changed since the branch was made (the likely cause), so the Builder can be told what main moved
    if (!v.ok)
      return { ok: false, out: `verify failed after rebase:\n${clip(v.out, 300)}`, moved: (await r("git", ["diff", "--name-only", oldBase, `origin/${base}`], wt)).out.split("\n").filter(Boolean) }
    // the install inside verify may have regenerated a lockfile taken from base: it belongs in the push
    const locks = (await r("git", ["diff", "--name-only"], wt)).out.split("\n").filter((f) => LOCKFILE.test(f))
    if (locks.length) await r("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", `Refresh ${locks.join(", ")} after merging ${base}`, "--", ...locks], wt)
    const sha = (await r("git", ["rev-parse", "HEAD"], wt)).out.trim()
    // changed: the new head holds more than the PR's own commits replayed on the new base (a conflict was resolved, or range-diff shows a changed patch): it needs its own review
    const changed = merged || !(await unchangedPatches(r, wt, `${oldBase}..${at}`, `origin/${base}..HEAD`))
    return { ...(await r("git", ["push", `--force-with-lease=${branch}:${expect ?? at}`, "origin", branch], wt)), sha, ai, changed }
  } finally {
    await r("git", ["worktree", "remove", "--force", wt], repo)
  }
}

/** `git range-diff old new` has one row per commit pair; "=" marks an identical patch. True only when every commit pair is "=" (none added, dropped or changed). Unreadable = false (review it). */
async function unchangedPatches(r: ARun, wt: string, oldRange: string, newRange: string) {
  const d = await r("git", ["range-diff", oldRange, newRange], wt)
  const rows = d.out.split("\n").filter((l) => /^\s*(\d+|-):\s+\S+\s+[=!<>]\s+(\d+|-):/.test(l))
  return d.ok && rows.length > 0 && rows.every((l) => /^\s*\d+:\s+\S+\s+=\s+\d+:/.test(l))
}

/** The PR's state from GitHub, asked up to 3 times. "" = unreadable (counts as not merged). */
async function prState(r: ARun, repo: string, pr: number, sleep: Sleep) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(5_000)
    const v = await r("gh", ["pr", "view", String(pr), "-R", repo, "--json", "state", "-q", ".state"])
    const s = v.out.trim()
    if (v.ok && /^[A-Z]+$/.test(s)) return s
  }
  return ""
}

/** A PR whose verify failed on its rebase onto the current base (freshenBase): it cannot merge until verify passes there. Kept per PR; landPr clears it after a passing rebase + verify. */
const verifyFailKey = (repo: string, pr: number) => `verifyfail:${repo}#${pr}`
export const markVerifyFailed = (db: DB, repo: string, pr: number, why: string) => kvSet(db, verifyFailKey(repo, pr), why)
/** landPr's mustVerify / verified options for this PR. */
export const verifyGate = (db: DB, repo: string, pr: number) => ({ mustVerify: kvGet(db, verifyFailKey(repo, pr)) !== undefined, verified: () => kvSet(db, verifyFailKey(repo, pr), null) })

const QUEUE_POLLS = 60 // 30-second polls for a queued merge to land
const NET_ERR =
  /HTTP 5\d\d|HTTP 429|rate limit|could not resolve host|connection (reset|refused|closed)|i\/o timeout|tls handshake timeout|timed out|unexpected EOF|network is unreachable|temporary failure/i
/** One merge at a time per repo in this process: the next PR's pre-merge rebase must see the base the previous merge made. ponytail: in-process only; another Dobby process landing in the same repo is covered by the "Base branch was modified" retry. */
const repoLand = keyedMutex()

/** Does the PR head lack commits of its base branch? Unknown (no base, gh failed, merge.rebase off) = no: the merge itself then reports a conflict, as before. */
async function behindBase(r: ARun, repo: string, base: string | undefined, head: string) {
  if (!base || config().merge?.rebase === false) return false
  const c = await r("gh", ["api", `repos/${repo}/compare/${base}...${head}`, "--jq", ".behind_by"])
  return c.ok && Number(c.out.trim()) > 0
}

/** git's "'b' is already used by worktree at '/p'" (older git: "is already checked out at '/p'"). */
const OTHER_WT = /already (?:used by worktree|checked out) at '([^']+)'/i
/**
 * A merge that git blocked because a worktree holds the branch: when that worktree is one of Dobby's own (under a worktrees root), has no
 * uncommitted change and its HEAD is already on origin, remove it (no --force) so the merge can be retried. Anything else stays: it is someone's work.
 */
async function freeLeftoverWorktree(r: ARun, out: string, cwd?: string): Promise<boolean> {
  const path = out.match(OTHER_WT)?.[1]
  if (!path || !WT_ROOTS.some((w) => path.startsWith(w + sep))) return false
  const dirty = await r("git", ["status", "--porcelain"], path)
  if (!dirty.ok || dirty.out.trim()) return false
  const pushed = await r("git", ["branch", "-r", "--contains", "HEAD"], path)
  if (!pushed.ok || !pushed.out.trim()) return false
  return (await r("git", ["worktree", "remove", path], cwd)).ok
}

/**
 * gh pr merge, tried again (merge.retries, default 3; waits 5 s, 10 s, 20 s) when GitHub refused for a reason that passes:
 * "Base branch was modified", a 5xx or network error, or "not mergeable" while the PR's mergeable is still UNKNOWN (not computed yet).
 * A real conflict ("not mergeable" with mergeable CONFLICTING) is returned at once.
 */
async function mergeRetry(r: ARun, o: { repo: string; pr: number; merge: string[]; cwd?: string }, head: string, sleep: Sleep, held: () => string): Promise<Out> {
  const max = config().merge?.retries ?? 3
  let freed = false
  for (let i = 0; ; i++) {
    const h = held()
    if (h) return { ok: false, out: `merges ${h}` }
    const m = await r("gh", [...o.merge, "--match-head-commit", head], o.cwd)
    if (m.ok || i >= max) return m
    let again = /base branch was modified/i.test(m.out) || NET_ERR.test(m.out)
    if (!again && !freed && (freed = await freeLeftoverWorktree(r, m.out, o.cwd))) continue // the leftover is gone: merge again at once, once
    if (!again && /not mergeable/i.test(m.out) && !/base branch policy prohibits|merge conflicts?|cleanly created/i.test(m.out))
      again = (await r("gh", ["pr", "view", String(o.pr), "-R", o.repo, "--json", "mergeable", "-q", ".mergeable"])).out.trim() === "UNKNOWN"
    if (!again) return m
    await sleep(5_000 * 2 ** i)
  }
}

/**
 * Checks -> (head behind its base: rebase, re-verify, checks again) -> merge of exactly the reviewed head `sha` (gh --match-head-commit; after a rebase, the pushed head) ->
 * confirmed MERGED on GitHub. `merge` is the gh argument list (ship merges by branch name in the repo so gh also drops
 * the local branch; the automerge merges by number with -R). `rebase(sha)` gets the head it must start from. `base` = the PR's base branch: set, the
 * rebase happens just before the merge when the head is behind it (merge.rebase) and merges of one repo go one at a time; unset (Scout) = no pre-merge rebase.
 */
export async function landPr(
  r: ARun,
  o: {
    repo: string
    pr: number
    sha: string
    base?: string
    merge: string[]
    cwd?: string
    rebase: (sha: string) => P<Out & { conflicts?: string[]; sha?: string; changed?: boolean }>
    sleep?: Sleep
    held?: () => string | null
    db?: DB
    reviewHead?: (sha: string) => P<Out & { transient?: boolean }>
    /** verify failed on this head's base earlier: rebase onto the current base and verify there before any merge, even when not behind */ mustVerify?: boolean
    /** called once that rebase + verify passed */ verified?: () => void
  },
): Promise<Land> {
  const sleep = o.sleep ?? sleepAsync
  const c = await waitChecks(r, o.repo, o.pr, sleep)
  if (!c.ok) return c
  const hadChecks = !c.none
  let head = o.sha,
    held = ""
  // a pause set during the waits above still stops the merge: asked right before every gh pr merge (each try, each retry, the one after a rebase)
  // never merge a head whose finished review is fail (an accepted fail is rewritten to 'accepted'); asked right before every gh pr merge like the pause
  const failedReview = () => o.db && (o.db.prepare("SELECT verdict FROM reviews WHERE repo=? AND pr=? AND sha=?").get(o.repo, o.pr, head) as { verdict: string } | undefined)?.verdict === "fail"
  const merge = async (): Promise<Out> =>
    failedReview() ? { ok: false, out: `review failed on head ${head.slice(0, 7)}; not merging. PR left open.` } : mergeRetry(r, o, head, sleep, () => (held = o.held?.() ?? ""))
  let unreviewed = false // a rebase changed more than the base's own commits: the new head needs its own review pass before it merges
  const rebase = async () => {
    const x = await o.rebase(head)
    if (x.ok && x.sha) head = x.sha
    if (x.ok && x.changed && config().merge?.reviewNewHead !== false) unreviewed = true
    return x
  }
  const recheck = async () => {
    const k = await waitChecks(r, o.repo, o.pr, sleep, undefined, undefined, hadChecks)
    if (!k.ok || !unreviewed) return k
    if (!o.reviewHead) return { ok: false, transient: true, out: `rebased: the new head ${head.slice(0, 7)} changed beyond the base's commits and waits for its own review before it merges` }
    const v = await o.reviewHead(head)
    if (v.ok) unreviewed = false
    return v.ok ? k : { ...v, out: `the rebased head ${head.slice(0, 7)} was reviewed and did not pass: ${v.out}` }
  }
  return repoLand(o.repo, async (): Promise<Land> => {
    // main moved while this PR waited: rebase now (a real conflict goes back as conflicts), not after the merge was refused
    if (o.mustVerify || (await behindBase(r, o.repo, o.base, head))) {
      const x = await rebase()
      if (!x.ok) return o.mustVerify ? { ...x, out: `not merged: verify failed on ${o.base ?? "the base"} earlier and does not pass there yet. ${x.out}` } : x
      if (o.mustVerify) o.verified?.() // it passed on the current base: unblocked
      const k = await recheck()
      if (!k.ok) return k
    }
    const m0 = await mergeOrRebase(merge, rebase, recheck)
    if (held) return { ...m0, held }
    // gh answering that the PR is already queued or has auto-merge on means a queue holds it: wait for MERGED like a fresh queue entry
    const m = !m0.ok && /already (queued|in (the )?merge queue)|auto-?merge (is )?(already )?enabled|already.{0,20}merge queue/i.test(m0.out) ? { ok: true, out: m0.out } : m0
    // a merge queue or auto-merge leaves the PR open with gh exiting 0; a gh error after the merge went through still merged
    let state = await prState(r, o.repo, o.pr, sleep)
    for (let i = 0; m.ok && state === "OPEN" && i < QUEUE_POLLS; i++) {
      await sleep(30_000)
      state = await prState(r, o.repo, o.pr, sleep)
    } // gh exited 0 and the PR is open: a merge queue or auto-merge holds it, so wait for MERGED
    if (state === "MERGED") return m.ok ? m : { ok: true, out: `merged (gh said: ${clip(m.out, 120)})` }
    if (!m.ok) return NET_ERR.test(m.out) ? { ...m, transient: true } : m
    return state === "OPEN"
      ? {
          ok: false,
          transient: true,
          queued: true,
          out: `merge did not land: the PR is OPEN ${QUEUE_POLLS / 2} minutes after gh pr merge (a merge queue or auto-merge is holding it). Nothing deployed.`,
        }
      : state
        ? { ok: false, out: `merge did not land: the PR is ${state} after gh pr merge. Nothing deployed.` }
        : { ok: false, transient: true, out: "merge not confirmed: GitHub's PR state was unreadable 3 times. Nothing deployed." }
  })
}

/** Post the PR's cost comment, or update the one with the marker. Never throws and never fails a merge: a gh error is logged. config costComment:false = off. */
export async function postPrCost(r: ARun, db: DB, ticket: number, url: string, log: (s: string) => void = console.log) {
  const m = url.match(PR_RE)
  if (config().costComment === false || !m || !ticket) return
  try {
    const body = redact(prCostText(prCost(db, ticket, url), config().billing?.mode === "apiKey"))
    const f = await r("gh", ["api", `repos/${m[1]}/issues/${m[2]}/comments`, "--paginate", "--jq", `.[] | select(.body | contains("${COST_MARK}")) | .id`])
    const id = f.ok ? f.out.trim().split("\n")[0] : ""
    const w =
      id && /^\d+$/.test(id)
        ? await r("gh", ["api", "-X", "PATCH", `repos/${m[1]}/issues/comments/${id}`, "-f", `body=${body}`])
        : await r("gh", ["api", "-X", "POST", `repos/${m[1]}/issues/${m[2]}/comments`, "-f", `body=${body}`])
    if (!w.ok) log(`cost comment on ${url}: ${clip(w.out, 150)}`)
  } catch (e) {
    log(`cost comment on ${url}: ${(e as Error).message}`)
  }
}
