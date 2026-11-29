// Token savings: small pure helpers behind config keys (ticketBudget, retryLimit, builderContextCeiling, shipPreflight, sameFailure,
// harnessInstall, freshRetries, recoverOutput). Every key is off when absent, so Dobby behaves as before until the owner's config turns it on.
import { sizeOf } from "./sizes.ts"
import { classifyRemote, commandWords, needsLine } from "./detect.ts"
import { existsSync, closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { config, planSinceMs, planUsdPerWeekPct } from "./config.ts"
import { kvGet, logRun, type DB } from "./db.ts"
import { toCall } from "./usage.ts"
import { loginShell } from "./shell.ts"
import { samlUrl } from "./repo-rights.ts"

/** A run ended at the context ceiling has this reason; it does not count as a build. */
export const CEILING = "context ceiling"
/** The reason a selfCheck run (src/builder-checks.ts) is logged with: one more turn of the same build, not a build against the retry cap. */
export const SELF_CHECK = "self-check"
/** A run that ended on Claude's plan limit has this reason prefix: not a build attempt, not a failure of the work. */
export const LIMIT_HIT = "plan limit hit"
/** SQL on runs.reason (for a table alias, replace "reason"): a run that does not count as a build against the cap (ended at the context ceiling, on the plan limit, or a self-check). */
export const notABuild = (col = "reason") => `COALESCE(${col},'') NOT LIKE '${CEILING}%' AND COALESCE(${col},'') NOT LIKE '${SELF_CHECK}%' AND COALESCE(${col},'') NOT LIKE '${LIMIT_HIT}%'`

// ---- 1. ticket budget ------------------------------------------------------------------------------------------------------------
/** API-$ per 1% of the week with nothing measured: ticketBudget.usdPerWeekPoint, else the plan's (pacing.plan; config.ts planUsdPerWeekPct). */
const usdPerPoint = () => planUsdPerWeekPct()
/** API-$ per 1% of the week: the median of this install's own readings (usage_steps, the last 50, at least 5), else usdPerPoint(). */
export function usdPerPointFor(db: DB, since = planSinceMs()): number {
  try {
    const xs = (db.prepare("SELECT usd_per_pct u FROM usage_steps WHERE win='week' AND usd_per_pct>0 AND at>=? ORDER BY at DESC LIMIT 50").all(since) as { u: number }[])
      .map((x) => x.u)
      .sort((a, b) => a - b)
    if (xs.length >= 5) return xs[Math.floor(xs.length / 2)]
  } catch {} // no usage tables yet
  return usdPerPoint()
}
/** Dollars spent on a ticket since the owner last queued it by hand (kv cost-base holds the earlier total). */
export function ticketUsd(db: DB, id: number): number {
  const sum = (db.prepare("SELECT COALESCE(SUM(cost_usd),0) s FROM runs WHERE ticket=?").get(id) as { s: number }).s
  return Math.max(0, sum - Number(kvGet(db, `cost-base:${id}`) ?? 0))
}
export const weekPoints = (usd: number, per = usdPerPoint()) => usd / per

// ---- 1b. cost per PR -------------------------------------------------------------------------------------------------------------
export const PR_RE = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/
const STAGE_OF: Record<string, string> = { pm: "Planning", brainstorm: "Planning", explain: "Planning", design: "Planning", build: "Build", check: "Tester", test: "Tester", smoke: "Tester" }
export type PrCost = { stages: { name: string; usd: number; runs: number; rounds?: number }[]; usd: number; weekPct: number }
/** What a ticket's PR cost: its runs, its fix tickets' runs (onto = its branch) and its reviews' heads. `url` overrides the PR link in the note (read-only SQL). */
export function prCost(db: DB, id: number, url?: string): PrCost {
  const t = db.prepare("SELECT branch, note FROM tickets WHERE id=?").get(id) as { branch: string | null; note: string | null } | undefined
  const ids = [id, ...(t?.branch ? (db.prepare("SELECT id FROM tickets WHERE onto=?").all(t.branch) as { id: number }[]).map((r) => r.id) : [])]
  const by = new Map<string, { usd: number; runs: number; rounds?: number }>(["Planning", "Build", "Tester", "Review"].map((n) => [n, { usd: 0, runs: 0 }]))
  for (const r of db.prepare(`SELECT kind, COALESCE(cost_usd,0) c FROM runs WHERE ticket IN (${ids.map(() => "?").join(",")})`).all(...ids) as { kind: string; c: number }[]) {
    const n = STAGE_OF[r.kind] ?? "Other",
      g = by.get(n) ?? by.set(n, { usd: 0, runs: 0 }).get(n)!
    g.usd += r.c
    g.runs++
  }
  by.get("Build")!.rounds = by.get("Build")!.runs
  const m = (url ?? t?.note ?? "").match(PR_RE)
  const rv = by.get("Review")!
  if (m)
    for (const r of db.prepare("SELECT repo, COALESCE(cost,0) c FROM reviews WHERE pr=?").all(Number(m[2])) as { repo: string; c: number }[])
      if (r.repo === m[1] || r.repo.split("/")[1] === m[1].split("/")[1]) ((rv.usd += r.c), rv.runs++)
  rv.rounds = rv.runs
  const stages = [...by].filter(([n, g]) => n !== "Other" || g.usd || g.runs).map(([name, g]) => ({ name, ...g }))
  const usd = stages.reduce((a, g) => a + g.usd, 0)
  return { stages, usd, weekPct: weekPoints(usd) }
}
/** The PR comment (marker first, so a later run finds and updates it). Plan mode: % of the week; API-key mode: dollars. */
export const COST_MARK = "<!-- dobby-cost -->"
/** Money the way the PR cost comment writes it: % of the week on a plan, dollars with an API key; tiny amounts read `<0.01%` / `<$0.01`. */
export const moneyText = (usd: number, apiKey: boolean) =>
  apiKey ? (usd > 0 && usd < 0.005 ? "<$0.01" : `$${usd.toFixed(2)}`) : usd > 0 && weekPoints(usd) < 0.005 ? "<0.01%" : `${weekPoints(usd).toFixed(2)}%`
/**
 * The owner's "🔴 Review failed" card line: `Fix rounds so far: 14 · 3.20% of your week` (API-key billing: `· $12.40`). Rounds = the PR's fix tickets (automatic and the owner's 🛠 Fix it);
 * cost = Build runs of the PR's tickets and its review heads. "" with no rounds; rounds alone when the cost is unknown. Under 45 characters for the smallest phone.
 */
export function fixRoundsLine(db: DB, repo: string, pr: number, branch: string | null | undefined, apiKey: boolean): string {
  if (!branch) return ""
  const rounds = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE onto=? AND title LIKE 'Fix %'").get(branch) as { n: number }).n
  if (!rounds) return ""
  const ids = (db.prepare("SELECT id FROM tickets WHERE branch=? OR onto=?").all(branch, branch) as { id: number }[]).map((r) => r.id)
  const build = ids.length ? (db.prepare(`SELECT COALESCE(SUM(cost_usd),0) s FROM runs WHERE kind='build' AND ticket IN (${ids.map(() => "?").join(",")})`).get(...ids) as { s: number }).s : 0
  const review = (db.prepare("SELECT COALESCE(SUM(cost),0) s FROM reviews WHERE pr=? AND repo LIKE ?").get(pr, `%/${repo.split("/").pop()}`) as { s: number }).s
  const usd = build + review
  return `Fix rounds so far: ${rounds}${usd > 0 ? ` · ${moneyText(usd, apiKey)}${apiKey ? "" : " of your week"}` : ""}`
}
export function prCostText(c: PrCost, apiKey: boolean): string {
  const f = (usd: number) => moneyText(usd, apiKey)
  const runs = (g: PrCost["stages"][number]) =>
    g.name === "Build"
      ? g.rounds! > 1
        ? `${g.runs} (${g.rounds! - 1} fix round${g.rounds! > 2 ? "s" : ""})`
        : `${g.runs}`
      : g.name === "Review"
        ? `${g.runs} head${g.runs === 1 ? "" : "s"}`
        : `${g.runs}`
  return [
    COST_MARK,
    `**Cost of this PR:** ${f(c.usd)}${apiKey ? "" : " of your week"}`,
    "| Stage | Cost | Runs |",
    "|---|---|---|",
    ...c.stages.map((g) => `| ${g.name} | ${f(g.usd)} | ${runs(g)} |`),
  ].join("\n")
}
/** The cap in week points for this size, or undefined when the budget is off. */
const budgetCap = (size: string, project?: string) => sizeOf(size, project)?.budget ?? config().ticketBudget?.[size]
/** "Give it 50% more" on the over-budget card: this ticket's cap times this, once (kv budget-more:<id>). */
const BUDGET_MORE = 1.5
export const budgetRaised = (db: DB, id: number) => !!kvGet(db, `budget-more:${id}`)
/** The ticket's spend and cap in week points (its one raise included), or null when the budget is off for its size. */
export function budgetState(db: DB, t: { id: number; size: string; project?: string }): { pts: number; cap: number; raised: boolean } | null {
  const base = budgetCap(t.size, t.project)
  if (base === undefined) return null
  const raised = budgetRaised(db, t.id)
  return { pts: weekPoints(ticketUsd(db, t.id), usdPerPointFor(db)), cap: Math.round((raised ? base * BUDGET_MORE : base) * 100) / 100, raised }
}
/** "" when the ticket may go on, else the owner-facing reason (it starts "over its budget": the card and the inbox read that). */
export function overBudget(db: DB, t: { id: number; size: string; project?: string }): string {
  const s = budgetState(db, t)
  return s && s.pts >= s.cap
    ? `over its budget: it has used ${s.pts.toFixed(2)}% of the week and a size ${t.size} ticket is capped at ${s.cap}%${s.raised ? " (after 50% more once)" : ""}. Stopped so it does not keep spending; the work so far is on its branch`
    : ""
}
/** The over-budget card's words and buttons. The raise is offered once: a second time over, its button goes and the card says so. */
export function overBudgetCard(id: number, s: { pts: number; cap: number; raised: boolean }, size: string, branch: string) {
  const text = `used ${s.pts.toFixed(2)}% of the week, this ticket's cap is ${s.cap}% (size ${size}). Work so far is saved on ${branch}.${s.raised ? " Already had 50% more once." : ""}`
  const buttons = [
    ...(s.raised ? [] : [{ text: "➕ Give it 50% more", data: `budgetmore ${id}` }]),
    { text: "✂️ Split the rest", data: `splitrest ${id}` },
    { text: "🙋 Take over", data: `takeover ${id}` },
    { text: "✖️ Drop", data: `decline ${id}` },
  ]
  return { text, buttons }
}
/** A ticket the owner was handed because it ran over its budget (status failed, note "needs you: over its budget..."). */
export const isOverBudget = (t: { status: string; note?: string | null }) => t.status === "failed" && /^needs you: over its budget/.test(t.note ?? "")
/** The costliest recent open tickets, for the status board. */
export function costliest(db: DB, n = 3, now = Date.now(), project?: string) {
  const rows = db
    .prepare(`SELECT t.id, t.title, t.size, COALESCE(SUM(r.cost_usd),0) AS usd FROM tickets t JOIN runs r ON r.ticket=t.id
    WHERE t.status IN ('running','ready','fixing','failed') AND t.updated_at>=?${project ? " AND t.project=?" : ""} GROUP BY t.id ORDER BY usd DESC LIMIT 20`)
    .all(new Date(now - 7 * 86_400_000).toISOString(), ...(project ? [project] : [])) as { id: number; title: string; size: string; usd: number }[]
  return rows
    .map((r) => ({ ...r, usd: ticketUsd(db, r.id) }))
    .sort((a, b) => b.usd - a.usd)
    .slice(0, n)
    .filter((r) => r.usd > 0)
}

// ---- 2. retry limit --------------------------------------------------------------------------------------------------------------
// (the retry limit itself lives in lib.ts buildsUsed; an "outside failure" pattern list was removed: it matched ordinary test output and Checker reasons)

// ---- 3. context ceiling ----------------------------------------------------------------------------------------------------------
/** Where Claude Code keeps the session transcripts of a run started in `cwd`. */
export function transcriptDir(cwd: string) {
  let real = cwd
  try {
    real = realpathSync(cwd)
  } catch {}
  return `${homedir()}/.claude/projects/${real.replace(/[/.]/g, "-")}`
}
/** Newest transcript in dir written at or after `since` (ms), or "". */
function newest(dir: string, since: number): string {
  if (!existsSync(dir)) return ""
  let best = "",
    at = 0
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue
    const m = statSync(`${dir}/${f}`).mtimeMs
    if (m >= since && m > at) ((best = `${dir}/${f}`), (at = m))
  }
  return best
}
function tail(file: string, bytes = 400_000): string[] {
  const size = statSync(file).size
  const fd = openSync(file, "r")
  try {
    const buf = Buffer.alloc(Math.min(size, bytes))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    return buf
      .toString("utf8")
      .split("\n")
      .slice(size > bytes ? 1 : 0)
      .filter(Boolean)
  } finally {
    closeSync(fd)
  }
}
const asJson = (l: string) => {
  try {
    return JSON.parse(l)
  } catch {
    return null
  }
}
/** Session id of the run that started at `since` (its transcript's file name), or undefined. Never throws. */
function sessionOf(dir: string, since: number): string | undefined {
  try {
    return (
      newest(dir, since)
        .split("/")
        .pop()
        ?.replace(/\.jsonl$/, "") || undefined
    )
  } catch {
    return undefined
  }
}
/**
 * The run row for a builder ended at the context ceiling (`capped` = the context size the poll saw). Paid work, so ticketBudget and the build caps must see it.
 * peak_context is at least `capped`, so it is never empty; session_id is the transcript's, so the run can be found again.
 */
export function logCapped(
  db: DB,
  o: { project: string; kind: string; ticket?: number; model: string; effort?: string; credit?: boolean },
  dir: string,
  since: number,
  capped: number,
  durationMs: number,
  end: "ceiling" | "handoff" = "ceiling",
) {
  const used = runUsage(dir, since)
  const reason = `${end === "handoff" ? HANDOFF : CEILING}: ${capped} tokens`
  logRun(db, {
    project: o.project,
    kind: o.kind,
    ticket: o.ticket,
    model: o.model,
    ok: false,
    reason,
    duration_ms: durationMs,
    ...used,
    peak_context: Math.max(used.peak_context, capped),
    session_id: sessionOf(dir, since),
    effort: o.effort,
    credit: o.credit,
    end_reason: end,
    files_read: JSON.stringify(filesRead(dir, since)),
  })
  return reason
}

// ---- 3b. handoff at a step boundary (config handoffAtContext) ---------------------------------------------------------------------
/** A run ended cleanly at a step boundary because its context was big and the next step needs other files. Like CEILING it is a handoff, not a build. */
export const HANDOFF = "handoff"
/** Reason of a run that was cut short and continued (or will be) in a fresh run; none of these counts as a build. */
export const isCarry = (reason?: string | null) => !!reason && (reason.startsWith(CEILING) || reason.startsWith(HANDOFF))
/** SQL: `col` is not a carry-over reason (NULL counts as not). */
export const notCarrySql = (col: string) => `COALESCE(${col},'') NOT LIKE '${CEILING}%' AND COALESCE(${col},'') NOT LIKE '${HANDOFF}%'`

/** Files the run opened with the Read tool, as the transcript shows them (deduplicated, in order). Never throws. */
export function filesRead(dir: string, since: number): string[] {
  const out = new Set<string>()
  try {
    const f = newest(dir, since)
    for (const l of f ? readFileSync(f, "utf8").split("\n") : []) {
      const c = asJson(l)?.message?.content
      if (Array.isArray(c)) for (const x of c) if (x?.type === "tool_use" && x.name === "Read" && typeof x.input?.file_path === "string") out.add(x.input.file_path)
    }
  } catch {}
  return [...out]
}
/** The files named on the `FILES:` line of the builder's PROGRESS.md (comma separated). */
export const progressFiles = (text: string): string[] =>
  (text.match(/^\s*FILES:[ \t]*(.*)$/im)?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
/** Share of `next` already in `read` (paths compared inside `wt`); 1 when `next` is empty. */
export function overlap(next: string[], read: string[], wt: string): number {
  if (!next.length) return 1
  // the transcript holds Claude's real cwd (/private/var/... on macOS), so resolve relative paths against the real wt too
  let root = wt
  try {
    root = realpathSync(wt)
  } catch {}
  const seen = new Set(read.map((f) => resolve(root, f)))
  return next.filter((f) => seen.has(resolve(root, f))).length / next.length
}
/**
 * Hand off now? Only when the context is over `at`, the builder named the next step's files, and those files overlap little (<= maxOverlap) with
 * what this run already read: a fresh run then loses almost nothing it would have reused. Otherwise keep going.
 */
export const shouldHandoff = (o: { context: number; at: number; maxOverlap: number; progress: string; read: string[]; wt: string }): boolean => {
  const next = progressFiles(o.progress)
  return o.context > o.at && next.length > 0 && overlap(next, o.read, o.wt) <= o.maxOverlap
}
/**
 * The builder's PROGRESS.md when this run is at a step boundary (the file was written during this run and nothing is uncommitted), else null.
 * Async with a timeout: the poll must not block the event loop.
 */
export function stepBoundary(wt: string, since: number): Promise<string | null> {
  return new Promise((done) => {
    try {
      const f = `${wt}/PROGRESS.md`
      if (statSync(f).mtimeMs < since) return done(null)
      const text = readFileSync(f, "utf8")
      execFile("git", ["status", "--porcelain"], { cwd: wt, timeout: 10_000 }, (e, out) => done(e || out.split("\n").some((l) => l.trim() && !l.endsWith("PROGRESS.md")) ? null : text))
    } catch {
      done(null)
    }
  })
}
/** Context size now (input + cache tokens of the last model call) of the run that started at `since`; 0 when unknown. Never throws. */
export function contextTokens(dir: string, since: number): number {
  try {
    const f = newest(dir, since)
    if (!f) return 0
    for (const l of tail(f).reverse()) {
      const u = asJson(l)?.message?.usage
      if (u) return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    }
  } catch {}
  return 0
}
/** Tokens and estimated cost (usage.ts prices) of the run that started at `since`, summed over its transcript once per API message. All zero when unknown. Never throws. */
export function runUsage(dir: string, since: number) {
  // first_turn_*: the run's first model call alone (what its prompt cost to write or read); undefined = no call seen, never 0
  const u: {
    input_tokens: number
    output_tokens: number
    cache_read: number
    cache_write: number
    cost_usd: number
    cache_write_1h: number
    thinking_tokens: number
    tool_calls: number
    peak_context: number
    web_searches: number
    first_turn_cache_write?: number
    first_turn_cache_read?: number
  } = { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_write: 0, cost_usd: 0, cache_write_1h: 0, thinking_tokens: 0, tool_calls: 0, peak_context: 0, web_searches: 0 }
  try {
    const f = newest(dir, since)
    const seen = new Set<string>()
    for (const l of f ? readFileSync(f, "utf8").split("\n") : []) {
      const c = toCall(l, "")
      if (!c || c.at < since) continue
      u.tool_calls += c.tools ?? 0 // one line per content block: a message's tool_use blocks sit on different lines, so count before the once-per-message check
      if (seen.has(c.id)) continue
      if (!seen.size) {
        u.first_turn_cache_write = c.write5m + c.write1h
        u.first_turn_cache_read = c.read
      }
      seen.add(c.id)
      u.input_tokens += c.input
      u.output_tokens += c.output
      u.cache_read += c.read
      u.cache_write += c.write5m + c.write1h
      u.cost_usd += c.usd
      u.cache_write_1h += c.write1h
      u.thinking_tokens += c.thinking
      u.web_searches += c.web
      u.peak_context = Math.max(u.peak_context, c.context ?? 0)
    }
  } catch {}
  return u
}
/**
 * What one run cost. Claude Code restores a session's running total on --resume, so a resumed run's total_cost_usd is the whole session so far
 * and the earlier runs (already on their own rows) were counted again: a resumed run takes its own transcript's cost when that is readable and lower.
 * A run with no reported cost at all (killed, stalled, unreadable output) takes the transcript's.
 * ponytail: the transcript sum skips subagent side files, so a resumed run that used subagents reads a little low; sum the session's subagents folder if builders start using them.
 */
export const runCost = (reported: number | undefined, transcript: number, resumed: boolean): number | undefined =>
  transcript > 0 && (reported == null || (resumed && transcript < reported)) ? transcript : reported

/** The last thing the assistant said in that run's transcript (recovers a result whose JSON output was lost) with the session id. */
export function lastAssistantText(dir: string, since: number): { text: string; session: string } | null {
  try {
    const f = newest(dir, since)
    if (!f) return null
    for (const l of tail(f).reverse()) {
      const j = asJson(l)
      const c = j?.type === "assistant" ? j.message?.content : undefined
      const text = Array.isArray(c)
        ? c
            .filter((x: { type: string }) => x.type === "text")
            .map((x: { text: string }) => x.text)
            .join("\n")
            .trim()
        : ""
      if (text)
        return {
          text,
          session: f
            .split("/")
            .pop()!
            .replace(/\.jsonl$/, ""),
        }
    }
  } catch {}
  return null
}

/** "owner/repo" from a GitHub remote URL (ssh or https, or an ssh host alias resolved with ssh -G); null for anything else. */
export function repoSlug(url: string): string | null {
  const m = url.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)
  if (m) return m[1]
  const c = classifyRemote(url) // an alias such as git@github-work:org/repo.git; only reached when the URL is not plainly github.com
  return "slug" in c ? c.slug : null
}

// ---- 4. ship pre-flight ----------------------------------------------------------------------------------------------------------
type Out = { ok: boolean; out: string }
/** What shipping needs, checked before any builder runs. Returns why not, or "". `run` is netRun (argument arrays, timeouts). */
export async function shipPreflight(
  run: (cmd: string, args: string[], cwd?: string) => Out | Promise<Out>,
  o: { wt: string; branch: string; verify: string; id?: number; onto?: string | null },
): Promise<string> {
  const r = async (cmd: string, args: string[]) => run(cmd, args, o.wt)
  const first = (x: Out) => x.out.trim().split("\n")[0]?.slice(0, 160) ?? ""
  const auth = await r("gh", ["auth", "status"])
  if (!auth.ok) return `gh is not signed in (${first(auth)}); run gh auth login`
  const remote = await r("git", ["remote", "get-url", "origin"])
  if (!remote.ok) return "the repo has no git remote called origin, so nothing can be pushed"
  const slug = repoSlug(remote.out) // explicit: with an upstream remote gh would check the wrong repo
  const view = await r("gh", ["repo", "view", ...(slug ? [slug] : []), "--json", "nameWithOwner,viewerPermission", "-q", '.nameWithOwner + " " + .viewerPermission'])
  if (!view.ok) return samlUrl(view.out) ? `the organization requires SSO for this token; authorize it at ${samlUrl(view.out)}` : `GitHub does not know this repo or cannot be reached (${first(view)})`
  if (/\b(READ|TRIAGE)\s*$/.test(view.out.trim())) return `no write access to ${view.out.trim().split(" ")[0]}`
  if (!o.onto) {
    const push = await r("git", ["push", "--dry-run", "origin", `HEAD:refs/heads/${o.branch}`])
    if (!push.ok) return `a push of ${o.branch} would be refused (${first(push)})`
  }
  for (const w of commandWords(o.verify)) {
    const v = await r(...loginShell(`command -v -- ${w} >/dev/null 2>&1`))
    if (!v.ok) return needsLine("verify", w, `dobby retry${o.id ? ` ${o.id}` : ""}`)
  }
  return missingScript(o.verify, o.wt, o.id)
}

/** The verify line runs `npm|pnpm|yarn|bun run <name>` and the worktree's package.json has no such script (nor a file of that name): one setup message instead of a failed verify on every ticket. "" = fine or unknown. */
export function missingScript(verify: string, wt: string, id?: number): string {
  // another folder or a workspace is targeted: the root package.json says nothing about it
  if (/(?:^|[\s;&|(])cd\s|\s(?:--(?:workspaces?|prefix|cwd|filter|dir)|-(?:w|ws|C|F))(?=[\s=]|$)/.test(verify)) return ""
  let scripts: Record<string, unknown>
  try {
    scripts = JSON.parse(readFileSync(resolve(wt, "package.json"), "utf8")).scripts ?? {}
  } catch {
    return ""
  }
  for (const m of verify.matchAll(/\b(npm|pnpm|yarn|bun)\s+run\s+([A-Za-z0-9_][\w:.-]*)/g))
    if (!(m[2] in scripts) && !existsSync(resolve(wt, m[2])))
      return `verify runs "${m[1]} run ${m[2]}", but package.json has no "${m[2]}" script: add that script (or change this project's verify command), then dobby retry${id ? ` ${id}` : ""}`
  return ""
}

// ---- 6. same failure -------------------------------------------------------------------------------------------------------------
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 3),
  )
/** Two failure texts describe the same cause when they share most of their distinctive words (wording and numbers differ between builds). */
export function sameCause(a: string, b: string): boolean {
  const x = words(a),
    y = words(b)
  if (!x.size || !y.size) return false
  let both = 0
  for (const w of x) if (y.has(w)) both++
  return both / Math.min(x.size, y.size) >= 0.7 && both / (x.size + y.size - both) >= 0.5
}

// ---- 7. harness install ----------------------------------------------------------------------------------------------------------
const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|requirements[\w-]*\.txt|Cargo\.toml|go\.mod|Gemfile|composer\.json|pubspec\.yaml)$/
export const touchesManifest = (files: string[]) => files.some((f) => MANIFEST.test(f))
