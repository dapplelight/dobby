// How accurate each review model is (#2315): `dobby reviewers [days]` and the experiment report's audit rows.
// Reviews and sent-back come from the reviews table, "builder disagreed" from the fix round's outcomes (src/findings.ts), "audit misses" from
// audits (one review by a different model after merge, review.auditRate), post-ship bugs from misses (src/misses.ts). The audit never posts or blocks.
import { createHash } from "node:crypto"
import type { DB } from "./db.ts"
import { clip } from "./notify.ts"
import { parseReport } from "./reviewer/report.ts"
import { ROLE } from "./reviewer/role.ts"
import type { Deps } from "./graphs/review.ts"

const q = <T>(db: DB, sql: string, ...a: unknown[]) => {
  try {
    return db.prepare(sql).all(...a) as T[]
  } catch {
    return [] as T[]
  }
}
const bare = (repo: string) => repo.split("/").pop() ?? repo
const pct = (r: number | null) => (r === null ? "–" : `${Math.round(100 * r)}%`)
const n = (x: number, word: string) => `${x} ${word}${x === 1 ? "" : "s"}`

type ReviewerRow = {
  model: string
  project: string
  reviews: number
  back: number
  disagreed: number
  audited: number
  missed: number
  bugs: number
  notes: { path: string; line: number; reason: string }[]
}

/** Per review model and project over the last `days`: reviews (pass or fail), sent back, findings the builder disagreed with, audits and what they missed, post-ship bugs. Most reviews first. */
function reviewerStats(db: DB, days = 30, now = Date.now()): ReviewerRow[] {
  const since = new Date(now - days * 86_400_000).toISOString()
  const by = new Map<string, ReviewerRow>()
  const row = (model: string, repo: string) => {
    const k = `${model}\0${bare(repo)}`
    let r = by.get(k)
    if (!r) by.set(k, (r = { model, project: bare(repo), reviews: 0, back: 0, disagreed: 0, audited: 0, missed: 0, bugs: 0, notes: [] }))
    return r
  }
  for (const r of q<{ repo: string; choice: string | null; verdict: string }>(db, "SELECT repo, choice, verdict FROM reviews WHERE verdict IN ('pass','fail') AND at>=?", since)) {
    const x = row(r.choice ?? "unknown", r.repo)
    x.reviews++
    if (r.verdict === "fail") x.back++
  }
  for (const f of q<{ repo: string; path: string; line: number; outcome_note: string | null; choice: string | null }>(
    db,
    "SELECT f.repo, f.path, f.line, f.outcome_note, r.choice FROM findings f JOIN reviews r ON r.repo=f.repo AND r.pr=f.pr AND r.sha=f.sha WHERE f.outcome='disagreed' AND r.at>=? ORDER BY f.id DESC",
    since,
  )) {
    const x = row(f.choice ?? "unknown", f.repo)
    x.disagreed++
    x.notes.push({ path: f.path, line: f.line, reason: f.outcome_note ?? "" })
  }
  for (const a of q<{ repo: string; model: string; high: number }>(db, "SELECT repo, model, high FROM audits WHERE high IS NOT NULL AND at>=?", since)) {
    const x = row(a.model, a.repo)
    x.audited++
    if (a.high > 0) x.missed++
  }
  for (const m of q<{ repo: string; model: string | null }>(
    db,
    "SELECT m.repo, (SELECT r.choice FROM reviews r WHERE r.repo=m.repo AND r.pr=m.pr AND r.verdict IN ('pass','fail') ORDER BY r.at DESC LIMIT 1) model FROM misses m WHERE m.state!='dropped' AND m.at>=?",
    since,
  ))
    row(m.model ?? "unknown", m.repo).bugs++
  return [...by.values()].sort((a, b) => b.reviews - a.reviews || a.model.localeCompare(b.model) || a.project.localeCompare(b.project))
}

/** `dobby reviewers [days]` and dobby_read view reviewers. detail "full" adds up to 3 recent disagreements under each line. */
export function reviewersText(db: DB, days = 30, detail: "short" | "full" = "short", now = Date.now()): string {
  const rows = reviewerStats(db, days, now)
  if (!rows.length) return `No reviews in the last ${days} days.`
  const line = (r: ReviewerRow) =>
    `• ${r.model} · ${r.project}: ${n(r.reviews, "review")} · ${pct(r.reviews ? r.back / r.reviews : null)} sent back · ${r.disagreed} disagreed · ${r.audited ? `${r.missed} missed of ${r.audited} audited` : "no audits yet"} · ${n(r.bugs, "bug")}`
  const shown = rows.slice(0, 12).flatMap((r) => [line(r), ...(detail === "full" ? r.notes.slice(0, 3).map((x) => `  ↳ ${x.path}:${x.line} — ${clip(x.reason, 120)}`) : [])])
  return [`Reviewers, last ${days} days (reviews · sent back · builder disagreed · audit misses · post-ship bugs):`, ...shown, ...(rows.length > 12 ? [`+${rows.length - 12} more`] : [])].join("\n")
}

/** A different model from the first reviewer's. */
export const auditorFor = (model: string) => (model === "sonnet" ? "opus" : model === "opus" ? "sonnet" : model === "haiku" ? "sonnet" : "opus")
/** A stable pick: the same PR is always in or always out of the sample at one rate. */
export const sampled = (repo: string, pr: number, rate: number) => rate > 0 && parseInt(createHash("sha1").update(`${repo}#${pr}`).digest("hex").slice(0, 8), 16) / 2 ** 32 < rate

/**
 * review.auditRate: of the PRs whose latest review passed (last 7 days), the sampled share that has since merged gets one review by a different model, from the PR's diff alone.
 * Its high findings are stored as misses of the first reviewer. Silent: nothing is posted and nothing blocks. At most `max` audits a call; a closed PR or an unreadable answer is recorded once and not tried again.
 * ponytail: diff-only read (no checkout, 60k characters), so it can miss what a full review finds; upgrade to a worktree read if the audit proves too shallow.
 */
export async function auditScan(db: DB, d: Pick<Deps, "run" | "claude">, o: { rate: (repo: string) => number; now?: number; max?: number }): Promise<string[]> {
  const now = o.now ?? Date.now(),
    out: string[] = []
  const todo = q<{ repo: string; pr: number; choice: string }>(
    db,
    `SELECT repo, pr, choice FROM reviews r WHERE verdict='pass' AND choice IS NOT NULL AND choice!='none' AND at>=?
    AND at=(SELECT MAX(at) FROM reviews x WHERE x.repo=r.repo AND x.pr=r.pr AND x.verdict IN ('pass','fail')) AND NOT EXISTS (SELECT 1 FROM audits a WHERE a.repo=r.repo AND a.pr=r.pr) ORDER BY at`,
    new Date(now - 7 * 86_400_000).toISOString(),
  ).filter((c) => sampled(c.repo, c.pr, o.rate(c.repo)))
  const ins = db.prepare("INSERT OR IGNORE INTO audits (repo,pr,model,auditor,high,found,at) VALUES (?,?,?,?,?,?,?)")
  for (const c of todo) {
    if (out.length >= (o.max ?? 1)) break
    const st = d.run("gh", ["pr", "view", String(c.pr), "-R", c.repo, "--json", "state,title"])
    if (!st.ok) continue
    let info: { state?: string; title?: string }
    try {
      info = JSON.parse(st.out)
    } catch {
      continue
    }
    const auditor = auditorFor(c.choice),
      at = new Date(now).toISOString()
    if (info.state === "CLOSED") {
      ins.run(c.repo, c.pr, c.choice, auditor, null, null, at)
      continue
    } // closed unmerged: nothing shipped to audit
    if (info.state !== "MERGED") continue
    const diff = d.run("gh", ["pr", "diff", String(c.pr), "-R", c.repo])
    if (!diff.ok) continue
    const r = await d.claude(db, {
      project: bare(c.repo),
      kind: "audit",
      model: auditor,
      args: ["--setting-sources", "project", "--tools", ""],
      prompt: `${ROLE}\n\nNO CHECKOUT this time: the merged PR's diff is below. Judge from it alone, and put each finding on a line of the new file shown in the diff.\n\nPR: ${c.repo}#${c.pr} ${info.title ?? ""}\nDIFF:\n${diff.out.slice(0, 60_000)}`,
    } as Parameters<Deps["claude"]>[1])
    if (!r.ok) continue
    const rep = parseReport(r.text)
    const high = (rep?.findings ?? []).filter((f) => f.severity === "high")
    ins.run(c.repo, c.pr, c.choice, auditor, rep ? high.length : null, rep ? JSON.stringify(high.slice(0, 10).map((f) => ({ path: f.path, line: f.line, problem: clip(f.problem, 300) }))) : null, at)
    out.push(`audit ${c.repo}#${c.pr}: ${c.choice} -> ${auditor}, ${rep ? `${high.length} high` : "unreadable answer"}`)
  }
  return out
}
