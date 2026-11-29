// Opt-in crash reports and usage stats (docs/manual/stats.md). Off until the owner says yes; DO_NOT_TRACK, DOBBY_STATS=off and CI force it off.
// What may be sent is the schema in src/stats-schema.ts and nothing else. Never throws into the caller, never retries, never waits more than 3 s.
// (src/telemetry.ts is something else: the local Claude Code OpenTelemetry receiver.)
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { config, configDir, type Config } from "./config.ts"
import { DATA, kvGet, kvSet, timeline, type DB } from "./db.ts"
import { findingsWindow, findingSplit } from "./findings.ts"
import {
  BUNDLED_SKILLS,
  CHAT_KINDS,
  SKILL_NAMES,
  skillBucket,
  COMMANDS,
  CONNECTORS,
  countBucket,
  DASH_ACTIONS,
  Event,
  FAIL_REASONS,
  FEATURES,
  GATE_CATEGORIES,
  HEALTH_CHECKS,
  MODEL_TIERS,
  PAGES,
  PROVIDER_IDS,
  ROLES,
  SETUP_CAUSES,
  STAGES,
  type StatsEvent,
} from "./stats-schema.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const DAY_MS = 86_400_000
const CRASH_CAP = 10
const TIMEOUT_MS = 3000

export type Opts = {
  cfg?: Config["stats"]
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: number
  /** how long a send waits before it gives up; tests shorten it (default 3 s) */
  timeoutMs?: number
  /** the config folder (the install id lives here) and the data folder (stats/sent.jsonl lives here) */
  configDir?: string
  dataDir?: string
}
type Props = Record<string, unknown>
type Pre = { name: StatsEvent["name"]; props?: Props }

const cfgOf = (o: Opts) => o.cfg ?? config().stats
const envOf = (o: Opts) => o.env ?? process.env
const dataDir = (o: Opts) => o.dataDir ?? DATA
const dayOf = (o: Opts) => new Date(o.now ?? Date.now()).toISOString().slice(0, 10)

/** Why stats are off no matter what the config says, or undefined. */
export function forcedOff(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.DO_NOT_TRACK && env.DO_NOT_TRACK !== "0") return "DO_NOT_TRACK is set"
  if (env.DOBBY_STATS === "off") return "DOBBY_STATS=off"
  if (env.CI) return "CI is set"
  return undefined
}
export type Consent = { crashes: boolean; usage: boolean; forced?: string }
export function consent(o: Opts = {}): Consent {
  const forced = forcedOff(envOf(o)),
    c = cfgOf(o)
  return forced ? { crashes: false, usage: false, forced } : { crashes: c?.crashes === true, usage: c?.usage === true }
}
/** The owner's collector (stats-worker/). Used only after you opt in; set stats.endpoint to "" to send nowhere. */
const DEFAULT_ENDPOINT = "https://dobby-stats.nimitharia1.workers.dev"
const endpointOf = (o: Opts) => {
  const e = (cfgOf(o)?.endpoint ?? DEFAULT_ENDPOINT).trim()
  return /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(e) ? e : ""
}

// ---- the install id -----------------------------------------------------------------------------------------------------------------

const idFile = (o: Opts) => `${o.configDir ?? configDir()}/stats-id`
export function installId(o: Opts = {}, create = false): string | undefined {
  try {
    const f = idFile(o),
      have = existsSync(f) ? readFileSync(f, "utf8").trim() : ""
    if (/^[0-9a-f-]{36}$/.test(have)) return have
    if (!create) return undefined
    const id = randomUUID()
    ;(mkdirSync(dirname(f), { recursive: true }), writeFileSync(f, `${id}\n`, { mode: 0o600 }))
    return id
  } catch {
    return undefined
  }
}
/** `dobby stats reset-id`: a new random id; what was sent under the old one is not linked to it. */
export function resetId(o: Opts = {}): string {
  rmSync(idFile(o), { force: true })
  return installId(o, true) ?? "(could not write the id file)"
}

// ---- recording ------------------------------------------------------------------------------------------------------------------------

let held: Pre[] | null = null
/** During `dobby init`, before the questions are answered: events wait in memory. */
export const holdEvents = () => {
  held = []
}
const sendable = (o: Opts) => consent(o).usage

function queueOf(db: DB): Pre[] {
  try {
    return JSON.parse(kvGet(db, "stats:queue") ?? "[]") as Pre[]
  } catch {
    return []
  }
}
function enqueue(db: DB, e: Pre) {
  const q = queueOf(db)
  if (q.length < 100) kvSet(db, "stats:queue", JSON.stringify([...q, e]))
}
/** A funnel event, once per install (a step once per step). Held in memory until the questions are answered, then queued only on a yes. */
export function record(db: DB, name: StatsEvent["name"], props?: Props, o: Opts = {}): void {
  try {
    if (held) {
      held.push({ name, props })
      return
    }
    if (!sendable(o)) return
    const key = `stats:once:${name}${typeof props?.step === "string" ? `:${props.step}` : ""}`
    if (kvGet(db, key)) return
    kvSet(db, key, "1")
    enqueue(db, { name, props })
  } catch {}
}
/** The questions are answered: the held events are queued on a yes and dropped on a no. */
export function releaseHeld(db: DB, o: Opts = {}): void {
  const h = held ?? []
  held = null
  for (const e of h) record(db, e.name, e.props, o)
}

/** Local note that a feature was used (a number in the local database; nothing leaves the machine unless usage stats are on). */
export function noteUse(db: DB | undefined, name: string, now = Date.now()): void {
  try {
    if (db) kvSet(db, `stats:use:${name}`, String(now))
  } catch {}
}

/** Local note that something happened (a list of times in the local database, newest 50; nothing leaves the machine unless usage stats are on). */
export function noteEvent(db: DB | undefined, name: string, now = Date.now()): void {
  try {
    if (db) kvSet(db, `stats:ev:${name}`, JSON.stringify([...eventTimes(db, name), now].slice(-50)))
  } catch {}
}
const eventTimes = (db: DB, name: string): number[] => {
  try {
    return JSON.parse(kvGet(db, `stats:ev:${name}`) ?? "[]") as number[]
  } catch {
    return []
  }
}
/** A retried ticket: a count, and the ticket number kept locally so the heartbeat can say whether it shipped. Only a count and a yes/no leave the machine. */
export function noteRetry(db: DB | undefined, id: number, now = Date.now()): void {
  noteEvent(db, "retry", now)
  try {
    if (db) kvSet(db, `stats:retried:${id}`, String(now))
  } catch {}
}
/** An experiment that ended: kept locally (its name never leaves the machine) so the heartbeat can count how it ended. The first ending stays; only a promotion replaces it. */
export function noteExpEnd(db: DB | undefined, name: string, how: "promoted" | "stopped_early" | "out_of_tickets", arm?: string, now = Date.now()): void {
  try {
    if (!db) return
    const k = `stats:expend:${name}`,
      have = kvGet(db, k)
    if (!have || how === "promoted") kvSet(db, k, JSON.stringify({ at: now, how, arm }))
  } catch {}
}
const eventsSince = (db: DB, name: string, since: number) => eventTimes(db, name).filter((t) => t >= since).length

// ---- the daily heartbeat and the funnel milestones ------------------------------------------------------------------------------

const MILESTONES: [StatsEvent["name"], string][] = [
  ["first_ticket", "SELECT 1 FROM tickets LIMIT 1"],
  ["first_pr", "SELECT 1 FROM tickets WHERE note LIKE '%/pull/%' LIMIT 1"],
  ["first_merge", "SELECT 1 FROM tickets WHERE status='shipped' AND onto IS NULL LIMIT 1"],
]
const used = (db: DB, name: string, now: number) => Number(kvGet(db, `stats:use:${name}`) ?? 0) > now - DAY_MS
/** Skill folder names under `dir` (names only, never files inside); nothing when the folder is missing. */
const skillDirs = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith("."))
      .map((e) => e.name)
  } catch {
    return []
  }
}
/** The skills field: names from the fixed list only; every other skill raises the count. */
export function skillsProps(folders: string[], ranRoles: string[], roleSkills: (role: string) => string[]) {
  const names = new Set(folders.flatMap(skillDirs)),
    known = new Set<string>(SKILL_NAMES)
  const used = [...new Set(ranRoles.flatMap(roleSkills))].filter((s) => (BUNDLED_SKILLS as readonly string[]).includes(s))
  return { installed: Object.fromEntries(SKILL_NAMES.map((k) => [k, names.has(k)])), ...(used.length ? { used } : {}), other: skillBucket([...names].filter((k) => !known.has(k)).length) }
}
const tens = (n: number) => Math.max(0, Math.min(100, Math.floor(n / 10) * 10))

/** A failure note sorted into one of a fixed list. Only the label leaves the machine, never the note. */
export function failReason(note: string | null): (typeof FAIL_REASONS)[number] {
  const t = (note ?? "").toLowerCase()
  if (/\bconflicts?\b/.test(t)) return "conflict"
  if (/\bquota\b|\b(usage|rate) limit\b|\bcredits?\b/.test(t)) return "quota"
  if (/\btime ?outs?\b|\btimed out\b|\bcap\b/.test(t)) return "timeout"
  if (/\brounds?\b|\bsent back\b|\breview\b/.test(t)) return "review_rounds"
  if (/\b(verify|verification|tests?|checks?|build)\b/.test(t)) return "verify_failed"
  return "other"
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b),
    m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
export const range = (x: number, cuts: number[], labels: string[]) => labels[cuts.findIndex((c) => x < c) < 0 ? cuts.length : cuts.findIndex((c) => x < c)]
/** "claude-sonnet-4-5" -> "sonnet". Only the tier leaves the machine, never the model name. */
export const modelTier = (m: string | null | undefined): (typeof MODEL_TIERS)[number] => MODEL_TIERS.find((t) => t !== "other" && (m ?? "").toLowerCase().includes(t)) ?? "other"

/** Cost, speed and sizing of the last 7 days as ranges and fixed labels. Reads numbers and timestamps only: no title, note, path or model name goes into the result. */
async function costSpeedProps(db: DB, wk: string, wkMs: number): Promise<Props> {
  const { ticketUsd } = await import("./savings.ts"),
    { BUILDER_KINDS, REVIEW_KINDS } = await import("./spend.ts")
  const out: Props = {}
  const shipped = db.prepare("SELECT id, created_at, updated_at FROM tickets WHERE status='shipped' AND onto IS NULL AND updated_at>=? ORDER BY id DESC LIMIT 200").all(wk) as {
    id: number
    created_at: string
    updated_at: string
  }[]
  const usd = shipped.map((t) => ticketUsd(db, t.id)).filter((x) => x > 0)
  if (usd.length) out.cost_per_ticket = range(median(usd), [1, 3, 10], ["<1", "1-3", "3-10", "10+"])
  const toPr: number[] = [],
    stage: Record<string, number> = {}
  for (const t of shipped) {
    const steps = timeline(db, t.id),
      first = steps.find((s) => REVIEW_KINDS.includes(s.kind)),
      last = steps.at(-1)
    if (first) toPr.push(Math.max(0, Date.parse(first.at) - Date.parse(t.created_at)))
    for (const s of steps) {
      const k = BUILDER_KINDS.includes(s.kind) ? "build" : s.kind === "verify" ? "verify" : REVIEW_KINDS.includes(s.kind) ? "review" : ""
      if (k) stage[k] = (stage[k] ?? 0) + (s.ms ?? 0)
    }
    if (last) stage.merge = (stage.merge ?? 0) + Math.max(0, Date.parse(t.updated_at) - Date.parse(last.at))
  }
  if (toPr.length) out.time_to_pr = range(median(toPr) / 3_600_000, [1, 4, 24], ["<1h", "1-4h", "4-24h", "24h+"])
  const slow = STAGES.filter((k) => stage[k] > 0).sort((a, b) => stage[b] - stage[a])[0]
  if (slow) out.slowest_stage = slow
  const picks = (db.prepare("SELECT k.v v, t.status st FROM kv k JOIN tickets t ON k.k = 'modelpick:' || t.id WHERE t.updated_at>=?").all(wk) as { v: string; st: string }[]).flatMap((r) => {
    try {
      return [{ ...(JSON.parse(r.v) as { model?: string; from?: string }), st: r.st }]
    } catch {
      return []
    }
  })
  const tiers = byTier(picks.map((p) => modelTier(p.model)))
  if (Object.keys(tiers).length) out.model_picks = tiers
  const done = picks.filter((p) => p.st === "shipped")
  if (done.length) {
    const pct = Math.round((100 * done.filter((p) => !p.from).length) / done.length)
    out.model_cheaper_enough = pct === 0 ? "0" : pct < 50 ? "<50" : pct < 90 ? "50-89" : "90+"
  }
  const made = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE created_at>=? AND onto IS NULL").get(wk) as { n: number }).n
  if (made) {
    const pct = Math.round((100 * Math.min(made, eventsSince(db, "size_wrong", wkMs))) / made)
    out.size_wrong = pct === 0 ? "0" : pct < 25 ? "<25" : pct <= 50 ? "25-50" : "50+"
  }
  out.pace_holds = countBucket(eventsSince(db, "pace_hold", wkMs))
  return out
}
const byTier = (tiers: string[]) =>
  Object.fromEntries(
    MODEL_TIERS.map((t) => [t, tiers.filter((x) => x === t).length] as const)
      .filter(([, c]) => c > 0)
      .map(([t, c]) => [t, countBucket(c)]),
  )

export async function heartbeatProps(db: DB, o: Opts = {}): Promise<Props> {
  const now = o.now ?? Date.now(),
    cfg = config(),
    since = new Date(now - DAY_MS).toISOString(),
    wk = new Date(now - 7 * DAY_MS).toISOString()
  const n = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n
  const { loadProjects } = await import("./lib.ts"),
    { paused } = await import("./pause.ts"),
    { chatOn: discordOn, chatPrefix } = await import("./chat/platform.ts")
  const projects = Object.keys(loadProjects()).length
  const planUsd = cfg.billing?.planUsd
  const prs = n("SELECT COUNT(DISTINCT repo || '#' || pr) n FROM reviews WHERE verdict != 'running' AND at>=?", wk)
  const back = n("SELECT COUNT(DISTINCT repo || '#' || pr) n FROM reviews WHERE verdict='fail' AND at>=?", wk)
  const share = prs ? Math.round((100 * back) / prs) : 0
  let last: { week: number } | undefined
  try {
    last = db.prepare("SELECT week FROM usage_ticks WHERE week_reset<=? ORDER BY at DESC LIMIT 1").get(now) as { week: number } | undefined
  } catch {} // no usage readings yet: no such table
  const roles: Record<string, string> = {}
  for (const r of db.prepare("SELECT kind, COUNT(*) n FROM runs WHERE at>=? GROUP BY kind").all(since) as { kind: string; n: number }[])
    if ((ROLES as readonly string[]).includes(r.kind)) roles[r.kind] = countBucket(r.n)
  const { loadRole } = await import("./lib.ts")
  const skills = skillsProps(
    [join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "skills"), `${ROOT}skills`, ...Object.values(loadProjects()).map((p) => `${p.repo}/.claude/skills`)],
    Object.keys(roles),
    (r) => {
      try {
        return (loadRole(r).meta.skills ?? "").split(",").map((x) => x.trim())
      } catch {
        return []
      }
    },
  )
  const day = new Date(now).toISOString().slice(0, 10),
    yday = new Date(now - DAY_MS).toISOString().slice(0, 10)
  const features: Record<string, boolean> = Object.fromEntries(FEATURES.map((f) => [f, used(db, f, now)]))
  features.brief_sent = !!(kvGet(db, `brief:sent:${day}`) ?? kvGet(db, `brief:sent:${yday}`))
  const cnt = (sql: string, ...a: unknown[]) => countBucket(n(sql, ...a))
  const outcome = (st: string) => cnt("SELECT COUNT(*) n FROM tickets WHERE status=? AND updated_at>=?", st, wk)
  const failReasons: Record<string, string> = {}
  const tally: Record<string, number> = {}
  for (const r of db.prepare("SELECT note FROM tickets WHERE status IN ('failed','waiting') AND updated_at>=?").all(wk) as { note: string | null }[]) {
    const k = failReason(r.note)
    tally[k] = (tally[k] ?? 0) + 1
  }
  for (const [k, v] of Object.entries(tally)) failReasons[k] = countBucket(v)
  const per = (db.prepare("SELECT COUNT(*) c FROM reviews WHERE verdict != 'running' AND at>=? GROUP BY repo, pr").all(wk) as { c: number }[]).map((r) => r.c).sort((a, b) => a - b)
  const typical = per.length ? per[Math.floor(per.length / 2)] : 0
  const first = db.prepare("SELECT MIN(created_at) t FROM tickets").get() as { t: string | null }
  const merged = db.prepare("SELECT MIN(updated_at) t FROM tickets WHERE status='shipped' AND onto IS NULL").get() as { t: string | null }
  // updated_at moves when a merged ticket is edited later, so the merge time is frozen the first time a merge is seen (a day's resolution, which is all the ranges need).
  if (merged.t && !kvGet(db, "stats:merge_seen")) kvSet(db, "stats:merge_seen", merged.t)
  const mergeAt = kvGet(db, "stats:merge_seen")
  const gap = first.t && mergeAt ? (Date.parse(mergeAt) - Date.parse(first.t)) / DAY_MS : null
  // Days since the first usage report, kept in the local database (a file's birth time is not reported on every Linux filesystem).
  if (!kvGet(db, "stats:since")) kvSet(db, "stats:since", String(now))
  const age = (now - Number(kvGet(db, "stats:since"))) / DAY_MS
  const wkMs = now - 7 * DAY_MS,
    wkIso = wk // gate_events.at is epoch ms, the other tables ISO text
  // Only counts and fixed labels below: no ticket title, note, path or repo name is read into the payload.
  const ver = db
    .prepare("SELECT COUNT(*) runs, COALESCE(SUM(ok=0), 0) bad, COALESCE(SUM(ok=1 AND output LIKE '%also fail on origin/%'), 0) onMain FROM steps WHERE kind='verify' AND at>=?")
    .get(wkIso) as { runs: number; bad: number; onMain: number }
  const vShare = ver.runs ? Math.round((100 * ver.bad) / ver.runs) : 0
  const projs = Object.values(loadProjects()),
    tested = projs.filter((p) => !/^(true|:)?$/.test(p.verify.trim())).length
  const covered = projs.length ? Math.round((100 * tested) / projs.length) : 0
  const stuckAt = new Date(now - DAY_MS).toISOString()
  const blockedTwice = (db.prepare("SELECT v FROM kv WHERE k LIKE 'blocked:%'").all() as { v: string }[]).filter((r) => {
    try {
      return (JSON.parse(r.v) as { n: number }).n >= 2
    } catch {
      return false
    }
  }).length
  const byLabel = (labels: readonly string[], count: (l: string) => number) =>
    Object.fromEntries(
      labels
        .map((l) => [l, count(l)] as const)
        .filter(([, c]) => c > 0)
        .map(([l, c]) => [l, countBucket(c)]),
    )
  const gateBlocks = byLabel(GATE_CATEGORIES, (g) => n("SELECT COUNT(*) n FROM gate_events WHERE outcome='block' AND gate=? AND at>=?", g, wkMs))
  const setupCauses = byLabel(SETUP_CAUSES, (c) => eventsSince(db, `setup:${c}`, wkMs))
  const nth = (sql: string) => countBucket(n(sql, wkIso))
  const split = findingSplit(findingsWindow(db, wkIso))
  // Feature use: names from fixed lists and counts. Nothing here reads front desk, privacy or sandbox settings, and no free text is read into the payload.
  const rolesOn = [
    cfg.coach?.skills === true && "scout",
    (cfg.coach?.enabled ?? !!kvGet(db, "scout:last")) && "coach",
    !!db.prepare("SELECT 1 FROM kv WHERE k LIKE 'brief:sent:%' AND k>=?").get(`brief:sent:${wk.slice(0, 10)}`) && "cos",
    cfg.lessons?.enabled === true && "lessons",
    cfg.standup?.voice === true && "standup",
  ].filter((r): r is (typeof import("./stats-schema.ts").ROLES_ON)[number] => !!r)
  const chatKinds = CHAT_KINDS.filter((k) => cfg.chat?.[k] === true)
  const providerOn = cfg.providers?.enabled ? PROVIDER_IDS.filter((p) => cfg.providers?.providers?.[p]?.enabled !== false && cfg.providers?.providers?.[p]) : []
  const connectors = CONNECTORS.filter((c) =>
    c === "mcp"
      ? features.mcp_stdio || features.mcp_http
      : c === "discord" || c === "slack" || c === "telegram"
        ? discordOn() && chatPrefix() === c
        : cfg.review?.provider !== undefined && cfg.review.provider !== "local" && cfg.review.external === c,
  )
  const pairOf = (a: string, ca: number, b: string, cb: number) => (ca || cb ? { [a]: countBucket(ca), [b]: countBucket(cb) } : undefined)
  let failing: string[] = []
  try {
    failing = (JSON.parse(kvGet(db, "health:pipeline") ?? "{}") as { checks?: { check: string; ok: boolean }[] }).checks?.filter((h) => !h.ok).map((h) => h.check.replace(/[ .]/g, "_")) ?? []
  } catch {}
  const retried = (db.prepare("SELECT k, v FROM kv WHERE k LIKE 'stats:retried:%'").all() as { k: string; v: string }[])
    .filter((r) => Number(r.v) >= wkMs)
    .map((r) => Number(r.k.slice("stats:retried:".length)))
  const retryShipped = retried.filter((id) => (db.prepare("SELECT status FROM tickets WHERE id=?").get(id) as { status: string } | undefined)?.status === "shipped").length
  const retry = pairOf("used", eventsSince(db, "retry", wkMs), "shipped", retryShipped)
  const update = pairOf("ok", eventsSince(db, "update_ok", wkMs), "failed", eventsSince(db, "update_fail", wkMs))
  const migrate = pairOf("ok", eventsSince(db, "migrate_ok", wkMs), "failed", eventsSince(db, "migrate_fail", wkMs))
  const dashActions = byLabel(DASH_ACTIONS, (a) => eventsSince(db, `dash:${a}`, wkMs))
  const speed = await costSpeedProps(db, wkIso, wkMs)
  const experiments = await (await import("./stats-experiments.ts")).experimentProps(db, cfg, wkMs)
  return {
    ...experiments,
    roles_on: rolesOn,
    chat_kinds: chatKinds,
    taps_answered: countBucket(eventsSince(db, "tap", wkMs)),
    providers: providerOn,
    connectors,
    ...(update ? { update } : {}),
    ...(migrate ? { migrate } : {}),
    health_fails: HEALTH_CHECKS.filter((h) => failing.includes(h)),
    ...(retry ? { retry } : {}),
    ...(Object.keys(dashActions).length ? { dashboard_actions: dashActions } : {}),
    ...speed,
    ...(ver.runs ? { verify_failed: vShare === 0 ? "0" : vShare < 25 ? "<25" : vShare <= 50 ? "25-50" : "50+", verify_main_broken: countBucket(ver.onMain) } : {}),
    ...(projs.length ? { test_coverage: covered === 0 ? "0" : covered < 50 ? "<50" : covered < 100 ? "50-99" : "100" } : {}),
    conflicts: nth("SELECT COUNT(*) n FROM tickets WHERE onto IS NOT NULL AND title LIKE 'Resolve merge conflicts%' AND created_at>=?"),
    stuck: countBucket(n("SELECT COUNT(*) n FROM tickets WHERE status='fixing' AND dup_of IS NULL AND updated_at<?", stuckAt)),
    blocked_twice: countBucket(blockedTwice),
    ...(Object.keys(setupCauses).length ? { setup_causes: setupCauses } : {}),
    setup_auto_fixed: countBucket(eventsSince(db, "setup_fixed", wkMs)),
    findings: { applied: countBucket(split.fixed), dismissed: countBucket(split.dismissed), missed: nth("SELECT COUNT(*) n FROM misses WHERE state!='dropped' AND at>=?") },
    ...(Object.keys(gateBlocks).length ? { gate_blocks: gateBlocks } : {}),
    gate_overrides: countBucket(n("SELECT COUNT(*) n FROM gate_events WHERE outcome='excused' AND reason='owner allowed once' AND at>=?", wkMs)),
    outcomes: { shipped: outcome("shipped"), failed: outcome("failed"), declined: outcome("declined"), waiting: outcome("waiting") },
    ...(Object.keys(failReasons).length ? { fail_reasons: failReasons } : {}),
    review_rounds: per.length ? (typical <= 1 ? "1" : typical === 2 ? "2" : "3+") : "none",
    first_merge_days: gap === null ? "never" : gap < 1 ? "same_day" : gap < 7 ? "within_week" : "later",
    install_age_days: age < 1 ? "0" : age < 7 ? "1-6" : age < 30 ? "7-29" : "30+",
    install_method: ROOT.includes("/node_modules/") ? "npm" : "git",
    ...(cfg.mergeChecks ? { merge_checks: cfg.mergeChecks } : {}),
    ...(cfg.safety.deploy ? { deploy_mode: cfg.safety.deploy } : {}),
    billing: cfg.billing?.mode ?? "plan",
    chat_backend: discordOn() ? chatPrefix() : "terminal",
    commands: COMMANDS.filter((c) => used(db, `cmd:${c}`, now)),
    pages: PAGES.filter((p) => used(db, `page:${p}`, now)),
    plan: cfg.billing?.mode === "apiKey" ? "api" : planUsd === 20 ? "pro" : planUsd === 100 ? "max" : planUsd === 200 ? "max20" : "unknown",
    projects: projects === 0 ? "0" : projects === 1 ? "1" : projects <= 3 ? "2-3" : "4+",
    shipped: countBucket(n("SELECT COUNT(*) n FROM tickets WHERE status='shipped' AND onto IS NULL AND updated_at>=?", since)),
    sent_back: share === 0 ? "0" : share < 25 ? "<25" : share <= 50 ? "25-50" : "50+",
    safety: cfg.safety.preset,
    review_auto: (cfg.review?.auto as string | undefined) ?? "off",
    merges_paused: !!paused(db, { kind: "merges" }),
    chat: discordOn() ? "discord" : "terminal",
    week_cap: tens(cfg.pacing?.weekCap ?? 50),
    ...(last ? { week_used: tens(last.week) } : {}),
    features,
    roles,
    skills,
  }
}

const platform = (): "darwin" | "linux" | undefined => (process.platform === "darwin" || process.platform === "linux" ? process.platform : undefined)
const version = () => {
  try {
    return (JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as { version: string }).version.split("-")[0]
  } catch {
    return "0.0.0"
  }
} // "0.1.0-beta.0" reports as 0.1.0: the stats schema takes plain x.y.z
function wrap(e: Pre, id: string, o: Opts): StatsEvent | undefined {
  const os = platform()
  if (!os) return undefined
  const r = Event.safeParse({ install: id, v: version(), os, node: Number(process.versions.node.split(".")[0]), day: dayOf(o), name: e.name, ...(e.props ? { props: e.props } : {}) })
  return r.success ? r.data : undefined
}

/** The usage events due now, without changing anything: the queue, the milestones reached, and today's heartbeat. */
export async function nextUsage(db: DB, o: Opts = {}): Promise<{ events: StatsEvent[]; pending: Pre[]; marks: string[] }> {
  const id = installId(o) ?? "00000000-0000-4000-8000-000000000000"
  const pending: Pre[] = [...queueOf(db)],
    marks: string[] = []
  for (const [name, sql] of MILESTONES) if (!kvGet(db, `stats:once:${name}`) && db.prepare(sql).get()) (pending.push({ name }), marks.push(`stats:once:${name}`))
  if (!kvGet(db, "stats:once:first_week_report") && kvGet(db, "stats:use:week_report")) (pending.push({ name: "first_week_report" }), marks.push("stats:once:first_week_report"))
  if (kvGet(db, "stats:flushed") !== dayOf(o)) pending.push({ name: "heartbeat", props: await heartbeatProps(db, o) })
  return { events: pending.map((e) => wrap(e, id, o)).filter((e): e is StatsEvent => !!e), pending, marks }
}

// ---- sending --------------------------------------------------------------------------------------------------------------------------

/** One POST, 3 s, one try. Every payload is appended to <data>/stats/sent.jsonl first. Returns whether the server took it; never throws. */
async function post(events: StatsEvent[], o: Opts = {}): Promise<boolean> {
  try {
    const url = endpointOf(o)
    if (!url || !events.length) return false
    const valid = events.filter((e) => Event.safeParse(e).success)
    if (!valid.length) return false
    const f = `${dataDir(o)}/stats/sent.jsonl`
    mkdirSync(dirname(f), { recursive: true })
    appendFileSync(f, `${JSON.stringify({ at: new Date(o.now ?? Date.now()).toISOString(), to: url, events: valid })}\n`)
    const res = await (o.fetch ?? fetch)(`${url.replace(/\/$/, "")}/v1/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(valid),
      signal: AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Called by the tick job: at most once a day, usage stats only. The queue is cleared whether or not the server answered (no retries). */
export async function flushUsage(db: DB, o: Opts = {}): Promise<string> {
  try {
    if (!consent(o).usage) return ""
    const { events, marks } = await nextUsage(db, o)
    kvSet(db, "stats:flushed", dayOf(o))
    kvSet(db, "stats:queue", "[]")
    for (const k of marks) kvSet(db, k, "1")
    if (!endpointOf(o)) return "" // nothing is sent until an endpoint is set
    for (let i = 0; i < events.length; i += 20) if (!(await post(events.slice(i, i + 20), o))) break
    return `usage stats: ${events.length} event(s)`
  } catch {
    return ""
  }
}

// ---- crashes --------------------------------------------------------------------------------------------------------------------------

/** file:line of the frames inside Dobby's own package; paths relative to it; every other frame (node, dependencies, your code) is dropped. */
export function ownFrames(stack: string | undefined, root = ROOT): string[] {
  const out: string[] = []
  for (const m of (stack ?? "").matchAll(/\(?((?:file:\/\/)?\/[^\s():]+):(\d+):\d+\)?/g)) {
    const path = decodeURIComponent(m[1].replace(/^file:\/\//, ""))
    if (!path.startsWith(root) || path.slice(root.length).startsWith("node_modules/") || path.includes("/node_modules/")) continue
    const rel = `${path.slice(root.length)}:${m[2]}`
    if (/^[\w-][\w./-]{0,119}:\d{1,6}$/.test(rel)) out.push(rel)
  }
  return out.slice(0, 8)
}

let crashesThisProcess = 0
/** The payload for one error: class name, own frames, the command, Dobby's own code. Never the message. */
export function crashEvent(err: unknown, command: string, id: string, o: Opts = {}): StatsEvent | undefined {
  const e = err as { name?: unknown; constructor?: { name?: string }; stack?: string; code?: unknown } | null
  const kind = String(e?.constructor?.name ?? e?.name ?? "Error")
  const code = typeof e?.code === "string" && /^[A-Z][A-Z0-9_]{0,40}$/.test(e.code) ? e.code : undefined
  return wrap(
    {
      name: "crash",
      props: {
        kind: /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(kind) ? kind : "Error",
        where: ownFrames(typeof e?.stack === "string" ? e.stack : undefined),
        command: /^[a-z][a-z0-9-]{0,40}$/.test(command) ? command : "unknown",
        ...(code ? { code } : {}),
      },
    },
    id,
    o,
  )
}
/** Report an unexpected failure. A UserError (an expected, user-facing refusal) is not a crash. At most 10 a day. Never throws. */
export async function reportCrash(err: unknown, command: string, db?: DB, o: Opts = {}): Promise<boolean> {
  try {
    if (!consent(o).crashes || (err as { name?: string } | null)?.name === "HTTPException") return false
    const id = installId(o)
    if (!id || !endpointOf(o)) return false
    const key = `stats:crashes:${dayOf(o)}`
    const count = db ? Number(kvGet(db, key) ?? 0) : crashesThisProcess
    if (count >= CRASH_CAP) return false
    crashesThisProcess++
    if (db) kvSet(db, key, String(count + 1))
    const ev = crashEvent(err, command, id, o)
    return ev ? await post([ev], o) : false
  } catch {
    return false
  }
}

// ---- the commands -----------------------------------------------------------------------------------------------------------------------

const yes = (b: boolean) => (b ? "on" : "off")
export function statusText(o: Opts = {}): string {
  const c = consent(o),
    end = endpointOf(o)
  return [
    `Crash reports: ${yes(c.crashes)}`,
    `Usage stats: ${yes(c.usage)}`,
    c.forced ? `Forced off: ${c.forced}. Nothing is sent.` : c.crashes || c.usage ? (end ? `Sent to ${end}` : "No endpoint is set yet, so nothing is sent.") : "Nothing is sent.",
    `Install id: ${installId(o) ?? "none (made when you turn one on)"}`,
    `Sent log: ${dataDir(o)}/stats/sent.jsonl`,
    "What is sent: dobby docs stats",
  ].join("\n")
}
/** `dobby stats show`: exactly the payload the next daily send would carry. */
export async function showText(db: DB, o: Opts = {}): Promise<string> {
  const c = consent(o)
  const crash = c.crashes ? "Crash reports are on: an unexpected error sends its class name, the file:line of Dobby's own frames and the command. Never its message." : "Crash reports are off."
  if (!c.usage) return `Usage stats are off${c.forced ? ` (${c.forced})` : ""}: nothing is queued or sent.\n${crash}`
  const { events } = await nextUsage(db, o)
  return `${crash}\nThe next usage payload${endpointOf(o) ? "" : " (no endpoint is set yet, so it is not sent)"}:\n${JSON.stringify(events, null, 2)}`
}
export function sentLog(o: Opts = {}): string {
  const f = `${dataDir(o)}/stats/sent.jsonl`
  return existsSync(f) ? readFileSync(f, "utf8").trimEnd() : "Nothing has been sent."
}
/** `dobby stats on|off [crashes|usage]`: no word after it means both. Turning one on makes the install id. */
export function setStats(on: boolean, what: string | undefined, set: (key: string, value: boolean) => void, o: Opts = {}): string {
  if (what !== undefined && what !== "crashes" && what !== "usage") return "usage: dobby stats on|off [crashes|usage]"
  for (const k of what ? [what] : ["crashes", "usage"]) set(`stats.${k}`, on)
  if (on) installId(o, true)
  return `${what ? `${what === "crashes" ? "Crash reports" : "Usage stats"}: ${yes(on)}` : `Crash reports and usage stats: ${yes(on)}`}${on ? "\nWhat is sent: dobby stats show, dobby docs stats" : ""}`
}

/** `dobby stats report [--days 30]` (the owner only): the Worker's report. The token is read from the environment, never from a config file. */
export async function reportText(days = 30, o: Opts = {}): Promise<string> {
  const token = envOf(o).DOBBY_STATS_REPORT_TOKEN,
    url = endpointOf(o)
  if (!token) return "Set DOBBY_STATS_REPORT_TOKEN in your environment (the Worker's REPORT_TOKEN). It is never read from a config file."
  if (!url) return "No stats.endpoint is set."
  const to = dayOf(o),
    from = new Date((o.now ?? Date.now()) - days * DAY_MS).toISOString().slice(0, 10)
  try {
    const res = await (o.fetch ?? fetch)(`${url.replace(/\/$/, "")}/v1/report?from=${from}&to=${to}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
    return res.ok ? JSON.stringify(await res.json(), null, 2) : `The report endpoint answered ${res.status}.`
  } catch (e) {
    return `The report endpoint did not answer (${(e as Error).name}).`
  }
}

/** For the browser setup later: ask the two questions with whatever prompt the caller has. Held funnel events are sent on a yes and dropped on a no. */
export async function askStats(db: DB, ask: (message: string) => Promise<boolean>, set: (key: string, value: boolean) => void, o: Opts = {}): Promise<Consent> {
  const crashes = await ask("Send crash reports? (error type and place in Dobby's code, no text)")
  const usage = await ask("Send usage stats? (which features you use and how far setup got, counts only)")
  ;(set("stats.crashes", crashes), set("stats.usage", usage))
  if (crashes || usage) installId(o, true)
  releaseHeld(db, { ...o, cfg: { ...cfgOf(o), crashes, usage } })
  return consent({ ...o, cfg: { ...cfgOf(o), crashes, usage } })
}
