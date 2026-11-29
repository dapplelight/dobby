// Other open PRs: which of them will conflict with this one, and which do the same thing. Standalone (node only) like settings.ts.
// Conflict = both PRs change the same base lines (or add at the same spot) in one file, the way git would stop a merge.
// Duplicate = shared ticket reference, similar title, or the same files with the same hunks.

export type PrFile = { path: string; patch?: string; lines: number }
export type OpenPr = { number: number; title: string; body?: string; isDraft?: boolean; files: PrFile[] }
export type Hit = { pr: OpenPr; conflicts: { path: string; hunks: number }[]; duplicate: string }
type RunFn = (cmd: string, args: string[]) => { ok: boolean; out: string }
export type OverlapOpts = { maxPrs: number; similarity: number }

/** Changed spans of the OLD side of a patch, doubled so an insertion point sits between lines: delete a..b = [2a-1, 2b+1], insert before n = [2n-1, 2n-1]. */
export function changedRanges(patch = ""): [number, number][] {
  const out: [number, number][] = []
  let old = 0,
    start = 0,
    dels = 0,
    adds = false
  const flush = () => {
    if (dels || adds) out.push(dels ? [2 * start - 1, 2 * (start + dels - 1) + 1] : [2 * start - 1, 2 * start - 1])
    dels = 0
    adds = false
  }
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+/.exec(l)
    if (h) {
      flush()
      old = Number(h[1]) + (h[2] === "0" ? 1 : 0)
      continue
    }
    if (l.startsWith("\\")) continue
    if (l.startsWith("-") || l.startsWith("+")) {
      if (!dels && !adds) start = old
      if (l[0] === "-") {
        ;(dels++, old++)
      } else adds = true
    } else {
      flush()
      old++
    }
  }
  flush()
  return out
}

/** Files both PRs change on the same lines, with how many of `a`'s hunks collide. A file without a patch (binary, too large) counts as one unknown hunk. */
function conflictsBetween(a: PrFile[], b: PrFile[]) {
  const theirs = new Map(b.map((f) => [f.path, f]))
  const out: { path: string; hunks: number }[] = []
  for (const f of a) {
    const g = theirs.get(f.path)
    if (!g) continue
    if (f.patch === undefined || g.patch === undefined) {
      out.push({ path: f.path, hunks: 0 })
      continue
    }
    const other = changedRanges(g.patch)
    const hunks = changedRanges(f.patch).filter(([lo, hi]) => other.some(([x, y]) => lo <= y && x <= hi)).length
    if (hunks) out.push({ path: f.path, hunks })
  }
  return out
}

const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2),
  )
const jaccard = <T>(a: Set<T>, b: Set<T>) => {
  const n = [...a].filter((x) => b.has(x)).length
  return n / (a.size + b.size - n || 1)
}
/** Ticket numbers a PR names ("closes #12", "ticket #12"). */
const refs = (p: { title: string; body?: string }) => new Set([...`${p.title}\n${p.body ?? ""}`.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|ticket|issue)\s+#(\d+)/gi)].map((m) => m[1]))

/** Why these two PRs look like the same work ("" = they do not). */
function duplicateReason(me: OpenPr, o: OpenPr, shared: { path: string }[], similarity: number) {
  const ref = [...refs(me)].find((r) => refs(o).has(r))
  if (ref) return `same ticket #${ref}`
  const [a, b] = [words(me.title), words(o.title)]
  if (Math.min(a.size, b.size) >= 2 && jaccard(a, b) >= similarity) return "similar title"
  const mine = new Set(me.files.map((f) => f.path)),
    theirs = new Set(o.files.map((f) => f.path))
  if (mine.size && jaccard(mine, theirs) >= 0.8 && shared.length === [...mine].filter((p) => theirs.has(p)).length) return "same files, same lines"
  return ""
}

/** Order for merging: ready before draft, small before large (less to rebase), older first. */
const order = (a: OpenPr, b: OpenPr) => Number(!!a.isDraft) - Number(!!b.isDraft) || size(a) - size(b) || a.number - b.number
const size = (p: OpenPr) => p.files.reduce((n, f) => n + f.lines, 0)

export const findOverlaps = (me: OpenPr, others: OpenPr[], o: OverlapOpts): Hit[] =>
  others
    .filter((p) => p.number !== me.number)
    .flatMap((pr) => {
      const conflicts = conflictsBetween(me.files, pr.files)
      const duplicate = duplicateReason(me, pr, conflicts, o.similarity)
      return conflicts.length || duplicate ? [{ pr, conflicts, duplicate }] : []
    })

const t = (s: string) => s.replace(/\s+/g, " ").slice(0, 80).replaceAll("`", "'")
/** The walkthrough section: who conflicts, who duplicates, and a merge order. "" = nothing to warn about. */
export function overlapSection(me: OpenPr, hits: Hit[]) {
  if (!hits.length) return ""
  const rows = hits.slice(0, 10).map(({ pr, conflicts, duplicate }) => {
    // ponytail: 10 rows; the walkthrough has a size limit
    const files = conflicts.slice(0, 5).map((c) => `\`${t(c.path)}\`${c.hunks ? ` (${c.hunks} hunk${c.hunks > 1 ? "s" : ""})` : " (changed in both; diff too large to compare)"}`)
    if (conflicts.length > 5) files.push(`+${conflicts.length - 5} more files`)
    return `- #${pr.number} "${t(pr.title)}"${pr.isDraft ? " (draft)" : ""}: ${[files.length && `conflicts in ${files.join(", ")}`, duplicate && `possible duplicate (${duplicate})`].filter(Boolean).join("; ")}`
  })
  const conflicting = [me, ...hits.filter((h) => h.conflicts.length).map((h) => h.pr)].sort(order)
  const tail =
    conflicting.length > 1
      ? `\nSuggested merge order: ${conflicting.map((p) => `#${p.number}${p === me ? " (this PR)" : ""}`).join(", ")}. After each merge the next one rebases and re-resolves its conflicts.`
      : ""
  const dup = hits.some((h) => h.duplicate) ? "\nFor a duplicate: keep one PR and close the other before either merges." : ""
  const text = `**Other open PRs** (conflicts and duplicates)\n${rows.join("\n")}${hits.length > 10 ? `\n+${hits.length - 10} more` : ""}${tail}${dup}`
  return text.length > SECTION_MAX ? `${text.slice(0, SECTION_MAX)}\n… (section cut)` : text // the walkthrough head is never trimmed, so this section must stay small
}
const SECTION_MAX = 4000

/**
 * The section for one PR against the repo's other open PRs on the same base branch. Reads titles, bodies and diffs through gh
 * (argument arrays only). Any gh failure = "" (no warning, never a failed review).
 */
export function openPrOverlap(run: RunFn, repo: string, pr: number, mine: { title: string; body?: string; baseRefName: string; isDraft?: boolean }, o: OverlapOpts) {
  const list = run("gh", ["pr", "list", "-R", repo, "--state", "open", "--base", mine.baseRefName, "--limit", "100", "--json", "number,title,body,isDraft,files"])
  if (!list.ok) return ""
  let rows: { number: number; title: string; body?: string; isDraft?: boolean; files?: { path: string; additions: number; deletions: number }[] }[]
  try {
    rows = JSON.parse(list.out)
  } catch {
    return ""
  }
  const patches = (n: number): PrFile[] | null => {
    const r = run("gh", ["api", "--paginate", `repos/${repo}/pulls/${n}/files`, "--jq", ".[] | {path: .filename, patch: .patch, lines: (.additions + .deletions)}"])
    if (!r.ok) return null
    try {
      return r.out
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const f = JSON.parse(l) as { path: string; patch?: string | null; lines: number }
          return { path: f.path, patch: f.patch ?? undefined, lines: f.lines }
        })
    } catch {
      return null
    }
  }
  const mineFiles = patches(pr)
  if (!mineFiles) return ""
  const me: OpenPr = { number: pr, title: mine.title, body: mine.body, isDraft: mine.isDraft, files: mineFiles }
  const paths = new Set(mineFiles.map((f) => f.path))
  const others = rows
    .filter((r) => r.number !== pr)
    .map((r): OpenPr => ({ number: r.number, title: r.title, body: r.body, isDraft: r.isDraft, files: (r.files ?? []).map((f) => ({ path: f.path, lines: f.additions + f.deletions })) }))
  // only PRs sharing a file need their diffs read (the cap bounds the gh calls); the rest can only be duplicates by ticket or title
  const sharing = others.filter((p) => p.files.some((f) => paths.has(f.path))).slice(0, o.maxPrs)
  for (const p of sharing) p.files = patches(p.number) ?? p.files
  return overlapSection(me, findOverlaps(me, others, o))
}
