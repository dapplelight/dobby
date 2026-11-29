// A bug ticket or a revert that points at a PR Dobby reviewed means that review missed something. Dobby records it, proposes one
// check for later reviews of the repo, and the owner's tap (misscheck <id>) adds it. Opt-in per repo: review.traceMisses.
// States: proposed (card sent, waiting for the tap), ruled (the check is live), dropped (owner: not a miss).
// Each check carries a trigger and its source PR; a review gets only the checks its diff triggers, and a monthly prune drops the idle or noisy ones.
import { matchesGlob } from "node:path"
import type { DB } from "./db.ts"
import { clip, type Buttons } from "./notify.ts"
import { gate } from "./gates.ts"
import type { Settings } from "./reviewer/settings.ts"
import { prRef } from "./plain-words.ts"

type Run = (cmd: string, args: string[], cwd?: string) => { ok: boolean; out: string }
/** Is this ticket a bug report? The keyword guess below by default; review.ts passes the Jev classifier, which falls back to the guess. */
export type Classify = ((title: string, doneWhen: string, project: string, id: number) => Promise<boolean>) & { cached?: (id: number) => boolean | undefined } // cached: a saved verdict, read without a classifier call
const byWords: Classify = async (title) => BUG.test(title)
type MissRow = { id: number; repo: string; pr: number; source: string; what: string; rule: string; verdict: string; state: string; at: string }

const q = <T>(db: DB, sql: string, ...a: unknown[]) => {
  try {
    return db.prepare(sql).all(...a) as T[]
  } catch {
    return [] as T[]
  }
}
export const checksKey = (repo: string) => `review:checks:${repo}`
const CHECK_MAX = 300
const PR_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g
export const BUG = /\b(bug|regress\w*|broke\w*|broken|crash\w*|revert\w*|wrong|fails?|failing|incorrect)\b/i // ponytail: a keyword guess for "this ticket reports a bug"; a missed word only means one miss is not traced
const WORD: Record<string, string> = { pass: "passed", fail: "sent back (and it was merged later)", accepted: "was accepted by the owner" }
const MAX_NEW = 5 // cards per scan

/** The check a bug would become: "Check that a change does not bring back: <the bug's title>". */
export const checkText = (title: string) => clip(`Check that a change does not bring back this bug: ${title.replace(/\s+/g, " ").trim()}`, CHECK_MAX)

/** The newest review Dobby gave this PR (matched on repo name + number: the owner part differs between forks): its verdict and the repo slug it was filed under, or undefined. */
const reviewed = (db: DB, repo: string, pr: number) =>
  q<{ verdict: string; repo: string }>(
    db,
    "SELECT verdict, repo FROM reviews WHERE pr=? AND repo LIKE ? AND verdict IN ('pass','fail','accepted') ORDER BY at DESC LIMIT 1",
    pr,
    `%/${repo.split("/").pop()}`,
  )[0]

const HIT_CLASSIFY_MAX = 10 // classifier calls per scan for tickets that link a PR (hits() runs twice per scan)
/** One scan's classifier for hits(): each ticket asked once, at most HIT_CLASSIFY_MAX calls, then the keyword guess (a slow or down Jev cannot stall the scan). */
function boundedClassify(base: Classify = byWords): Classify {
  const done = new Map<number, boolean>()
  let calls = 0
  return async (title, doneWhen, project, id) => {
    const seen = done.get(id) ?? base.cached?.(id) // a saved verdict costs no call, so it does not use up the cap
    if (seen !== undefined) return seen
    if (calls >= HIT_CLASSIFY_MAX) return byWords(title, doneWhen, project, id)
    calls++
    const v = await base(title, doneWhen, project, id)
    done.set(id, v)
    return v
  }
}

export type Hit = { repo: string; pr: number; source: string; what: string; title: string; revert: boolean }

/** Every repo the owner turned tracing on for: hits from bug tickets (a PR link in the title or done-when) and from revert PRs. */
export async function hits(db: DB, o: { run: Run; repos: string[]; on: (repo: string) => boolean; classify?: Classify; want?: (repo: string) => boolean }, since: string): Promise<Hit[]> {
  const out: Hit[] = []
  // Fix tickets Dobby files on a PR's own branch (onto set) are review rounds, not later bugs.
  for (const t of q<{ id: number; project: string; title: string; done_when: string }>(
    db,
    "SELECT id, project, title, done_when FROM tickets WHERE onto IS NULL AND status!='declined' AND created_at>=? ORDER BY id DESC",
    since,
  )) {
    // newest first, so the classify cap goes to fresh tickets
    const links = [...`${t.title}\n${t.done_when}`.matchAll(PR_URL)].filter((m) => !o.want || o.want(m[1])) // only links into a traced or observed repo
    if (!links.length || !(await (o.classify ?? byWords)(t.title, t.done_when, t.project, t.id))) continue // classify only tickets that name a PR: nothing else becomes a hit
    for (const m of links) out.push({ repo: m[1], pr: Number(m[2]), source: `ticket #${t.id}`, what: `bug ticket #${t.id} "${clip(t.title, 120)}" pointed at it`, title: t.title, revert: false })
  }
  for (const repo of o.repos.filter(o.on)) {
    const l = o.run("gh", ["pr", "list", "-R", repo, "--state", "all", "--limit", "30", "--json", "number,title,body,mergedAt"])
    if (!l.ok) continue
    let prs: { number: number; title: string; body?: string; mergedAt?: string | null }[] = []
    try {
      prs = JSON.parse(l.out)
    } catch {}
    for (const p of prs) {
      if (!/^revert\b/i.test(p.title) || !p.mergedAt) continue // an open or closed-unmerged revert undid nothing
      const n = p.body?.match(/\bReverts\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/i)?.[1] ?? p.title.match(/\(#(\d+)\)"?\s*$/)?.[1] // GitHub's own revert wording, then the squash title it quotes
      if (n)
        out.push({
          repo,
          pr: Number(n),
          source: `revert PR #${p.number}`,
          what: `revert PR #${p.number} undid it`,
          title: p.title
            .replace(/^revert\s+"?/i, "")
            .replace(/\s*\(#\d+\)"?\s*$/, "")
            .replace(/"$/, ""),
          revert: true,
        })
    }
  }
  return out
}

/** Record new misses and send one card each; returns log lines. A miss is one per (PR, source), so a scan never repeats a card. */
export async function traceMisses(
  db: DB,
  o: {
    run: Run
    repos: string[]
    on: (repo: string) => boolean
    observe?: (repo: string) => boolean
    classify?: Classify
    dir?: (repo: string) => string | undefined
    send: (text: string, buttons: Buttons, key: string) => Promise<unknown>
    now?: number
    days?: number
  },
): Promise<string[]> {
  const hitOpts = { ...o, classify: boundedClassify(o.classify) } // observeMisses and hits() share one budget and memo, so a Jev outage costs at most HIT_CLASSIFY_MAX calls per scan
  await observeMisses(db, hitOpts)
  if (!o.repos.some(o.on)) return []
  const out: string[] = await traceCauses(db, o)
  const since = new Date((o.now ?? Date.now()) - (o.days ?? 30) * 86_400_000).toISOString()
  const have = db.prepare("SELECT 1 FROM misses WHERE pr=? AND repo LIKE ? AND source=?")
  const ins = db.prepare("INSERT OR IGNORE INTO misses (repo,pr,source,what,rule,verdict,state,at,paths) VALUES (?,?,?,?,?,?,'proposed',?,?) RETURNING id")
  let sent = 0
  for (const h of await hits(db, { ...hitOpts, want: o.on }, since)) {
    if (sent >= MAX_NEW) break
    if (!o.on(h.repo) || have.get(h.pr, `%/${h.repo.split("/").pop()}`, h.source)) continue
    const rv = reviewed(db, h.repo, h.pr)
    if (!rv) continue // Dobby never reviewed that PR
    const { verdict } = rv
    // a bug ticket must point at merged code (an open PR with a bug is just a review round); a revert implies the merge.
    // The files it changed become the check's trigger (review.checkTriggers).
    const [state = "", ...files] = o
      .run("gh", ["pr", "view", String(h.pr), "-R", h.repo, "--json", "state,files", "--jq", ".state, .files[].path"])
      .out.split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    if (!h.revert && state !== "MERGED") continue
    const rule = checkText(h.title)
    const row = ins.get(rv.repo, h.pr, h.source, h.what, rule, verdict, new Date(o.now ?? Date.now()).toISOString(), JSON.stringify(files.slice(0, 20))) as { id: number } | undefined // ponytail: first 20 files; a wider PR triggers on those only
    if (!row) continue
    sent++
    await o.send(
      `Missed in review: ${prRef(h.title, h.repo, h.pr)}\n\nDobby's review ${WORD[verdict]} this PR, and later ${h.what}.\n\nProposed check for future reviews of ${h.repo}:\n"${rule}"\n\nNothing changes until you tap.`,
      [
        { text: "✅ Add the check", data: `misscheck ${row.id}` },
        { text: "🗑 Not a miss", data: `missdrop ${row.id}` },
      ],
      `miss:${row.id}`,
    )
    out.push(`${h.repo}#${h.pr}: review missed it (${h.source}); check proposed`)
  }
  return out
}

/**
 * gates.traceMisses observe (review.traceMisses off): bug tickets that point at a PR Dobby reviewed are recorded as "would have flagged"
 * in gate_events, once per (PR, source). No card, no misses row, no gh call: revert PRs are only scanned when tracing is on.
 */
async function observeMisses(db: DB, o: { repos: string[]; on: (repo: string) => boolean; observe?: (repo: string) => boolean; classify?: Classify; now?: number; days?: number }) {
  const watch = o.observe
  if (!watch || !o.repos.some(watch)) return
  const since = new Date((o.now ?? Date.now()) - (o.days ?? 30) * 86_400_000).toISOString()
  const seen = db.prepare("SELECT 1 FROM gate_events WHERE gate='traceMisses' AND subject=? AND reason=?")
  for (const h of await hits(db, { run: () => ({ ok: false, out: "" }), repos: [], on: () => false, classify: o.classify, want: watch }, since)) {
    const subject = `pr:${h.repo}#${h.pr}`
    if (o.on(h.repo) || !watch(h.repo) || !reviewed(db, h.repo, h.pr) || seen.get(subject, h.what)) continue
    gate(db, { gate: "traceMisses", mode: "observe", subject, blocked: true, reason: h.what, now: o.now })
  }
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? /
/** The PR number a commit came from: the "(#123)" GitHub puts on a squash title, else GitHub's own commit-to-PR lookup. */
function prOfCommit(run: Run, repo: string, dir: string, sha: string): number | undefined {
  const n =
    run("git", ["log", "-1", "--format=%s", sha], dir).out.match(/\(#(\d+)\)\s*$/)?.[1] ??
    (() => {
      const g = run("gh", ["api", `repos/${repo}/commits/${sha}/pulls`, "--jq", ".[0].number"])
      return g.ok ? g.out.trim() : ""
    })()
  return /^\d+$/.test(n) ? Number(n) : undefined
}

/**
 * The PR that caused the bug a merged fix PR fixes: git blame, in the commit before the fix, of every line the fix changed or removed;
 * the PR that owns most of those lines (not the fix itself). undefined = looked, nothing to blame (no merge commit, only added lines, nothing blamed);
 * null = could not look (gh or git failed, e.g. the clone has not fetched the merge commit yet): retry on a later scan.
 * ponytail: the fix's merge commit and its first parent, so a squash or merge-commit fix is exact and a rebase-merged one sees only its last commit; at most 30 hunks.
 */
export function blameCause(run: Run, repo: string, dir: string, fixPr: number): string | null | undefined {
  const v = run("gh", ["pr", "view", String(fixPr), "-R", repo, "--json", "mergeCommit", "--jq", ".mergeCommit.oid"])
  if (!v.ok) return null
  const oid = v.out.trim()
  if (!/^[0-9a-f]{7,64}$/i.test(oid)) return undefined
  const d = run("git", ["diff", "-U0", "--no-color", "--no-renames", `${oid}^`, oid], dir)
  if (!d.ok) return null
  const shas = new Map<string, number>()
  let path = "",
    hunks = 0
  for (const l of d.out.split("\n")) {
    if (l.startsWith("diff --git ")) path = l.match(/^diff --git a\/(.+) b\/\1$/)?.[1] ?? ""
    else if (l.startsWith("new file mode")) path = "" // all lines added: nothing to blame
    const m = path && hunks < 30 ? l.match(HUNK) : null
    if (!m || m[2] === "0") continue // a hunk that only adds lines blames nothing
    hunks++
    const n = Number(m[2] ?? 1),
      b = run("git", ["blame", "--porcelain", "-L", `${m[1]},${Number(m[1]) + n - 1}`, `${oid}^`, "--", path], dir)
    if (b.ok) for (const h of b.out.matchAll(/^([0-9a-f]{40}) \d+ \d+/gm)) shas.set(h[1], (shas.get(h[1]) ?? 0) + 1)
  }
  const prs = new Map<number, number>()
  for (const [sha, n] of shas) {
    const pr = prOfCommit(run, repo, dir, sha)
    if (pr && pr !== fixPr) prs.set(pr, (prs.get(pr) ?? 0) + n)
  }
  const best = [...prs].sort((a, b) => b[1] - a[1])[0]?.[0]
  return best ? `https://github.com/${repo}/pull/${best}` : undefined
}

const CAUSE_MAX = 5 // tickets traced per scan: each costs a few gh and git calls
/**
 * Post-ship bug tickets (a bug ticket whose own fix PR merged) get tickets.caused_by: the PR its title or done-when links, else the PR git blame
 * names for the lines the fix changed. '' = looked, none found or not a bug (not retried); NULL stays when gh or git failed, so the next scan retries. Only repos with review.traceMisses on and a local clone.
 */
async function traceCauses(db: DB, o: { run: Run; on: (repo: string) => boolean; classify?: Classify; dir?: (repo: string) => string | undefined; now?: number; days?: number }): Promise<string[]> {
  const since = new Date((o.now ?? Date.now()) - (o.days ?? 30) * 86_400_000).toISOString()
  const out: string[] = []
  let examined = 0
  for (const t of q<{ id: number; project: string; title: string; done_when: string; note: string }>(
    db,
    "SELECT id, project, title, done_when, note FROM tickets WHERE status='shipped' AND onto IS NULL AND dup_of IS NULL AND caused_by IS NULL AND note LIKE '%/pull/%' AND created_at>=? ORDER BY id",
    since,
  )) {
    const fix = [...t.note.matchAll(PR_URL)][0]
    if (!fix || !o.on(fix[1])) continue
    if (examined++ >= CAUSE_MAX) break // count tickets classified, bug or not: one scan's classifier (Jev, up to 8 s each), gh and git calls stay bounded
    if (!(await (o.classify ?? byWords)(t.title, t.done_when, t.project, t.id))) {
      db.prepare("UPDATE tickets SET caused_by='' WHERE id=?").run(t.id)
      continue
    } // ponytail: a not-bug verdict (even Jev's keyword fallback) is final, so a Jev outage cannot make every scan classify the same tickets again
    const linked = [...`${t.title}\n${t.done_when}`.matchAll(PR_URL)].find((m) => m[1] === fix[1] && m[2] !== fix[2]) // a PR the ticket names itself wins over blame
    const dir = o.dir?.(fix[1])
    const cause = linked ? `https://github.com/${linked[1]}/pull/${linked[2]}` : dir ? blameCause(o.run, fix[1], dir, Number(fix[2])) : undefined
    if (cause === null) continue // could not look: leave NULL so a later scan retries (ponytail: a ticket that always fails keeps one of the CAUSE_MAX slots each scan)
    db.prepare("UPDATE tickets SET caused_by=? WHERE id=?").run(cause ?? "", t.id)
    if (cause) out.push(`ticket #${t.id}: bug caused by ${cause}`)
  }
  return out
}

const missById = (db: DB, id: number) => q<MissRow & { paths: string | null }>(db, "SELECT * FROM misses WHERE id=?", id)[0]

/**
 * A live check. id = its misses row (the reviewer cites `[check <id>]`). Trigger: paths (globs: the files the missed PR changed), else
 * words (from the bug's title, looked for in the diff's changed lines); neither = untriggered. source = the missed PR's link.
 * fires = reviews it was put in, catches = reviews with a finding citing it, last = its newest fire: what the monthly prune reads.
 */
export type Check = { id: number; text: string; source: string; paths: string[]; words: string[]; added?: string; fires: number; catches: number; last?: string }
const prUrl = (repo: string, pr: number) => `https://github.com/${repo}/pull/${pr}`
export const STOP = new Set([
  "after",
  "before",
  "when",
  "with",
  "from",
  "that",
  "this",
  "into",
  "then",
  "than",
  "does",
  "should",
  "still",
  "again",
  "about",
  "also",
  "only",
  "some",
  "have",
  "been",
  "were",
  "will",
  "cannot",
  "while",
  "every",
  "there",
  "their",
  "what",
  "which",
  "where",
  "issue",
  "error",
  "page",
  "check",
  "change",
  "bring",
  "back",
])
/** Trigger words from a bug title: words of 4+ letters that are not bug words or filler, at most 5. */
const triggerWords = (title: string) =>
  // ponytail: naive word pick; owner-edited triggers when this proves noisy
  [...new Set(title.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? [])].filter((w) => !STOP.has(w) && !BUG.test(w)).slice(0, 5)

const save = (db: DB, repo: string, list: Check[]) => db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(checksKey(repo), JSON.stringify(list))

/** The owner's tap on a card: add the check (newest first, deduped, capped) or drop the miss. */
export function tapMiss(db: DB, kind: "misscheck" | "missdrop", id: number, max: (repo: string) => number, now = Date.now()): string {
  const m = missById(db, id)
  if (!m) return `no miss #${id}`
  if (m.state !== "proposed") return `Miss #${id} is already ${m.state}.`
  if (kind === "missdrop") {
    db.prepare("UPDATE misses SET state='dropped' WHERE id=?").run(id)
    return `Dropped: no check added for ${m.repo}.`
  }
  let paths: string[] = []
  try {
    paths = (JSON.parse(m.paths ?? "[]") as unknown[]).filter((p): p is string => typeof p === "string")
  } catch {}
  const words = paths.length ? [] : triggerWords(m.rule.replace(/^Check that a change does not bring back this bug:\s*/, ""))
  const c: Check = { id, text: m.rule, source: prUrl(m.repo, m.pr), paths, words, added: new Date(now).toISOString(), fires: 0, catches: 0 }
  save(db, m.repo, [c, ...checksFor(db, m.repo).filter((x) => x.text !== m.rule)].slice(0, max(m.repo)))
  db.prepare("UPDATE misses SET state='ruled' WHERE id=?").run(id)
  return `Check added for ${m.repo}: later reviews look for it when ${paths.length ? `the diff touches ${paths.length} file(s) the missed PR changed` : words.length ? `the diff has: ${words.join(", ")}` : "any review runs"}. "${m.rule}"`
}

/** The checks the owner approved for a repo, newest first. A plain-text entry (saved before triggers) becomes an untriggered check; its id and source come from its misses row. */
export function checksFor(db: DB, repo: string): Check[] {
  let raw: unknown[] = []
  try {
    raw = JSON.parse((db.prepare("SELECT v FROM kv WHERE k=?").get(checksKey(repo)) as { v: string } | undefined)?.v ?? "[]")
  } catch {
    return []
  }
  return raw.flatMap((c): Check[] => {
    if (typeof c === "string") {
      const m = q<{ id: number; repo: string; pr: number }>(db, "SELECT id, repo, pr FROM misses WHERE rule=? AND state='ruled' ORDER BY id DESC LIMIT 1", c)[0]
      return [{ id: m?.id ?? 0, text: c, source: m ? prUrl(m.repo, m.pr) : "", paths: [], words: [], fires: 0, catches: 0 }]
    }
    const o = c as Partial<Check>
    return o && typeof o.text === "string"
      ? [{ ...o, id: Number(o.id) || 0, text: o.text, source: o.source ?? "", paths: o.paths ?? [], words: o.words ?? [], fires: o.fires ?? 0, catches: o.catches ?? 0 }]
      : []
  })
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/**
 * The checks one review gets (review.checkTriggers): a check whose path glob matches a changed file or whose word is in the diff's
 * added or removed lines; untriggered ones by review.untriggeredChecks. Triggered first, then newest first, at most maxChecksPerReview.
 */
export function pickChecks(all: Check[], files: string[], diff: string, s: Pick<Settings, "checkTriggers" | "untriggeredChecks" | "maxChecksPerReview">): Check[] {
  if (!s.checkTriggers) return all.slice(0, s.maxChecksPerReview)
  const changed = diff
    .split("\n")
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)( |$)/.test(l))
    .join("\n")
  const fired = all.filter((c) => c.paths.some((g) => files.some((f) => matchesGlob(f, g))) || c.words.some((w) => new RegExp(`\\b${escRe(w)}\\b`, "i").test(changed)))
  const loose = s.untriggeredChecks === "always" ? all.filter((c) => !c.paths.length && !c.words.length) : []
  return [...fired, ...loose].slice(0, s.maxChecksPerReview)
}

/** The ids of the given checks that a finding cites (`[check <id>]` in its problem or trigger). */
export const citedChecks = (findings: { problem: string; trigger?: string }[], given: Check[]) => {
  const ids = new Set(findings.flatMap((f) => [...`${f.problem} ${f.trigger ?? ""}`.matchAll(/\[check (\d+)\]/gi)].map((m) => Number(m[1]))))
  return given.filter((c) => c.id && ids.has(c.id)).map((c) => c.id)
}

/** Count a fire (the check went into a review prompt) or a catch (a finding cited it) on these checks. */
export function bumpChecks(db: DB, repo: string, ids: number[], what: "fires" | "catches", now = Date.now()) {
  if (!ids.length) return
  const at = new Date(now).toISOString()
  save(
    db,
    repo,
    checksFor(db, repo).map((c) => (!ids.includes(c.id) ? c : what === "fires" ? { ...c, fires: c.fires + 1, last: at } : { ...c, catches: c.catches + 1 })),
  )
}

/** Checks the prune removes: idle pruneIdleDays (no fire since, or since added), or pruneFiresNoCatch fires with no catch. A check with no dates is never idle. */
export function pruneable(all: Check[], s: Pick<Settings, "pruneIdleDays" | "pruneFiresNoCatch">, now = Date.now()) {
  return all.flatMap((c) => {
    const seen = Date.parse(c.last ?? c.added ?? "")
    const why = c.fires >= s.pruneFiresNoCatch && !c.catches ? `${c.fires} fires, no catch` : now - seen >= s.pruneIdleDays * 86_400_000 ? `idle ${Math.floor((now - seen) / 86_400_000)} days` : ""
    return why ? [{ check: c, why }] : []
  })
}

const MONTH = 30 * 86_400_000
/**
 * review.pruneChecks, at most once a month per repo. observe = one gate_events "would-block" row naming what would go;
 * enforce = those checks are removed and one card lists each with its source PR (the owner re-adds one by tapping a new miss card). No model call.
 */
export async function pruneChecks(
  db: DB,
  o: { repos: string[]; settings: (repo: string) => Pick<Settings, "pruneChecks" | "pruneIdleDays" | "pruneFiresNoCatch">; send: (text: string, key: string) => Promise<unknown>; now?: number },
): Promise<string[]> {
  const now = o.now ?? Date.now(),
    out: string[] = []
  for (const repo of o.repos) {
    const s = o.settings(repo),
      atKey = `review:checks:pruned:${repo}`
    if (s.pruneChecks === "off") continue
    const all = checksFor(db, repo)
    if (!all.length || now - Number((db.prepare("SELECT v FROM kv WHERE k=?").get(atKey) as { v: string } | undefined)?.v ?? 0) < MONTH) continue
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(atKey, String(now))
    const go = pruneable(all, s, now)
    if (!go.length) continue
    const lines = go.map((g) => `- [check ${g.check.id}] ${clip(g.check.text, 160)} (${g.why}${g.check.source ? `; from ${g.check.source}` : ""})`)
    if (s.pruneChecks === "observe") {
      gate(db, { gate: "pruneChecks", mode: "observe", subject: `repo:${repo}`, blocked: true, reason: `would prune ${go.length}: ${lines.join(" ")}`, now })
      out.push(`${repo}: ${go.length} miss check(s) would be pruned (review.pruneChecks observe)`)
      continue
    }
    const drop = new Set(go.map((g) => g.check))
    save(
      db,
      repo,
      all.filter((c) => !drop.has(c)),
    )
    await o.send(
      `🧹 Miss checks pruned · ${repo}\n\n${go.length} check(s) stopped earning their place in reviews and were removed:\n${lines.join("\n")}`,
      `misscheck-prune:${repo}:${new Date(now).toISOString().slice(0, 7)}`,
    )
    out.push(`${repo}: pruned ${go.length} miss check(s)`)
  }
  return out
}

/** For the scoreboard: misses found since `since`, and how many became a check. */
export function missCounts(db: DB, since: string) {
  const r = q<{ n: number; ruled: number }>(db, "SELECT count(*) n, coalesce(sum(state='ruled'), 0) ruled FROM misses WHERE at>=? AND state!='dropped'", since)[0]
  return { missed: r?.n ?? 0, checksAdded: r?.ruled ?? 0 }
}
