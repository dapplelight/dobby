// Review findings, one row each: the reviewer writes them (graphs/review.ts record step), the dashboard reads them (read-only handle),
// the finding actions (applyfinding, dismissfinding, findingrule) change their state from the CLI process.
// States: open, fixed (a later push no longer has it), queued (a fix ticket was filed), dismissed (owner: intentional), ruled (became a repo rule).
import { createHash } from "node:crypto"
import type { DB } from "./db.ts"
import { windowStart, zoned } from "./config.ts"
import { clip } from "./notify.ts"
import { alsoOf, alsoText, safePath } from "./reviewer/report.ts"

export type FindingIn = {
  path: string
  line: number
  severity: "high" | "medium" | "low" | "preexisting"
  problem: string
  trigger?: string
  fix?: string
  suggestion?: string
  proof?: unknown
  also?: { path: string; line: number }[]
}
export type FindingRow = {
  id: number
  repo: string
  pr: number
  sha: string
  path: string
  line: number
  severity: string
  kind: string
  problem: string
  fix: string
  suggestion: string | null
  round: number
  state: string
  at: string
  also: string | null
}
export const SEVERITY_WORD = { high: "Blocking", medium: "Should fix", low: "Nit", preexisting: "Pre-existing" } as const

const KIND_RULES: [string, RegExp][] = [
  ["Security", /secur|inject|xss|csrf|auth|secret|token|password|sanitiz|escape|traversal|permission/i],
  ["Missing test", /\btests?\b|coverage|untested|assert/i],
  ["Accessibility", /a11y|accessib|aria|screen reader|contrast|keyboard|focus/i],
  ["Performance", /perform|slow|n\+1|latency|memory|leak|cache|O\(n|loop over|re-?render/i],
  ["Naming and style", /\bnam(e|ing)\b|style|typo|format|comment|lint|readab|rename|unused/i],
  ["Edge case", /edge|null|undefined|empty|overflow|race|boundary|off-by|crash|error|fail|undo|no way|missing|unhandled|invalid/i],
]
/** A rough kind from the finding's own words: the reviewer does not label them. First rule that matches wins; nothing matching is "Other". */
export const kindOf = (text: string) => KIND_RULES.find(([, re]) => re.test(text))?.[0] ?? "Other"

export const RULE_MAX = 300
/** The rule a finding would become: its own words unless the owner wrote others. Shown before it is saved. */
export const ruleText = (problem: string, text?: string) => clip((text?.trim() || problem).replace(/\s+/g, " "), RULE_MAX)
/** The one-line rule a dismissed finding proposes ("we allow X here"): the finding's first sentence. Saved only on the owner's tap. */
export const proposeRule = (problem: string) =>
  ruleText(
    `We allow this here: ${
      problem
        .replace(/\s+/g, " ")
        .trim()
        .split(/(?<=[.!?])\s/)[0]
    }`,
  )

export { alsoOf, alsoText, safePath }

/** The text of one line of a file at a commit (undefined = unreadable). review.findingMatch text matches findings on it. */
export type LineText = (sha: string, path: string, line: number) => string | undefined

/**
 * Store this head's findings, then settle the earlier open ones: gone from the new head (and not an open thread or kept) = fixed.
 * Matching: path:line, or with `text` (review.findingMatch text) path plus a hash of the line's text at its own commit, so a push that only
 * shifts lines keeps a finding open. A blank or unreadable line falls back to path:line. A keep entry without a sha is on this head.
 */
export function saveFindings(
  db: DB,
  repo: string,
  pr: number,
  sha: string,
  round: number,
  now: string,
  found: FindingIn[],
  keep: { path: string; line: number | null; sha?: string }[] = [],
  text?: LineText,
) {
  const ins = db.prepare("INSERT OR IGNORE INTO findings (repo,pr,sha,path,line,severity,kind,problem,fix,suggestion,round,state,at,proven,also) VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?)")
  for (const f of found)
    if (safePath(f.path)) {
      const extra = (f.also ?? []).filter((a) => safePath(a.path)).slice(0, 200)
      ins.run(
        repo,
        pr,
        sha,
        f.path,
        f.line,
        f.severity,
        kindOf(`${f.problem} ${f.fix ?? ""}`),
        clip(f.problem, 2000),
        clip(f.fix ?? "", 2000),
        f.suggestion ? f.suggestion.slice(0, 20_000) : null,
        round,
        now,
        f.proof ? 1 : 0,
        extra.length ? JSON.stringify(extra) : null,
      )
    }
  const key = (at: string, path: string, line: number | null) => {
    const t = text && line ? text(at, path, line)?.trim() : undefined
    return t ? `${path}#${createHash("sha1").update(t).digest("hex").slice(0, 16)}` : `${path}:${line}`
  }
  const reported = new Set(found.map((f) => key(sha, f.path, f.line)))
  const still = new Set([...reported, ...keep.map((k) => key(k.sha ?? sha, k.path, k.line))])
  const old = db.prepare("SELECT id, sha, path, line, outcome, outcome_note FROM findings WHERE repo=? AND pr=? AND sha!=? AND state='open'").all(repo, pr, sha) as {
    id: number
    sha: string
    path: string
    line: number
    outcome: string | null
    outcome_note: string | null
  }[]
  const fix = db.prepare("UPDATE findings SET state='fixed' WHERE id=?"),
    again = db.prepare("DELETE FROM findings WHERE id=?")
  const carry = db.prepare("UPDATE findings SET outcome=?, outcome_note=? WHERE repo=? AND pr=? AND sha=? AND path=? AND line=? AND outcome IS NULL") // the builder's word on it survives the new row
  const byKey = new Map(found.map((f) => [key(sha, f.path, f.line), f]))
  for (const o of old) {
    const k = key(o.sha, o.path, o.line)
    if (reported.has(k)) {
      const f = byKey.get(k)
      if (o.outcome && f) carry.run(o.outcome, o.outcome_note, repo, pr, sha, f.path, f.line)
      again.run(o.id)
    } // reported again: the new row carries it (one finding, not one per round)
    else if (!still.has(k)) fix.run(o.id)
  }
}

/** review.carryOpenFindings: the PR's open findings from earlier heads (not preexisting), most severe first, at most `max`. */
export const carriedOpen = (db: DB, repo: string, pr: number, sha: string, max: number) =>
  max <= 0
    ? []
    : q<{ id: number; sha: string; path: string; line: number; severity: string; problem: string; also: string | null }>(
        db,
        "SELECT id, sha, path, line, severity, problem, also FROM findings WHERE repo=? AND pr=? AND sha!=? AND state='open' AND severity!='preexisting' ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, id LIMIT ?",
        repo,
        pr,
        sha,
        max,
      )

/** What the builder said of one finding in a fix round. Only `fixed` counts as fixed; the other two carry the builder's reason. */
export type Outcome = { path: string; line: number; outcome: "fixed" | "disagreed" | "not needed"; note: string }
/** The one line per finding a fix-round builder ends its answer with. */
export const OUTCOMES_ASK =
  "FINDING OUTCOMES: end your final answer with one line per finding in DONE WHEN, exactly `Finding <path>:<line>: fixed`, `Finding <path>:<line>: disagreed: <your reason, one sentence or more>` or `Finding <path>:<line>: not needed: <your reason, one sentence or more>`. Say fixed only when you changed the code so the problem is gone; moving code around is not a fix. Disagree or say not needed only with a reason."
/** The outcome lines of a builder's final answer. A disagreed or not-needed line with no reason is not read: nothing is recorded for it. Last line per finding wins. */
export function parseOutcomes(text: string): Outcome[] {
  const by = new Map<string, Outcome>()
  for (const m of text.matchAll(/^[ \t>*\-\u2022`]*Finding[ \t]+(\S+?):(\d+)[ \t]*[:\u2013\u2014-][ \t]*(fixed|disagreed|not needed)\b[ \t:.\u2013\u2014-]*(.*?)[`*]*$/gim)) {
    const outcome = m[3].toLowerCase() as Outcome["outcome"],
      note = m[4].trim()
    if (!safePath(m[1]) || (outcome !== "fixed" && !note)) continue
    by.set(`${m[1]}:${m[2]}`, { path: m[1], line: Number(m[2]), outcome, note: outcome === "fixed" ? "" : clip(note, 500) })
  }
  return [...by.values()]
}
/** Store a fix round's outcomes on the PR's still-open (or queued) findings. Returns how many rows changed. */
export function saveOutcomes(db: DB, repo: string, pr: number, list: Outcome[]) {
  const up = db.prepare("UPDATE findings SET outcome=?, outcome_note=? WHERE pr=? AND repo LIKE ? AND path=? AND line=? AND state IN ('open','queued')")
  let n = 0
  for (const o of list) n += up.run(o.outcome, o.note || null, pr, `%/${repo.split("/").pop()}`, o.path, o.line).changes
  return n
}
/** A finding the builder disagreed with or called not needed does not count as fixed, even when it is gone from a later head. No recorded outcome = as before. */
const notFixed = (outcome: string | null | undefined) => outcome === "disagreed" || outcome === "not needed"

/** review.engine both: one engine's findings on this head. A finding of an earlier head of the PR that this head no longer reports counts as fixed (same path:line match as saveFindings), but only when `complete`: the engine read the whole PR and its list was not cut at the cap. Otherwise the earlier findings were never re-checked and stay open. */
export function saveEngineFindings(db: DB, repo: string, pr: number, sha: string, engine: string, now: string, found: FindingIn[], complete: boolean) {
  const ins = db.prepare("INSERT OR IGNORE INTO engine_findings (repo,pr,sha,engine,path,line,severity,problem,at) VALUES (?,?,?,?,?,?,?,?,?)")
  for (const f of found) if (safePath(f.path)) ins.run(repo, pr, sha, engine, f.path, f.line, f.severity, clip(f.problem, 2000), now)
  const now_ = new Set(found.map((f) => `${f.path}:${f.line}`))
  const old = db.prepare("SELECT id, path, line FROM engine_findings WHERE repo=? AND pr=? AND engine=? AND sha!=? AND state='open'").all(repo, pr, engine, sha) as {
    id: number
    path: string
    line: number
  }[]
  for (const o of old) {
    // reported again: the new row carries it
    if (now_.has(`${o.path}:${o.line}`)) db.prepare("DELETE FROM engine_findings WHERE id=?").run(o.id)
    else if (complete) db.prepare("UPDATE engine_findings SET state='fixed' WHERE id=?").run(o.id)
  }
}
/** Per engine, findings recorded since `since` (ISO) and how many of them were fixed. Empty unless review.engine ran both. */
export function engineScore(db: DB, since: string) {
  try {
    return db.prepare("SELECT engine, COUNT(*) found, SUM(state='fixed') fixed FROM engine_findings WHERE at>=? GROUP BY engine ORDER BY engine").all(since) as {
      engine: string
      found: number
      fixed: number
    }[]
  } catch {
    return []
  }
}

const q = <T>(db: DB, sql: string, ...a: unknown[]) => {
  try {
    return db.prepare(sql).all(...a) as T[]
  } catch {
    return [] as T[]
  }
}
const COLS = "id, repo, pr, sha, path, line, severity, kind, problem, fix, suggestion, round, state, at, also"
export const findingById = (db: DB, id: number): FindingRow | undefined => q<FindingRow>(db, `SELECT ${COLS} FROM findings WHERE id=?`, id)[0]
/** All findings of one PR (matched on repo name + number: the owner part differs between forks), oldest first. */
export const findingsOf = (db: DB, repo: string, pr: number) => q<FindingRow>(db, `SELECT ${COLS} FROM findings WHERE pr=? AND repo LIKE ? ORDER BY id`, pr, `%/${repo.split("/").pop()}`)

export type Accuracy = { repo: string; kind: string; fixed: number; dismissed: number; ignored: number; rate: number | null }
/**
 * Per repo and category: what became of the findings. fixed = fixed or queued for a fix; dismissed = the owner said intentional (a finding saved as a "we allow this" rule counts here too);
 * ignored = still open after `ignoredDays` (nobody acted). Younger open findings are undecided and not counted. rate = fixed over the three, null with none.
 * The outcome is derived from `state` and `at`, so nothing new is stored. Biggest category first.
 */
export function accuracy(db: DB, now: number, ignoredDays = 14, repo?: string): Accuracy[] {
  const old = new Date(now - ignoredDays * 86_400_000).toISOString()
  const rows = q<{ repo: string; kind: string; state: string; at: string; outcome: string | null }>(
    db,
    `SELECT repo, kind, state, at, outcome FROM findings${repo ? " WHERE repo=?" : ""}`,
    ...(repo ? [repo] : []),
  )
  const by = new Map<string, Accuracy>()
  for (const f of rows) {
    const a = by.get(`${f.repo}\0${f.kind}`) ?? { repo: f.repo, kind: f.kind, fixed: 0, dismissed: 0, ignored: 0, rate: null }
    if (f.state === "dismissed" || f.state === "ruled" || ((f.state === "fixed" || f.state === "queued") && notFixed(f.outcome))) a.dismissed++
    else if (f.state === "open") {
      if (f.at < old) a.ignored++
    } else a.fixed++
    by.set(`${f.repo}\0${f.kind}`, a)
  }
  return [...by.values()]
    .map((a) => {
      const n = a.fixed + a.dismissed + a.ignored
      return { ...a, rate: n ? a.fixed / n : null }
    })
    .sort((a, b) => b.fixed + b.dismissed + b.ignored - (a.fixed + a.dismissed + a.ignored))
}
/** The categories of one repo with a hit rate under `below` over at least `min` decided findings: their findings go in the summary, not inline. `below` 0 = never. */
export function quietKinds(db: DB, repo: string, s: { quietBelow: number; quietMinFindings: number; ignoredAfterDays: number }, now: number) {
  if (s.quietBelow <= 0) return new Set<string>()
  return new Set(
    accuracy(db, now, s.ignoredAfterDays, repo)
      .filter((a) => a.rate !== null && a.fixed + a.dismissed + a.ignored >= s.quietMinFindings && a.rate < s.quietBelow)
      .map((a) => a.kind),
  )
}
/** Open rows of the quiet categories (never posted as threads), minus `gone` ("path:line" of threads found fixed this push): saveFindings keeps these open. */
export function quietOpen(db: DB, repo: string, pr: number, quiet: Set<string>, gone: Set<string>) {
  if (!quiet.size) return []
  return q<{ path: string; line: number | null; kind: string; sha: string }>(db, "SELECT path, line, kind, sha FROM findings WHERE repo=? AND pr=? AND state='open'", repo, pr).filter(
    (r) => quiet.has(r.kind) && !gone.has(`${r.path}:${r.line}`),
  )
}
const pct = (r: number | null) => (r === null ? "–" : `${Math.round(100 * r)}%`)
/** `dobby scoreboard`'s second block: one line per repo and category, hit rate first. */
export function accuracyText(rows: Accuracy[]) {
  if (!rows.length) return ""
  // one plain sentence: the overall share of review comments that led to a fix, and the weakest project (per category: dobby reviewers)
  const fixed = rows.reduce((n, a) => n + a.fixed, 0),
    all = rows.reduce((n, a) => n + a.fixed + a.dismissed + a.ignored, 0)
  const byRepo = new Map<string, { f: number; t: number }>()
  for (const a of rows) {
    const r = byRepo.get(a.repo) ?? { f: 0, t: 0 }
    r.f += a.fixed
    r.t += a.fixed + a.dismissed + a.ignored
    byRepo.set(a.repo, r)
  }
  const low = [...byRepo].filter(([, r]) => r.t >= 10).sort((a, b) => a[1].f / a[1].t - b[1].f / b[1].t)[0]
  return `Review comments that led to a fix: ${pct(all ? fixed / all : null)}${low && byRepo.size > 1 ? ` (lowest: ${low[0].split("/").pop()}, ${pct(low[1].f / low[1].t)})` : ""}. Per project: dobby reviewers`
}
/** `dobby scoreboard`'s test guard block: per project, reviews the review-time guard flagged over reviews it checked, plus builds testGuardBuild caught; "" when the guard has no rows. */
export function testGuardText(db: DB, days = 7, now = Date.now()) {
  const rows = q<{ project: string; flagged: number; checked: number; built: number }>(
    db,
    `SELECT COALESCE(project, '(no project)') project,
      COALESCE(SUM(gate='testGuard' AND outcome IN ('block', 'would-block')), 0) flagged, COALESCE(SUM(gate='testGuard' AND outcome!='unavailable'), 0) checked,
      COALESCE(SUM(gate='testGuardBuild' AND outcome IN ('block', 'would-block')), 0) built
    FROM gate_events WHERE at>=? AND gate IN ('testGuard', 'testGuardBuild') GROUP BY 1`,
    now - days * 86_400_000,
  )
    .filter((r) => r.checked > 0 || r.flagged > 0)
    .sort((a, b) => b.flagged / (b.checked || 1) - a.flagged / (a.checked || 1) || b.flagged - a.flagged)
  if (!rows.length) return ""
  // one sentence: the share of reviews where the guard found weak or missing tests, per project
  return `Weak or missing tests found at review: ${rows
    .slice(0, 6)
    .map((r) => `${r.project} ${r.checked ? Math.round((100 * r.flagged) / r.checked) : 0}%`)
    .join(", ")}${rows.length > 6 ? `, +${rows.length - 6} more` : ""}.`
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const WEEK = 7 * 86_400_000
const median = (xs: number[]) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b),
    m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Pull requests reviewed in a set of review rows, and how many of them were sent back at least once. The headline and every week bar count this way. */
const prCounts = (rows: { repo: string; pr: number; verdict: string }[]) => {
  const key = (r: { repo: string; pr: number }) => `${r.repo.split("/").pop()}#${r.pr}`
  return { prs: new Set(rows.map(key)).size, back: new Set(rows.filter((r) => r.verdict === "fail").map(key)).size }
}

/** The 7-day finding rows (preexisting ones left out: on the base too, not the builder's), as the Reviews page and the usage stats count them. */
export const findingsWindow = (db: DB, since: string) =>
  q<{ severity: string; kind: string; state: string; outcome: string | null }>(db, "SELECT severity, kind, state, outcome FROM findings WHERE at>=? AND severity!='preexisting'", since)
/** fixed = fixed or a fix queued; dismissed = the owner said intended, a saved rule included (as in accuracy()); a fix the builder disagreed with or called not needed counts as dismissed. */
export function findingSplit(fs: { state: string; outcome: string | null }[]) {
  const n = (s: string) => fs.filter((f) => f.state === s).length
  const refused = fs.filter((f) => (f.state === "fixed" || f.state === "queued") && notFixed(f.outcome)).length
  return { fixed: n("fixed") + n("queued") - refused, dismissed: n("dismissed") + n("ruled") + refused, open: n("open") }
}

/** The Reviews page's numbers for the 7 calendar days ending today (the same window as the scoreboard and the shipped bars). */
export function reviewNumbers(db: DB, now: number) {
  const start = windowStart(7, now),
    since = new Date(start).toISOString()
  const rv = q<{ repo: string; pr: number; verdict: string; at: string; took_ms: number | null }>(
    db,
    "SELECT repo, pr, verdict, at, took_ms FROM reviews WHERE verdict IN ('pass','fail') AND at>=?",
    since,
  )
  const { prs: reviewed, back } = prCounts(rv)
  const fs = findingsWindow(db, since)
  const byKind = new Map<string, { b: number; s: number; n: number }>()
  for (const f of fs) {
    const k = byKind.get(f.kind) ?? { b: 0, s: 0, n: 0 }
    k[f.severity === "high" ? "b" : f.severity === "medium" ? "s" : "n"]++
    byKind.set(f.kind, k)
  }
  const kinds = [...byKind].map(([kind, c]) => ({ kind, ...c, total: c.b + c.s + c.n })).sort((a, b) => b.total - a.total)
  const { fixed, dismissed, open } = findingSplit(fs)
  // pull requests reviewed per week and the share sent back, six weeks oldest first; the newest week is the headline's window
  const all = q<{ repo: string; pr: number; verdict: string; at: string }>(
    db,
    "SELECT repo, pr, verdict, at FROM reviews WHERE verdict IN ('pass','fail') AND at>=?",
    new Date(start - 5 * WEEK).toISOString(),
  )
  const weeks = Array.from({ length: 6 }, (_, i) => {
    const from = start - (5 - i) * WEEK,
      to = i === 5 ? now + 1 : from + WEEK
    const c = prCounts(all.filter((r) => Date.parse(r.at) >= from && Date.parse(r.at) < to))
    return {
      from,
      label: `${zoned(from).getUTCDate()} ${MONTHS[zoned(from).getUTCMonth()]}` /* the day in the configured zone */,
      reviews: c.prs,
      pct: c.prs ? Math.round((100 * c.back) / c.prs) : null,
    }
  })
  const took = rv.map((r) => r.took_ms).filter((x): x is number => typeof x === "number" && x > 0)
  const m = median(took)
  const reverts = q<{ n: number }>(db, "SELECT count(*) n FROM runs WHERE human='reverted' AND at>=?", since)[0]?.n ?? 0
  return {
    reviewed,
    sentBackPct: reviewed ? Math.round((100 * back) / reviewed) : null,
    medianMinutes: m === null ? null : Math.max(1, Math.round(m / 60_000)),
    findings: { total: fs.length, fixed, dismissed, open },
    fixedPct: fs.length ? Math.round((100 * fixed) / fs.length) : null,
    reverts,
    kinds,
    weeks,
  }
}
type ReviewNumbers = ReturnType<typeof reviewNumbers>
