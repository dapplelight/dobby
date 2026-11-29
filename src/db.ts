// One SQLite file for Dobby's own records: agent runs, health checks, tickets. LangGraph keeps its checkpoints in graph.db.
import Database from "better-sqlite3"
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, ftruncateSync, writeSync } from "node:fs"
import { config, expand, setDefaultPins, setPinReader } from "./config.ts"
import { userInfo } from "node:os"
import { AsyncLocalStorage } from "node:async_hooks"

export type DB = Database.Database
export const DATA = process.env.DOBBY_DIR ?? expand(config().paths.data)
/** Where worktrees used to live: still swept, and a ticket's old worktree there is removed before its new one is made. */
export const LEGACY_WT = `${DATA}/wt`
/**
 * The worktrees root (paths.worktrees), outside the home folder by default: tools in a sandboxed step that read parent folders
 * (yarn 1 reads .npmrc in each) never reach the credential files the sandbox hides in ~, which exist but cannot be read (EPERM).
 * DOBBY_DIR (tests, a second instance) keeps them inside its data folder.
 */
export const WT = process.env.DOBBY_DIR ? LEGACY_WT : expand(config().paths.worktrees ?? `/var/tmp/dobby-${userInfo().username}/wt`)
/** Both roots, for the sweeps (the same root once, when they match). */
export const WT_ROOTS = [...new Set([WT, LEGACY_WT])]

/** The one kv reader and writer (kvSet with null deletes the row). */
export const kvGet = (db: DB, k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
export const kvSet = (db: DB, k: string, v: string | null) => (v === null ? db.prepare("DELETE FROM kv WHERE k=?").run(k) : db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(k, v))

/** The one pid check: is a process with this pid running? EPERM means it exists but belongs to someone else, so alive. */
export const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Every ticket status in use (docs and tests read this list; the column has no CHECK constraint on purpose, so an old row never
 * breaks a migration). backlog -> ready -> running -> shipped | failed | declined; fixing = a review fix on its PR; approval =
 * waits at the old gate; split = an L ticket turned into a program; waiting = held for a setup failure (setupFailures), back to ready once it clears.
 */
export const STATUSES = ["backlog", "ready", "running", "fixing", "approval", "split", "shipped", "declined", "failed", "waiting"] as const
/** Guarded ALTERs: a column that is already there is fine, anything else (disk full, locked, a typo) is a real error. */
export function addColumn(db: DB, sql: string) {
  try {
    db.exec(sql)
  } catch (e) {
    if (!/duplicate column/i.test((e as Error).message)) throw e
  }
}

/** The data folder holds ticket text, logs and PR details: 700 for the folder, 600 for the database files (an older install made them 755/644). */
function lockDown(path: string) {
  try {
    chmodSync(DATA, 0o700)
  } catch {}
  for (const f of [path, `${path}-wal`, `${path}-shm`])
    try {
      if (existsSync(f)) chmodSync(f, 0o600)
    } catch {}
}
export function open(path = `${DATA}/dobby.db`): DB {
  if (path !== ":memory:") (mkdirSync(DATA, { recursive: true, mode: 0o700 }), lockDown(path))
  const db = new Database(path)
  db.pragma("journal_mode = WAL")
  db.pragma("journal_size_limit = 16777216") // the -wal file shrinks back to 16 MB after each checkpoint; without it, it stayed at its largest size (121 MB seen)
  if (path !== ":memory:") lockDown(path) // the -wal and -shm files exist now
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, ticket INTEGER,
      model TEXT, ok INTEGER NOT NULL, reason TEXT, turns INTEGER, duration_ms INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER,
      cost_usd REAL, session_id TEXT, human TEXT -- approved | declined | edited | reverted, filled in later
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, done_when TEXT NOT NULL DEFAULT '',
      size TEXT NOT NULL DEFAULT 'S', priority INTEGER NOT NULL DEFAULT 50,
      risk TEXT NOT NULL DEFAULT 'high', -- low | medium | high, from Jev triage; high when unsure
      status TEXT NOT NULL DEFAULT 'ready', -- ready | running | approval | shipped | declined | failed
      branch TEXT, note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ideas (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL, -- you | strategist (old) | pm | area | scout
      lens TEXT, why TEXT, evidence TEXT, risks TEXT, size TEXT, experiment TEXT, score INTEGER,
      status TEXT NOT NULL DEFAULT 'new', -- new (your seed, not developed) | proposed | approved | rejected
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    -- one row per 5-hour usage window: how full it got, whether builders paused, how many builds started
    CREATE TABLE IF NOT EXISTS windows (reset_at INTEGER PRIMARY KEY, peak REAL NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, builds INTEGER NOT NULL DEFAULT 0);
    -- one row per reviewed PR head: choice none|haiku|sonnet|opus, by rule|jev|fallback, verdict running|pass|fail|skip|error
    CREATE TABLE IF NOT EXISTS reviews (
      repo TEXT NOT NULL, pr INTEGER NOT NULL, sha TEXT NOT NULL, choice TEXT, by TEXT, verdict TEXT NOT NULL, cost REAL, at TEXT NOT NULL,
      PRIMARY KEY (repo, pr, sha)
    );
    -- one row per finding of a reviewed PR head (src/findings.ts): state open | fixed | queued | dismissed | ruled
    CREATE TABLE IF NOT EXISTS findings (
      id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER NOT NULL, sha TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL,
      severity TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT NOT NULL, fix TEXT NOT NULL DEFAULT '', suggestion TEXT, round INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'open', at TEXT NOT NULL, UNIQUE (repo, pr, sha, path, line)
    );
    CREATE INDEX IF NOT EXISTS findings_pr ON findings (pr);
    -- review.engine both: what each engine found on a head (dobby | claude-code), posted or not; state fixed = gone from a later head
    CREATE TABLE IF NOT EXISTS engine_findings (
      id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER NOT NULL, sha TEXT NOT NULL, engine TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL,
      severity TEXT NOT NULL, problem TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', at TEXT NOT NULL, UNIQUE (repo, pr, sha, engine, path, line)
    );
    -- a bug or revert traced back to a PR Dobby reviewed (src/misses.ts): state proposed | ruled | dropped
    CREATE TABLE IF NOT EXISTS misses (
      id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER NOT NULL, source TEXT NOT NULL, what TEXT NOT NULL, rule TEXT NOT NULL,
      verdict TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'proposed', at TEXT NOT NULL, UNIQUE (repo, pr, source)
    );
    -- owner-set goals per project, mirrored from the "## Goals" list in projects/<app>.md (rank 1 = most important)
    CREATE TABLE IF NOT EXISTS goals (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, rank INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active', -- active | dropped
      updated_at TEXT NOT NULL
    );
    -- a program = one goal's multi-ticket work in build order (the Engineering Manager splits an L ticket with a PRD into one)
    CREATE TABLE IF NOT EXISTS programs (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, goal INTEGER, source_ticket INTEGER,
      status TEXT NOT NULL DEFAULT 'open', -- open | done
      checks INTEGER NOT NULL DEFAULT 0, -- launch checks run
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS program_tickets (program INTEGER NOT NULL, ticket INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (program, ticket));
    CREATE TABLE IF NOT EXISTS checks (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT
    );
    -- Claude Code OpenTelemetry events from Dobby's own runs (src/telemetry.ts): an allowlist of fields only, pruned after 30 days
    CREATE TABLE IF NOT EXISTS telemetry (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, session_id TEXT, project TEXT, kind TEXT, ticket INTEGER, event TEXT NOT NULL,
      model TEXT, tool_name TEXT, success INTEGER, duration_ms REAL, decision TEXT, decision_source TEXT, error_type TEXT, error TEXT, status_code INTEGER,
      cost_usd REAL, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, attempt INTEGER
    );
    CREATE INDEX IF NOT EXISTS telemetry_at ON telemetry (at);
    CREATE INDEX IF NOT EXISTS telemetry_ticket ON telemetry (ticket);`)
  // columns added after the first schema; ignore "duplicate column" on databases that have them
  for (const sql of [
    "ALTER TABLE runs ADD COLUMN ticket INTEGER",
    "ALTER TABLE tickets ADD COLUMN risk TEXT NOT NULL DEFAULT 'high'",
    "ALTER TABLE tickets ADD COLUMN dup_of TEXT",
    "ALTER TABLE ideas ADD COLUMN dup_of TEXT",
    "ALTER TABLE tickets ADD COLUMN onto TEXT",
    "ALTER TABLE tickets ADD COLUMN goal INTEGER",
    "ALTER TABLE goals ADD COLUMN milestone INTEGER",
    "ALTER TABLE ideas ADD COLUMN goal INTEGER",
    "ALTER TABLE tickets ADD COLUMN engineer TEXT",
    "ALTER TABLE tickets ADD COLUMN prd TEXT",
    "ALTER TABLE tickets ADD COLUMN design TEXT",
    "ALTER TABLE tickets ADD COLUMN depends_on INTEGER",
    "ALTER TABLE runs ADD COLUMN credit INTEGER",
  ]) {
    addColumn(db, sql)
  }
  addColumn(db, "ALTER TABLE runs ADD COLUMN output TEXT") // the run's answer, cut to 500 chars, for the ticket timeline
  // Per-call detail (usage report waste lines): summed over the run's model calls from its transcript; null when the transcript was not readable
  for (const c of [
    "cache_write_1h INTEGER",
    "thinking_tokens INTEGER",
    "tool_calls INTEGER",
    "peak_context INTEGER",
    "web_searches INTEGER",
    "effort TEXT",
    "first_turn_cache_write INTEGER",
    "first_turn_cache_read INTEGER",
    "end_reason TEXT",
    "files_read TEXT",
  ])
    addColumn(db, `ALTER TABLE runs ADD COLUMN ${c}`)
  // Timed steps that are not agent runs of the ticket (verify, PR review): kept apart from `runs` so budgets, build caps and "last run" readers see no new rows.
  db.exec(
    "CREATE TABLE IF NOT EXISTS steps (id INTEGER PRIMARY KEY, at TEXT NOT NULL, ticket INTEGER NOT NULL, kind TEXT NOT NULL, model TEXT, ok INTEGER NOT NULL, reason TEXT, duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, output TEXT)",
  )
  db.exec("CREATE INDEX IF NOT EXISTS steps_ticket ON steps (ticket)")
  // Run trace (src/trace.ts): a stage or wait row is written when it begins (end_at null = still open) and closed when it ends; a decision row is Dobby's own choice with its reason.
  db.exec("CREATE TABLE IF NOT EXISTS trace (id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, end_at TEXT, ok INTEGER, reason TEXT)")
  db.exec("CREATE INDEX IF NOT EXISTS trace_ticket ON trace (ticket)")
  // A review's own trace: its rows have ticket 0 and pr "owner/repo#n"; a ticket's review-round row carries the same pr as its link. Telemetry of a review run carries pr too.
  addColumn(db, "ALTER TABLE trace ADD COLUMN pr TEXT")
  addColumn(db, "ALTER TABLE telemetry ADD COLUMN pr TEXT")
  db.exec("CREATE INDEX IF NOT EXISTS trace_pr ON trace (pr)")
  addColumn(db, "ALTER TABLE telemetry ADD COLUMN content TEXT") // trace.content on only: the prompt or tool input; never filled otherwise
  addColumn(db, "ALTER TABLE misses ADD COLUMN paths TEXT") // JSON list of the files the missed PR changed: its check's trigger (src/misses.ts)
  addColumn(db, "ALTER TABLE reviews ADD COLUMN took_ms INTEGER") // claim to verdict, for the median review time
  addColumn(db, "ALTER TABLE reviews ADD COLUMN title TEXT") // the PR's own title: Reviews shows it for PRs no ticket made
  addColumn(db, "ALTER TABLE reviews ADD COLUMN pid INTEGER") // the review claim's holder: a dead pid frees it (review.ts claim)
  addColumn(db, "ALTER TABLE findings ADD COLUMN proven INTEGER") // 1 = posted with a failing test or run as proof (review.proof); null on rows from before this column
  addColumn(db, "ALTER TABLE findings ADD COLUMN also TEXT") // JSON [{path,line}]: the other places with the same problem text (one finding, several lines); null = one line
  addColumn(db, "ALTER TABLE findings ADD COLUMN outcome TEXT") // what the builder said in the fix round: fixed | disagreed | not needed; null = no fix round recorded it
  addColumn(db, "ALTER TABLE findings ADD COLUMN outcome_note TEXT") // the builder's one-sentence reason for disagreed / not needed
  // one audit per passed PR (src/audit.ts): a different model reads the merged PR once; high = its high findings (null = skipped, PR not merged), found = JSON [{path,line,problem}]
  db.exec("CREATE TABLE IF NOT EXISTS audits (repo TEXT NOT NULL, pr INTEGER NOT NULL, model TEXT NOT NULL, auditor TEXT NOT NULL, high INTEGER, found TEXT, at TEXT NOT NULL, PRIMARY KEY (repo, pr))")
  addColumn(db, "ALTER TABLE tickets ADD COLUMN size_by TEXT") // how the size was chosen: jev | signals | given | default (src/sizing.ts)
  addColumn(db, "ALTER TABLE tickets ADD COLUMN experiment TEXT") // "<experiment>/<arm>": the arm this ticket was assigned, fixed for its life (src/experiments.ts)
  addColumn(db, "ALTER TABLE runs ADD COLUMN experiment TEXT") // the same label, on every run of an assigned ticket
  addColumn(db, "ALTER TABLE tickets ADD COLUMN verified TEXT") // gates.verifiedStamp: the "Verified-by: tests=.. tester=.. review=.. device=.." line (src/gates.ts)
  // A ticket may wait on several tickets: one row each in ticket_deps. The old single tickets.depends_on stays (an older single value keeps working, and it
  // holds the first id of the list); ticket_edges is every (ticket, parent) pair from both, the one place readiness is read from.
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_deps (ticket INTEGER NOT NULL, parent INTEGER NOT NULL, PRIMARY KEY (ticket, parent));
    CREATE VIEW IF NOT EXISTS ticket_edges AS SELECT id AS ticket, depends_on AS parent FROM tickets WHERE depends_on IS NOT NULL UNION SELECT ticket, parent FROM ticket_deps;`)
  // gates.<name> (src/gates.ts): every check of a gate that is not off. outcome: pass | block | would-block (observe) | excused (escape hatch)
  db.exec(
    "CREATE TABLE IF NOT EXISTS gate_events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, gate TEXT NOT NULL, mode TEXT NOT NULL, subject TEXT NOT NULL, project TEXT, outcome TEXT NOT NULL, reason TEXT)",
  )
  db.exec("CREATE INDEX IF NOT EXISTS gate_events_gate ON gate_events (gate, subject)")
  // builderVerify (#1776, src/verifyrun.ts): one row per step of a builder's verify run (run = the run-trace stage's row id). kind: start | action | check.
  // cause (on a failed step): code | skill | environment. tokens and usd are the run's share by step time. filed = a "Fix the verify skill" ticket cites it.
  db.exec(
    "CREATE TABLE IF NOT EXISTS verify_steps (id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, run INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, text TEXT, ms INTEGER, tokens INTEGER, usd REAL, shot TEXT, cause TEXT, filed INTEGER NOT NULL DEFAULT 0)",
  )
  db.exec("CREATE INDEX IF NOT EXISTS verify_steps_ticket ON verify_steps (ticket)")
  // Dashboard lookups (#1637): a ticket's runs, the week's runs and reviews, a session's telemetry, a PR's findings: each was a full table scan.
  for (const ix of [
    "runs_ticket ON runs (ticket, id)",
    "runs_at ON runs (at)",
    "runs_session ON runs (session_id)",
    "telemetry_session ON telemetry (session_id)",
    "telemetry_pr ON telemetry (pr)",
    "reviews_at ON reviews (at)",
    "tickets_status ON tickets (status)",
    "findings_repo_pr ON findings (repo, pr)",
  ])
    db.exec(`CREATE INDEX IF NOT EXISTS ${ix}`)
  addColumn(db, "ALTER TABLE tickets ADD COLUMN caused_by TEXT") // a post-ship bug ticket: the PR (URL) whose lines its fix changed, from git blame (src/misses.ts blameCause)
  // Rows whose size is not in the size list (1239, 1644, 1787, 2299: `dobby add` took done-when text or an id as the size) are not changed here: `dobby sizes broken` lists them for the owner, readers use the default size for an unknown one.
  // old defaults kept after an update (src/defaults-note.ts), for every reader of config(); config() re-reads them each second, so a running listener sees an accept
  if (path !== ":memory:") {
    setDefaultPins(readPins(db))
    setPinReader(() => readPinsAt(path))
  }
  return db
}

/** Old defaults the owner has not said yes to yet (dotted key -> old value), kept here and never in their config file. */
export function readPins(db: DB): Record<string, unknown> {
  try {
    const p: unknown = JSON.parse(kvGet(db, "defaults:keep") ?? "{}")
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The kept values read through a short-lived handle of their own, so closing the handle that registered the reader (a short open()/close()) never stops the reads. undefined = could not read: keep what is held. */
function readPinsAt(path: string): Record<string, unknown> | undefined {
  let h: DB | undefined
  try {
    h = new Database(path, { readonly: true, fileMustExist: true })
    return readPins(h)
  } catch {
    return undefined
  } finally {
    h?.close()
  }
}

export type Run = {
  project: string
  kind: string
  ticket?: number
  model?: string
  ok: boolean
  reason?: string
  turns?: number
  duration_ms?: number
  input_tokens?: number
  output_tokens?: number
  cache_read?: number
  cache_write?: number
  cost_usd?: number
  session_id?: string
  credit?: boolean // billed to the plan's API credits (api.ts), not the plan's windows
  output?: string // the answer; stored cut to 500 chars
  // per-call detail, summed over the run's calls: cache_write is 5m + 1h, cache_write_1h the 1-hour part; peak_context = biggest prompt of any call
  cache_write_1h?: number
  thinking_tokens?: number
  tool_calls?: number
  peak_context?: number
  web_searches?: number
  effort?: string
  experiment?: string // "<experiment>/<arm>"; left out, it is the arm of the ticket's experiment when one is active (src/experiments.ts)
  first_turn_cache_write?: number
  first_turn_cache_read?: number // the run's first model call alone; unset = no usage data (never 0)
  end_reason?: "done" | "ceiling" | "handoff"
  files_read?: string // builder runs: how the run ended; JSON list of the files it read (Read tool)
}
/** Set by src/experiments.ts around a ticket's work: the ticket and its "<experiment>/<arm>" label. */
export const experimentScope = new AsyncLocalStorage<{ ticket: number; label: string; arm: { roles?: Record<string, string>; prompt?: Record<string, { find: string; replace: string }[]> } }>()
const labelFor = (ticket?: number) => {
  const s = experimentScope.getStore()
  return s && s.ticket === ticket ? s.label : undefined
}

export function logRun(db: DB, r: Run, at = new Date().toISOString()) {
  db.prepare(`INSERT INTO runs (at,project,kind,ticket,model,ok,reason,turns,duration_ms,input_tokens,output_tokens,cache_read,cache_write,cost_usd,session_id,credit,output,cache_write_1h,thinking_tokens,tool_calls,peak_context,web_searches,effort,first_turn_cache_write,first_turn_cache_read,experiment,end_reason,files_read)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    at,
    r.project,
    r.kind,
    r.ticket ?? null,
    r.model ?? null,
    r.ok ? 1 : 0,
    r.reason ?? null,
    r.turns ?? null,
    r.duration_ms ?? null,
    r.input_tokens ?? null,
    r.output_tokens ?? null,
    r.cache_read ?? null,
    r.cache_write ?? null,
    r.cost_usd ?? null,
    r.session_id ?? null,
    r.credit ? 1 : null,
    r.output?.slice(0, 500) ?? null,
    r.cache_write_1h ?? null,
    r.thinking_tokens ?? null,
    r.tool_calls ?? null,
    r.peak_context ?? null,
    r.web_searches ?? null,
    r.effort ?? null,
    r.first_turn_cache_write ?? null,
    r.first_turn_cache_read ?? null,
    r.experiment ?? labelFor(r.ticket) ?? null,
    r.end_reason ?? null,
    r.files_read ?? null,
  )
}

export type Step = {
  ticket: number
  kind: string
  ok: boolean
  reason?: string
  model?: string
  duration_ms?: number
  input_tokens?: number
  output_tokens?: number
  cost_usd?: number
  output?: string
}
/** One finished verify or review step of a ticket (`at` = when it ended). */
export function logStep(db: DB, s: Step, at = new Date().toISOString()) {
  db.prepare("INSERT INTO steps (at,ticket,kind,model,ok,reason,duration_ms,input_tokens,output_tokens,cost_usd,output) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
    at,
    s.ticket,
    s.kind,
    s.model ?? null,
    s.ok ? 1 : 0,
    s.reason ?? null,
    s.duration_ms ?? null,
    s.input_tokens ?? null,
    s.output_tokens ?? null,
    s.cost_usd ?? null,
    s.output?.slice(0, 500) ?? null,
  )
}

export type TimelineStep = {
  at: string
  start: string | null
  kind: string
  model: string | null
  ms: number | null
  out: number | null
  usd: number | null
  ok: boolean
  reason: string | null
  output: string
}
/** Everything one ticket did, oldest first: agent runs and verify/review steps, with start (end minus duration), model, tokens, cost, outcome and a short output. Missing fields are null. */
export function timeline(db: DB, id: number): TimelineStep[] {
  type R = { at: string; kind: string; model: string | null; ok: number; reason: string | null; ms: number | null; out: number | null; usd: number | null; output: string | null }
  const runs = db.prepare("SELECT at, kind, model, ok, reason, duration_ms ms, output_tokens out, cost_usd usd, output FROM runs WHERE ticket=?").all(id) as R[]
  // A step that mirrors a run (same kind and cost, logged within seconds of it, like a review) is that run once, not twice.
  // costs match when both are unlogged or within float noise of each other
  const same = (a: number | null, b: number | null) => (a == null || b == null ? a == null && b == null : Math.abs(a - b) < 1e-9)
  const mirror = (s: R) => runs.some((r) => r.kind === s.kind && same(r.usd, s.usd) && Math.abs(Date.parse(r.at) - Date.parse(s.at)) < 10_000)
  const rows = [
    ...runs,
    ...(db.prepare("SELECT at, kind, model, ok, reason, duration_ms ms, output_tokens out, cost_usd usd, output FROM steps WHERE ticket=?").all(id) as R[]).filter((s) => !mirror(s)),
  ]
  return rows
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((r) => ({
      at: r.at,
      start: r.ms == null ? null : new Date(Date.parse(r.at) - r.ms).toISOString(),
      kind: r.kind,
      model: r.model,
      ms: r.ms,
      out: r.out,
      usd: r.usd,
      ok: !!r.ok,
      reason: r.reason,
      output: (r.output ?? "").replace(/\s+/g, " ").trim(),
    }))
}

// ---- the one rule for "merged" (SQL and JS say the same) --------------------------------------------------------------------------
// Shipped = a shipped ticket that is not a fix pushed onto an open PR. Merged = shipped with a pull request, which includes a ticket
// you marked done with a PR link (a PR did merge). Marked done = shipped with no PR at all. So shipped = merged + marked done.
const NO_PR_DONE = "COALESCE(note,'') LIKE 'Marked done%' AND COALESCE(note,'') NOT LIKE '%/pull/%'"
export const MERGED = `status='shipped' AND onto IS NULL AND NOT (${NO_PR_DONE})`
type Shipped = { status: string; onto?: unknown; note?: string | null }
/** A ticket you marked done with no pull request: shipped, not merged. */
export const markedDone = (t: Shipped) => t.status === "shipped" && !t.onto && /^Marked done/i.test(t.note ?? "") && !/\/pull\//.test(t.note ?? "")
export const isMerged = (t: Shipped) => t.status === "shipped" && !t.onto && !markedDone(t)

/**
 * GitHub repo name to Dobby project, from the tickets whose note links a PR in that repo ("dobby-private" -> "dobby").
 * Runs and reviews recorded under the repo name (older review runs) group under their project with this.
 */
export function repoProjects(db: DB): Map<string, string> {
  const n = new Map<string, Map<string, number>>()
  for (const t of db.prepare("SELECT project, note FROM tickets WHERE note LIKE '%github.com/%/pull/%'").all() as { project: string; note: string }[]) {
    const repo = t.note.match(/github\.com\/[\w.-]+\/([\w.-]+)\/pull\//)?.[1]
    if (!repo) continue
    const m = n.get(repo) ?? n.set(repo, new Map()).get(repo)!
    m.set(t.project, (m.get(t.project) ?? 0) + 1) // a same-name ticket votes too
  }
  // a repo name that is itself a project (a dobby ticket linking a shop PR) is never mapped away from that project
  const projects = new Set((db.prepare("SELECT DISTINCT project FROM tickets").all() as { project: string }[]).map((r) => r.project))
  const out = new Map([...n].filter(([repo]) => !projects.has(repo)).map(([repo, m]) => [repo, [...m].sort((a, b) => b[1] - a[1])[0][0]]))
  // a private mirror no ticket links yet ("signet-private" while signet's PRs live in "signet"): the project of the same name
  for (const { p } of db.prepare("SELECT DISTINCT project p FROM runs WHERE project LIKE '%-private'").all() as { p: string }[]) {
    const base = p.slice(0, -"-private".length)
    if (!out.has(p) && !projects.has(p) && projects.has(base)) out.set(p, base)
  }
  return out
}
/** The project a run belongs to: its ticket's, else its recorded name mapped from a repo name. */
export const runProject = (map: Map<string, string>, r: { project: string; tp?: string | null }) => r.tp ?? map.get(r.project) ?? r.project

export function logCheck(db: DB, name: string, ok: boolean, detail = "", at = new Date().toISOString()) {
  db.prepare("INSERT INTO checks (at,name,ok,detail) VALUES (?,?,?,?)").run(at, name, ok ? 1 : 0, detail)
}

/** Remember a 5-hour window: its peak use, and optionally that builders paused or a build started. Keyed by reset time (to 10 min). */
export function noteWindow(db: DB, fiveUsed: number, fiveMsToReset: number | undefined, mark: { paused?: boolean; build?: boolean } = {}, now = Date.now()) {
  if (!fiveMsToReset) return
  const key = Math.round((now + fiveMsToReset) / 600_000) * 600_000
  db.prepare("INSERT INTO windows (reset_at, peak) VALUES (?, ?) ON CONFLICT(reset_at) DO UPDATE SET peak = max(peak, excluded.peak)").run(key, fiveUsed)
  if (mark.paused) db.prepare("UPDATE windows SET paused = 1 WHERE reset_at = ?").run(key)
  if (mark.build) db.prepare("UPDATE windows SET builds = builds + 1 WHERE reset_at = ?").run(key)
}

/** Last 7 days of windows in one line, plus what to change. Pure over the rows. */
export function capacityLine(rows: { peak: number; paused: number; builds: number }[]) {
  if (!rows.length) return ""
  const maxed = rows.filter((r) => r.peak >= 98).length
  const paused = rows.filter((r) => r.paused).length
  const avg = Math.round(rows.reduce((n, r) => n + r.peak, 0) / rows.length)
  const builds = rows.reduce((n, r) => n + r.builds, 0)
  const advice =
    maxed >= 3
      ? "you hit the limit often: lower builders to 1 by day, or the daytime cap to 50%"
      : paused >= 3 && maxed === 0
        ? "builders often wait with room to spare: raise the daytime cap to 70% or add a builder"
        : avg < 40
          ? "lots of unused budget: add a builder by day"
          : "about right"
  return `📊 Last 7 days: ${rows.length} five-hour windows, average peak ${avg}%, ${maxed} maxed out, builders paused in ${paused}, ${builds} builds. Suggestion: ${advice}.`
}

export function capacityFromDb(db: DB, now = Date.now()) {
  return capacityLine(db.prepare("SELECT peak, paused, builds FROM windows WHERE reset_at > ? AND reset_at <= ?").all(now - 7 * 86_400_000, now) as { peak: number; paused: number; builds: number }[])
}

// ---- graph.db (LangGraph checkpoints) -----------------------------------------------------------------------------------------
const savers = new Map<string, SqliteSaver>()
/** One SqliteSaver per graph.db per process (audit #27: a new connection per ticket), in WAL mode. */
export function graphSaver(path = `${DATA}/graph.db`): SqliteSaver {
  let s = savers.get(path)
  if (!s) {
    if (path !== ":memory:") mkdirSync(DATA, { recursive: true })
    const g = new Database(path)
    g.pragma("journal_mode = WAL")
    g.pragma("journal_size_limit = 16777216")
    savers.set(path, (s = new SqliteSaver(g)))
  }
  return s
}

const DAY = 86_400_000
/**
 * Checkpoints of tickets that ended (shipped, declined, failed) more than `days` ago, and of review threads (review-<repo>-<pr>-<sha>)
 * whose PR had no review for that long (the local stand-in for merged or closed): only the newest top-level checkpoint per thread
 * stays (`dobby show` still reads its log); older ones, subgraph rows (ship:<uuid> namespaces) and orphaned writes go.
 * Returns rows deleted. A graph.db without tables is fine.
 */
export function pruneCheckpoints(db: DB, graph: Database.Database, now = Date.now(), days = 7): number {
  if (!graph.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkpoints'").get()) return 0
  const cut = new Date(now - days * DAY).toISOString()
  const threads = (db.prepare("SELECT id FROM tickets WHERE status IN ('shipped','declined','failed') AND updated_at < ?").all(cut) as { id: number }[]).map(({ id }) => `ticket-${id}`)
  const lastReview = db.prepare("SELECT MAX(at) at FROM reviews WHERE (repo=? OR repo LIKE ?) AND pr=?")
  for (const { thread_id } of graph.prepare("SELECT DISTINCT thread_id FROM checkpoints WHERE thread_id LIKE 'review-%'").all() as { thread_id: string }[]) {
    const m = thread_id.match(/^review-(.+)-(\d+)-[0-9a-f]{7,40}$/)
    const at = m ? (lastReview.get(m[1], `%/${m[1]}`, Number(m[2])) as { at: string | null }).at : null
    if (at && at < cut) threads.push(thread_id)
  }
  const cp = graph.prepare(
    "DELETE FROM checkpoints WHERE thread_id=? AND (checkpoint_ns != '' OR checkpoint_id < (SELECT MAX(c.checkpoint_id) FROM checkpoints c WHERE c.thread_id=checkpoints.thread_id AND c.checkpoint_ns=''))",
  )
  const wr = graph.prepare(
    "DELETE FROM writes WHERE thread_id=? AND NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.thread_id=writes.thread_id AND c.checkpoint_ns=writes.checkpoint_ns AND c.checkpoint_id=writes.checkpoint_id)",
  )
  let n = 0
  graph.transaction(() => {
    for (const t of threads) n += cp.run(t).changes + wr.run(t).changes
  })()
  return n
}

/**
 * kv and checks rows older than `days` (audit #30: they only grew): dated keys (lead:<project>:<day>, digest:<day>,
 * budget:paused:<window>, usage/brief/health day markers), per-ticket gh:* and discord:* keys of tickets shipped that long ago or
 * declined over 90 days ago (a declined ticket may be revived; failed ones may be re-queued, so their board issue and thread stay),
 * prcheck:<id> of failed tickets, and checks rows. Channel, webhook and board keys stay.
 */
export function pruneKv(db: DB, now = Date.now(), days = 30): number {
  const cut = now - days * DAY,
    cutDay = new Date(cut).toISOString().slice(0, 10)
  let n = 0
  const del = db.prepare("DELETE FROM kv WHERE k=?")
  db.transaction(() => {
    for (const { k } of db.prepare("SELECT k FROM kv WHERE k LIKE 'lead:%' OR k LIKE 'digest:%' OR k LIKE 'budget:paused:%' OR k LIKE 'brief:%' OR k LIKE 'health:told:%'").all() as { k: string }[]) {
      const day = k.match(/(\d{4}-\d{2}-\d{2})$/)?.[1]
      const win = k.match(/^budget:paused:(\d+)$/)?.[1]
      if ((day && day < cutDay) || (win && Number(win) * 600_000 < cut)) n += del.run(k).changes
    }
    const old = db
      .prepare("SELECT id FROM tickets WHERE (status='shipped' AND updated_at < ?) OR (status='declined' AND updated_at < ?)")
      .all(new Date(cut).toISOString(), new Date(now - 90 * DAY).toISOString()) as { id: number }[]
    for (const { id } of db.prepare("SELECT id FROM tickets WHERE status='failed' AND updated_at < ?").all(new Date(cut).toISOString()) as { id: number }[]) n += del.run(`prcheck:${id}`).changes
    for (const { id } of old)
      for (const k of [
        `gh:issue:${id}`,
        `gh:stage:${id}`,
        `gh:item:${id}`,
        `discord:thread:${id}`,
        `discord:status:${id}`,
        `discord:msg:ticket:${id}`,
        `slack:thread:${id}`,
        `slack:status:${id}`,
        `slack:msg:ticket:${id}`,
        `prcheck:${id}`,
      ])
        n += del.run(k).changes
    for (const k of ["health:lasttick", "health:last-tick"]) n += del.run(k).changes // old copies of tick:last
    n += db.prepare("DELETE FROM checks WHERE at < ?").run(new Date(cut).toISOString()).changes
  })()
  return n
}

/**
 * Tables that only grow, and how long their rows are kept. 30 days covers every reader: usage report/perPercent/autonomy/processShare
 * look back 1-7 days (`dobby usage N` is typed by hand), the dashboard and the limits gauge at most a week, telemetry already had 30.
 * `at` is epoch ms (ms) or ISO text; `keep` = never delete the newest row (usage reads the latest tick/reading to resume).
 */
const GROWING: { t: string; ms: boolean; keep?: boolean }[] = [
  { t: "usage_calls", ms: true }, // one row per Claude call
  { t: "usage_ticks", ms: true, keep: true }, // limit readings; the newest one is the baseline for the next step
  { t: "usage_reads", ms: true, keep: true }, // every real plan reading (account or plugin); the newest one says how fresh the plan numbers are
  { t: "usage_steps", ms: true }, // $ per +1% measurements
  { t: "usage_readings", ms: true, keep: true }, // last_row marks how far usage_calls was read
  { t: "usage_log", ms: true }, // per-model token and $ log
  { t: "telemetry", ms: false }, // Claude Code OTel events (also pruned by its own writer)
]
const RUNS_DAYS = 180 // cost per PR and the review scoreboard read recent runs only

/** Old rows out of the growing tables; runs go only when their ticket ended (shipped/declined/failed) that long ago, or they have no ticket. */
export function pruneTables(db: DB, now = Date.now()): number {
  let n = 0
  db.transaction(() => {
    for (const { t, ms, keep } of GROWING) {
      const cut = ms ? now - 30 * DAY : new Date(now - 30 * DAY).toISOString()
      try {
        n += db.prepare(`DELETE FROM ${t} WHERE at < ?${keep ? ` AND at < (SELECT MAX(at) FROM ${t})` : ""}`).run(cut).changes
      } catch (e) {
        if (!/no such table/.test((e as Error).message)) throw e
      } // usage_* exist once usage ran
    }
    const cut = new Date(now - RUNS_DAYS * DAY).toISOString()
    n += db.prepare(`DELETE FROM runs WHERE at < ? AND (ticket IS NULL OR ticket IN (SELECT id FROM tickets WHERE status IN ('shipped','declined','failed') AND updated_at < ?))`).run(cut, cut).changes
  })()
  return n
}

const mb = (b: number) => (b >= 1024 * 1048576 ? `${(b / 1073741824).toFixed(1)} GB` : `${(b / 1048576).toFixed(1)} MB`)
/** Log files over 5 MB are cut in place to their last 1 MB from a line start, under a marker line (launchd keeps its append handle). Returns "name 6.1 MB → 1 MB". */
export function trimLogs(dirs: string[] = [`${DATA}/logs`, DATA], now = Date.now()): string[] {
  const out: string[] = []
  for (const dir of dirs) {
    let names: string[] = []
    try {
      names = readdirSync(dir).filter((f) => f.endsWith(".log"))
    } catch {
      continue
    }
    for (const f of names) {
      const path = `${dir}/${f}`
      try {
        const size = statSync(path).size
        if (size <= 5 * 1048576) continue
        const fd = openSync(path, "r+")
        try {
          const buf = Buffer.alloc(1048576)
          readSync(fd, buf, 0, buf.length, size - buf.length)
          const nl = buf.indexOf(10)
          const keep = Buffer.concat([Buffer.from(`… older lines removed ${new Date(now).toISOString().slice(0, 10)}\n`), buf.subarray(nl + 1)])
          ftruncateSync(fd, 0)
          writeSync(fd, keep, 0, keep.length, 0)
          out.push(`${f} ${mb(size)} → ${mb(keep.length)}`)
        } finally {
          closeSync(fd)
        }
      } catch (e) {
        console.log(`log trim ${f}: ${(e as Error).message}`)
      }
    }
  }
  return out
}

/** Runs one cleanup step; a failure logs a line and the rest still run. */
const step = <T>(name: string, f: () => T, dflt: T): T => {
  try {
    return f()
  } catch (e) {
    console.log(`prune ${name}: ${(e as Error).message}`)
    return dflt
  }
}

/**
 * Once a day (kv prune:day): pruneCheckpoints on graph.db, pruneKv, pruneTables, trimLogs, and `extra` (worktree and branch sweeps, in
 * lib.ts, which imports this file). Called by the hourly health job. Returns one report line.
 */
export function dailyPrune(
  db: DB,
  now = Date.now(),
  graphPath = `${DATA}/graph.db`,
  extra: () => { worktrees: number; branches: number; freed?: number; transcripts?: number } = () => ({ worktrees: 0, branches: 0 }),
): string | null {
  const day = new Date(now).toISOString().slice(0, 10)
  if ((db.prepare("SELECT v FROM kv WHERE k='prune:day'").get() as { v: string } | undefined)?.v === day) return null
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('prune:day', ?)").run(day)
  const g = step("graph.db", () => (existsSync(graphPath) ? graphSaver(graphPath).db : null), null)
  const cps = g ? step("checkpoints", () => pruneCheckpoints(db, g, now), 0) : 0
  const rows = cps + step("kv", () => pruneKv(db, now), 0) + step("tables", () => pruneTables(db, now), 0)
  const { worktrees, branches, freed = 0, transcripts = 0 } = step<{ worktrees: number; branches: number; freed?: number; transcripts?: number }>("worktrees", extra, { worktrees: 0, branches: 0 })
  const logs = step("logs", () => trimLogs(undefined, now), [] as string[])
  // Deleted rows leave free pages: once a month graph.db, once a week dobby.db (only while no ticket is building), VACUUM gives them back. Not while a tick holds the lock (heartbeat under 15 min old).
  const month = day.slice(0, 7),
    lock = Number(((db.prepare("SELECT v FROM kv WHERE k='lock'").get() as { v: string } | undefined)?.v ?? "0").split(":")[0])
  const idle = now - lock > 15 * 60_000
  let vac = ""
  if (g && (db.prepare("SELECT v FROM kv WHERE k='vacuum:month'").get() as { v: string } | undefined)?.v !== month && idle) {
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('vacuum:month', ?)").run(month)
    try {
      g.exec("VACUUM")
      vac = ", graph.db vacuumed"
    } catch (e) {
      vac = `, vacuum skipped: ${(e as Error).message}`
    }
  }
  const last = (db.prepare("SELECT v FROM kv WHERE k='vacuum:day'").get() as { v: string } | undefined)?.v
  if ((!last || now - Date.parse(last) >= 7 * DAY) && idle && !db.prepare("SELECT 1 FROM tickets WHERE status IN ('running','fixing')").get()) {
    const size = () => {
      try {
        return statSync(db.name).size
      } catch {
        return 0
      }
    }
    const before = size()
    try {
      db.exec("VACUUM")
      db.prepare("INSERT OR REPLACE INTO kv VALUES ('vacuum:day', ?)").run(day)
      vac += `, dobby.db vacuumed${before ? ` (${mb(before)} → ${mb(size())})` : ""}`
    } catch (e) {
      vac += `, dobby.db vacuum skipped: ${(e as Error).message}`
    }
  }
  return `pruned: ${rows.toLocaleString("en-US")} rows, ${worktrees} worktrees${freed > 0 ? ` (${mb(freed)} freed)` : ""}, ${branches} branches, ${logs.length} log${logs.length === 1 ? "" : "s"}${logs.length ? ` (${logs.join(", ")})` : ""}${transcripts ? `, ${transcripts} transcript folders` : ""}${vac}`
}
