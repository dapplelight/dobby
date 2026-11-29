import { wordClip } from "./plain-words.ts"
// The verification scoreboard (#1737): how often shipped work was undone, turned down, or flagged for nothing. Zero tokens: counts of rows
// Dobby already has. Added to the Monday brief's "This week" once verifyBoard.enabled is on (default off). (view.ts scoreboard = the PR counts.)
// ponytail: a revert is a `misses` row from a revert PR (so it needs review.traceMisses or gates.traceMisses observe); no row = no revert counted.
import type { DB } from "./db.ts"

const PR = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/
const q = <T>(db: DB, sql: string, ...a: unknown[]) => {
  try {
    return db.prepare(sql).all(...a) as T[]
  } catch {
    return [] as T[]
  }
}

export type Board = {
  days: number
  bugs: { ticket: number; cause: string }[]
  shipped: number
  reverts: number
  declines: number
  clean: number
  flagged: number
  bySize: { size: string; clean: number; flagged: number }[]
}

/**
 * Last `days` days. Clean PR = a shipped ticket's PR with no miss traced to it. False alarm = the reviewer's blocking call on a clean PR was overruled: its last head still
 * drew a fail but the PR shipped, or one of its findings was dismissed. A fail that a fix round fixed is a correct catch. By size, so a big PR that drew a finding is compared with other big clean PRs and not with one-line fixes.
 */
export function board(db: DB, days = 30, now = Date.now()): Board {
  const since = new Date(now - days * 86_400_000).toISOString()
  const t = q<{ size: string; note: string | null }>(db, "SELECT size, note FROM tickets WHERE status='shipped' AND onto IS NULL AND dup_of IS NULL AND updated_at>=?", since)
  const declines = q<{ n: number }>(db, "SELECT COUNT(*) n FROM tickets WHERE status='declined' AND onto IS NULL AND dup_of IS NULL AND updated_at>=?", since)[0]?.n ?? 0
  const reverts = q<{ n: number }>(db, "SELECT COUNT(*) n FROM misses WHERE source LIKE 'revert%' AND state!='dropped' AND at>=?", since)[0]?.n ?? 0
  const bugs = q<{ ticket: number; cause: string }>(db, "SELECT id ticket, caused_by cause FROM tickets WHERE status='shipped' AND caused_by!='' AND updated_at>=? ORDER BY id", since) // post-ship bug tickets with the PR that caused them (misses.ts blameCause)
  const sizes = new Map<string, { size: string; clean: number; flagged: number }>()
  for (const x of t) {
    const m = x.note?.match(PR)
    if (!m) continue
    const name = m[1].split("/").pop()!,
      pr = Number(m[2])
    if (q(db, "SELECT 1 FROM misses WHERE pr=? AND repo LIKE ? AND state!='dropped'", pr, `%/${name}`).length) continue
    const s = sizes.get(x.size) ?? sizes.set(x.size, { size: x.size, clean: 0, flagged: 0 }).get(x.size)!
    s.clean++
    // fail then fixed then pass is a correct catch, not a false alarm: flag only a final head that still failed (or was 'Accept anyway'-ed, which rewrites its fail row to 'accepted'), or a blocking (high/medium) finding the owner dismissed. error/skip/running rows are ignored so they never hide a fail.
    const last = q<{ verdict: string }>(db, "SELECT verdict FROM reviews WHERE pr=? AND repo LIKE ? AND verdict IN ('pass','fail','accepted') ORDER BY at DESC, rowid DESC LIMIT 1", pr, `%/${name}`)[0]
    if (
      (last && last.verdict !== "pass") ||
      q(db, "SELECT 1 FROM findings WHERE pr=? AND repo LIKE ? AND severity IN ('high','medium') AND state IN ('dismissed','ruled') LIMIT 1", pr, `%/${name}`).length
    )
      s.flagged++
  }
  const bySize = [...sizes.values()].sort((a, b) => a.size.localeCompare(b.size))
  return { days, bugs, shipped: t.length, reverts, declines, clean: bySize.reduce((n, s) => n + s.clean, 0), flagged: bySize.reduce((n, s) => n + s.flagged, 0), bySize }
}

const pct = (a: number, n: number) => (n ? `${Math.round((100 * a) / n)}%` : "-")
/** One plain line: "Scoreboard, 30 days: 14 shipped, 1 reverted (7%), 2 declined; reviewer false alarms 3 of 10 clean PRs (30%; S 1/6, M 2/4)". */
export function verifyBoardLine(db: DB, days = 30, now = Date.now()): string {
  const b = board(db, days, now)
  const sizes = b.bySize.map((s) => `${s.size} ${s.flagged}/${s.clean}`).join(", ")
  return `Scoreboard, ${b.days} days: ${b.shipped} shipped, ${b.reverts} reverted (${pct(b.reverts, b.shipped)}), ${b.declines} declined; reviewer false alarms ${b.flagged} of ${b.clean} clean PRs (${pct(b.flagged, b.clean)}${sizes ? `; ${sizes}` : ""})${b.bugs.length ? `; ${b.bugs.length} post-ship bug(s) traced to their cause (${b.bugs.map((x) => `#${x.ticket} from ${x.cause.replace(/^https:\/\/github\.com\/|\/pull\//g, (m) => (m === "/pull/" ? "#" : ""))}`).join(", ")})` : ""}`
}

export type FailMerge = { repo: string; pr: number; ticket: number; url: string }
/** Was this PR's last finished review (pass, fail or accepted; error/skip/running rows ignored) a fail? An owner's Accept anyway rewrites the fail row to 'accepted', so only an unaccepted fail counts. */
export const lastReviewFailed = (db: DB, repo: string, pr: number) =>
  q<{ verdict: string }>(db, "SELECT verdict FROM reviews WHERE pr=? AND repo=? AND verdict IN ('pass','fail','accepted') ORDER BY at DESC, rowid DESC LIMIT 1", pr, repo)[0]?.verdict === "fail"

/** Shipped (merged) PRs of the last `days` days whose last finished review failed: the merge gate (src/merge.ts landPr) should never let one through. ponytail: Dobby tickets only; a PR merged by hand has no ticket row. */
export function mergedOnFail(db: DB, days = 7, now = Date.now()): FailMerge[] {
  const since = new Date(now - days * 86_400_000).toISOString()
  const out: FailMerge[] = []
  for (const x of q<{ id: number; note: string | null }>(db, "SELECT id, note FROM tickets WHERE status='shipped' AND onto IS NULL AND dup_of IS NULL AND updated_at>=? ORDER BY id", since)) {
    const m = x.note?.match(PR)
    if (m && lastReviewFailed(db, m[1], Number(m[2]))) out.push({ repo: m[1], pr: Number(m[2]), ticket: x.id, url: m[0] })
  }
  return out
}

/** "Merged while the last review failed, 7 days: 2 (o/tally#4, o/tally#9)". */
export function mergedOnFailLine(db: DB, days = 7, now = Date.now()): string {
  const l = mergedOnFail(db, days, now)
  if (!l.length) return `No pull request merged with a failed review in the last ${days} days.`
  // titles, not bare numbers: the ticket each PR came from names it
  const name = (x: { repo: string; pr: number; ticket: number }) => {
    const t = db.prepare("SELECT title FROM tickets WHERE id=?").get(x.ticket) as { title: string } | undefined
    return t ? `${wordClip(t.title, 50)} (${x.repo.split("/").pop()} PR ${x.pr})` : `A pull request (${x.repo.split("/").pop()} PR ${x.pr})`
  }
  return `${l.length} pull request${l.length === 1 ? "" : "s"} merged in the last ${days} days although the last review failed: ${l.slice(0, 3).map(name).join(", ")}${l.length > 3 ? `, +${l.length - 3} more` : ""}.`
}
