// What the owner reads: the CLI help and ticket list, and the status board (one message that is edited, plus the instant "status" reply).
// No AI anywhere in here.
import { actionOf, heldWhy } from "./sizes.ts"
import { HELP } from "./commands.ts"
import { lastTick } from "./health.ts"
import { pauseLine, pauseList, paused, pausedState, planningLine } from "./pause.ts"
import { updateLiveBoard } from "./chat/messages.ts"
import { MERGED, type DB } from "./db.ts"
import { kv, setKv } from "./chat/common.ts"
import { platform } from "./chat/platform.ts"
import {
  apiKeyMode,
  capOverride,
  limitHold,
  limitWaitLine,
  KEEP_GOING_MAX,
  istDay,
  loadProjects,
  lockHeld,
  projectIssues,
  paceCap,
  readUsage,
  readyQueue,
  short,
  spendAllows,
  usageStaleMs,
  waitsCount,
  weekCapSetting,
  type Usage,
} from "./lib.ts"
import { weekPerFive } from "./usage.ts"
import { costliest, prCost, prCostText, weekPoints } from "./savings.ts"
import { chatSetting, config, tzOffset, windowStart, zoned, zonedDay } from "./config.ts"
import { guardRates } from "./trace.ts"
import { statusLines } from "./setup-progress.ts"
import { clip, readSecrets, shortTitle } from "./notify.ts"
import { missCounts } from "./misses.ts"
import { sizeScore, type SizeScore } from "./goalreport.ts"
import { engineScore } from "./findings.ts"
import { homedir } from "node:os"
import { JOBS, ownedHere } from "./jobs.ts"
import { capLine, diskHoldLine, memHoldLine } from "./builders.ts"
import { openCauses, waitingOn } from "./setup-failure.ts"
import { updateLine } from "./update.ts"
import { tmpLine } from "./tmpclean.ts"
import { queuePlace } from "./queue-place.ts"
import { stuckItem, ticketRef, wordClip } from "./plain-words.ts"

/** A ticket marked running with no change for this long is stuck (status, list, the dashboard). */
export const STUCK_MS = 2 * 3_600_000
/** Why ready tickets are not starting because of the budget cap, from the last tick (kv cap:why), or null when the cap is not holding them. */
export function capHold(db: DB): string | null {
  const get = (k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
  return get("cap:blocked-since") ? (get("cap:why") ?? "budget cap") : null
}
/** Does anything run the tick: the tick job installed here, or a tick in the last day (dobby start)? */
export const tickRuns = (db: DB, now = Date.now(), jobInstalled = () => ownedHere(JOBS[0], process.platform, homedir())) => (lastTick(db) ?? 0) > now - 86_400_000 || jobInstalled()

/** The help is the command list in commands.ts (one source, also read by the MCP command table). `---` splits the short help from the advanced list; `all` prints both. */
export const NOTHING_OPEN = "nothing open"
export function helpText(all = true) {
  return (all ? HELP.filter((l) => !l.startsWith("More:")).map((l) => (l === "---" ? "" : l)) : HELP.slice(0, HELP.indexOf("---"))).join("\n")
}

/** The row(s) of the command list for one command (`dobby <cmd> --help`): the same source `dobby help --all` prints. */
export function commandHelp(cmd: string) {
  const rows = helpText(true)
    .split("\n")
    .filter(
      (l) =>
        /^  \S/.test(l) &&
        l
          .trim()
          .split(/ {2,}/)[0]
          .split(" | ")
          .some((u) => u.split(/[ |]/)[0] === cmd),
    )
  return rows.length ? rows.map((l) => l.trim()).join("\n") : `No help for ${cmd}. Run dobby help --all.`
}

const STAGES: [string, string[]][] = [
  ["Needs you", ["failed"]],
  ["Waiting", ["approval", "split"]],
  ["Building", ["running", "fixing"]],
  ["Ready", ["ready"]],
] // what needs the owner first
export type Row = { id: number; status: string; project: string; title: string; note: string | null; updated_at: string; waits?: string; why?: string; rank?: number }

/** "35m", "2h", "3d" */
export function age(iso: string, now = Date.now()) {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`
}

/** Open tickets by stage, then app, then oldest first (Ready: the order builders take them, `rank` from readyQueue, with why one is passed over); 10 rows per stage; titles first, ids last. Failed ones say why. */
export function listView(rows: Row[], now = Date.now(), perStage = 10, hold: string | null = null) {
  const out: string[] = []
  for (const [name, statuses] of STAGES) {
    const rs = rows.filter((r) => statuses.includes(r.status)).sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.project.localeCompare(b.project) || a.updated_at.localeCompare(b.updated_at))
    if (!rs.length) continue
    out.push(`${name} (${rs.length})`)
    for (const r of rs.slice(0, perStage)) {
      out.push(`  ${wordClip(short(r.title), 80)}  (${r.project}, ticket ${r.id}, ${age(r.updated_at, now)})`)
      if (name === "Needs you" && r.note) out.push(`    why: ${clip(r.note, 70)}`)
      if (r.status === "running" && now - Date.parse(r.updated_at) > STUCK_MS) out.push(`    Stuck: no change for ${age(r.updated_at, now)}`)
      if (r.status === "ready" && hold) out.push(`    Waiting: cap (${clip(hold, 70)})`)
      if (r.why) out.push(`    Passed over: ${clip(r.why, 70)}`)
      if (r.waits) out.push(`    ${r.waits}`) // "waits on 3 of 20": tickets it still waits on
    }
    if (rs.length > perStage) out.push(`  +${rs.length - perStage} more`)
  }
  return out.join("\n") || NOTHING_OPEN
}

const n = (db: DB, sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as { id: number; project: string; title: string; note: string | null; updated_at: string }[]
const list = (xs: string[], max = 4) => xs.slice(0, max).join(", ") + (xs.length > max ? ` +${xs.length - max} more` : "")

/** The board: what is building, what waits on a review fix, what shipped today (IST), what failed this week and why, and when the scheduler last ran. */
export function statusText(db: DB, now = Date.now(), lim?: Limits, project?: string, full = false) {
  const p = project ? " AND project=?" : "",
    pa = project ? [project] : [] // every section below narrows to one project when given
  const building = n(db, `SELECT title, note, updated_at FROM tickets WHERE status='running'${p} ORDER BY updated_at`, ...pa)
  const fixing = n(db, `SELECT title, note FROM tickets WHERE status='fixing'${p} ORDER BY updated_at`, ...pa)
  // fix pushes (onto set) land on an open PR and are rework, not a shipped ticket (audit #12)
  const shipped = n(
    db,
    `SELECT title, note FROM tickets WHERE status='shipped' AND onto IS NULL AND date(updated_at, '${tzOffset(now) >= 0 ? "+" : ""}${tzOffset(now) / 60_000} minutes') = ?${p}`,
    istDay(now),
    ...pa,
  )
  const stuck = n(db, `SELECT id, project, title, note FROM tickets WHERE status='failed' AND updated_at>=?${p} ORDER BY updated_at DESC`, new Date(windowStart(7, now)).toISOString(), ...pa)
  const stuckAll = (db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE status='failed'${p}`).get(...pa) as { n: number }).n
  // the same order and reasons nextTicket uses: tickets waiting on another ticket, then the ones a builder passes over for another reason
  const ready = (() => {
      try {
        return [...readyQueue(db)]
      } catch {
        return []
      }
    })().filter((r) => !r.t.dup_of && (!project || r.t.project === project)),
    waiting = ready.filter((r) => r.blocked).map((r) => r.t),
    passed = ready.filter((r) => r.why && !r.blocked)
  const planning = planningLine(
    db,
    (() => {
      try {
        return Object.keys(loadProjects())
      } catch {
        return []
      }
    })(),
    now,
    project,
  ) // plain words: which projects have planning off
  const hm = (ms: number) => zoned(ms).toISOString().slice(11, 16)
  const limit = limitHold(db, now)
  const held = lockHeld(db, now) // the same lock doctor reads: a live one means a tick is running now (tick:last is only written when a tick ends)
  const startedAt = Number(kv(db, "tick:start")) || 0
  const tick = lastTick(db)
  const hhmm =
    held && !held.stale
      ? `checking now (started ${hm(startedAt && startedAt <= held.at ? startedAt : held.at)})`
      : tick
        ? hm(tick)
        : tickRuns(db, now)
          ? "unknown (no tick has run yet)"
          : "unknown: no tick job is installed. Run dobby start in a terminal, or dobby jobs install"
  const plural = (c: number, w: string) => `${c} ${w}${c === 1 ? "" : "s"}`
  const names = (xs: { title: string }[]) =>
    xs.length
      ? `: ${list(
          xs.map((t) => wordClip(short(t.title), 60)),
          3,
        )}`
      : ""
  const cap = project ? [] : capLine(db, config().builders, zoned(now).getUTCHours(), now)
  // three lines, the shape a first-time reader gets fastest (Jev-scored): what Dobby is doing, what waits on you, the one thing to run
  const doing = `${building.length} being built, ${shipped.length} shipped today`
  const headline = stuck.length
    ? `Working: ${doing}.\nWaiting on you: ${plural(stuck.length, "ticket")}.\nNext: run dobby inbox. It shows the most urgent first and what to do for each.`
    : `All fine: nothing needs you. ${doing[0].toUpperCase()}${doing.slice(1)}.`
  return [
    headline,
    "", // a gap between what needs you and the background detail
    // while the limit hold is on, the wait line is the one limit line: the limits line and its lift hint would disagree with it
    ...(limit
      ? [limitWaitLine(limit)]
      : lim
        ? [lim.state === "running" && !full ? `Plan used: ${lim.week.used}% of this week, ${lim.five.used}% of the current 5 hours.` : lim.line, ...(liftHint(lim) ? [liftHint(lim)] : [])]
        : []),
    ...heldLine(db, project),
    ...(project ? [] : [...(full ? cap : cap.filter((l) => l.includes("load-limited"))), ...memHoldLine(db, now), ...diskHoldLine(db), ...(full ? tmpLine(db) : [])]), // machine-wide notes: left out of a one-project view; the operator ones (builder cap, temp dir) only with detail full
    ...(project ? [] : statusLines(db, clip)), // only while a setup is in progress
    ...queuePlace(db, now, project),
    ...(project ? [] : updateLine(db)),
    // a build with no progress is a real warning, so it shows even in the short view
    ...(!full && building.some((t) => now - Date.parse(t.updated_at) > STUCK_MS)
      ? [
          `No progress for a while: ${list(
            building.filter((t) => now - Date.parse(t.updated_at) > STUCK_MS).map((t) => `${wordClip(short(t.title), 60)} (${age(t.updated_at, now)})`),
            3,
          )}\n  Next: to see where it is, run dobby status --full`,
        ]
      : []),
    ...(full
      ? [
          `Building now (${building.length})${building.length ? `: ${list(building.map((t) => `${short(t.title)}${now - Date.parse(t.updated_at) > STUCK_MS ? ` (Stuck: no change for ${age(t.updated_at, now)})` : ""}`))}` : ""}`,
          ...(waiting.length
            ? [
                `Waiting on other tickets (${waiting.length}): ${list(
                  waiting.map((t) => `${short(t.title)} ${waitsCount(db, t.id)}`),
                  3,
                )}`,
              ]
            : []),
          ...(passed.length
            ? [
                `Passed over by builders (${passed.length}): ${list(
                  passed.map((r) => `${short(r.t.title)} - ${clip(r.why, 60)}`),
                  3,
                )}`,
              ]
            : []),
          ...(fixing.length ? [`Waiting on a review fix (${fixing.length})${names(fixing)}`] : []),
          `Shipped today (${shipped.length})${names(shipped)}`,
          `Needs you (${stuck.length}${stuckAll > stuck.length ? ` this week, ${stuckAll} failed in all` : ""})${stuck.length ? ":" : ""}`,
          ...stuck.slice(0, 3).flatMap((t) => ["", ...stuckItem(t, t.note ?? "", "cli")]),
          ...(stuck.length > 3 ? ["", `+${stuck.length - 3} more (dobby_read view inbox)`] : []),
          ...(config().ticketBudget ? costLine(db, now, project) : []),
        ]
      : []),
    ...pauseSummary(db, now, project, full),
    ...(planning && full ? [planning] : []),
    "",
    ...(healthLine(db, project) ? [healthLine(db, project)] : []),
    ...(project || !full ? [] : guardLine(db, now)),
    `Last check for new work: ${hhmm}`,
  ].join("\n")
}

/** Paused work in one line: a few entries are named, many collapse to counts (the full list: dobby pause status, or view pauses over MCP). */
function pauseSummary(db: DB, now: number, project: string | undefined, full: boolean): string[] {
  const l = pauseList(db, now, project)
  if (!l.length) return []
  if (full || l.length <= 3) return [pauseLine(db, now, project)]
  const n = (re: RegExp) => l.filter((x) => re.test(x.scope)).length,
    c = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`
  const parts = [
    ...l.map((x) => x.scope).filter((s) => !/^(project|ticket|planning project) /.test(s)),
    ...(n(/^project /) ? [c(n(/^project /), "project")] : []),
    ...(n(/^ticket /) ? [c(n(/^ticket /), "ticket")] : []),
    ...(n(/^planning project /) ? [`planning for ${c(n(/^planning project /), "project")}`] : []),
  ]
  const who = l.every((x) => /owner/.test(x.by)) ? "You paused" : "Paused:"
  return [`${who} ${parts.join(", ")}. Dobby won't start new work on them until you resume.\n  Next: to see or resume them, run dobby pause status`]
}

/** Today's guard refusals per role (the hook counts every Bash call of a ticket or PR run); nothing when no call was logged. */
export function guardLine(db: DB, now = Date.now()): string[] {
  const rates = guardRates(db, zonedDay(now))
  return rates.length ? [`🛡 Guard today: ${rates.map((x) => `${x.role} ${x.denied} of ${x.calls} Bash calls refused (${x.pct}%)`).join(", ")}`] : []
}

export type Limits =
  | {
      five: { used: number; resetsAt: number | null }
      week: { used: number; cap: number; resetsAt: number }
      ratio: number
      state: "running" | "paused-5h" | "paused-week" | "unknown"
      resumesAt: number | null
      line: string
      /** Where the numbers came from and when (usage_reads); model = the per-model weekly figure when the account returns one. */
      reading?: { source: "account" | "plugin"; at: number; model: { name: string; used: number; resetsAt: number } | null }
    }
  | { state: "unknown"; line: string; lastReadAt?: number | null }
  | { state: "apiKey"; line: string }

/**
 * Where the plan stands and when held work resumes (pure: the reading, the settings and the time are given). The week cap holds until the weekly reset,
 * the pace cap until the 5-hour reset. Times are in the configured timezone. A missing or stale reading is "unknown", never a guess.
 */
export function limits(u: Usage | null, o: { weekCap: number; weekPerFive?: number; capOverride?: number }, now = Date.now()): Limits {
  if (!u || (u.ageMs ?? 0) > usageStaleMs())
    return { state: "unknown", line: `Plan usage unknown (${u?.ageMs ? `no reading for ${Math.round(u.ageMs / 60_000)} min` : "no reading"}; sign in to Claude, then wait 10 minutes)` }
  const label = config().timezoneLabel
  const hm = (ms: number) => `${zoned(ms).toISOString().slice(11, 16)} ${label}`
  const dhm = (ms: number) => `${zoned(ms).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })} ${hm(ms)}`
  const night = zoned(now).getUTCHours() >= 23 || zoned(now).getUTCHours() < 8
  const cap = o.capOverride ?? paceCap(u, night, o.weekPerFive, o.weekCap)
  const fiveAt = u.fiveMsToReset === undefined ? null : now + u.fiveMsToReset,
    weekAt = now + u.weekMsToReset
  const weekHeld = u.weekUsed >= o.weekCap,
    fiveHeld = u.fiveUsed >= cap
  const state = weekHeld ? "paused-week" : fiveHeld ? "paused-5h" : "running"
  const resumesAt = weekHeld ? weekAt : fiveHeld ? fiveAt : null
  const line = weekHeld
    ? `Paused at ${u.weekUsed}% of your week (your cap), resumes ${dhm(weekAt)}`
    : fiveHeld
      ? `Paused: 5-hour window at ${u.fiveUsed}% (pace cap), resumes ${fiveAt === null ? "at the next reset" : hm(fiveAt)}`
      : `Running · 5-hour ${u.fiveUsed}% (cap ${cap}%) · week ${u.weekUsed}% of ${o.weekCap}%`
  return {
    five: { used: u.fiveUsed, resetsAt: fiveAt },
    week: { used: u.weekUsed, cap: o.weekCap, resetsAt: weekAt },
    ratio: o.weekPerFive ?? 0.1,
    state,
    resumesAt,
    line: u.estimatedFrom ? `${line} (estimated: no live reading for ${Math.round(u.estimatedFrom / 3600_000)} h)` : line,
  }
}

const ACCOUNT_STALE_MS = 10 * 60_000 // the sampler reads every 2 minutes: older than this means several reads failed
/**
 * limitsNow() from the newest stored real reading (usage_reads) instead of the plugin reader: a reading too old, or none, is "unknown" with
 * when the last one was, never an estimate. usageSource "plugin" keeps the old path (the plugin reader, read live).
 */
export function limitsLive(db: DB, now = Date.now()): Limits {
  if (apiKeyMode() || config().usageSource === "plugin") return limitsNow(db, readUsage(), now)
  let r: { at: number; source: "account" | "plugin"; five: number; week: number; five_reset: number; week_reset: number; model: string | null; model_pct: number; model_reset: number } | undefined
  try {
    r = db.prepare("SELECT * FROM usage_reads ORDER BY at DESC LIMIT 1").get() as typeof r
  } catch {} // no usage table yet
  if (!r || now - r.at > (r.source === "account" ? ACCOUNT_STALE_MS : usageStaleMs()))
    return { state: "unknown", line: limits(null, { weekCap: weekCapSetting() }, now).line, lastReadAt: r?.at ?? null }
  const u: Usage = { fiveUsed: r.five, weekUsed: r.week, weekMsToReset: r.week_reset - now, ...(r.five_reset ? { fiveMsToReset: r.five_reset - now } : { noFive: true as const }), ageMs: now - r.at }
  const l = limitsNow(db, u, now)
  return "week" in l ? { ...l, reading: { source: r.source, at: r.at, model: r.model ? { name: r.model, used: r.model_pct, resetsAt: r.model_reset } : null } } : l
}

/** limits() from the live reading and this machine's settings. */
export function limitsNow(db: DB, u?: Usage | null, now = Date.now()): Limits {
  if (apiKeyMode()) {
    const s = spendAllows(db, undefined, now)
    return { state: "apiKey", line: s.ok ? s.why : `Paused: ${s.why}, resumes when spend in the last 24 hours falls under the cap` }
  } // no plan windows on a key: dollars against the daily cap
  if (u === undefined) u = readUsage(db)
  const l = limits(u, { weekCap: weekCapSetting(), weekPerFive: weekPerFive(db), capOverride: capOverride(db, now) }, now)
  const p = paused(db, { kind: "builders" }, now) // the plan has room, but the owner paused the builders: never say "Running"
  return p && l.line.startsWith("Running") ? { ...l, line: l.line.replace(/^Running/, `${p.startsWith("everything") ? "Everything" : "Builders"} ${p.replace(/^(everything|builders) /, "")}`) } : l
}

/** The command that lifts a plan hold, so a terminal-only owner is not left waiting for a Discord button. "" when nothing is held or nothing can lift it. */
export function liftHint(l: Limits): string {
  if (!("five" in l)) return ""
  // never 100: at 100% of a window Claude spends extra usage; at 90% or more there is nothing to lift
  if (l.state === "paused-week") return l.week.cap < 100 && l.week.used < 100 ? "Raise your weekly cap: dobby config set pacing.weekCap <percent, up to 100>" : ""
  return l.state === "paused-5h" && l.five.used < KEEP_GOING_MAX ? `Lift it for this window: dobby do keepgoing ${KEEP_GOING_MAX}` : ""
}

/** `dobby limits`: the line, then both bars as plain text, then the command that lifts a hold. */
export function limitsText(l: Limits) {
  if (!("five" in l)) return l.line
  const bar = (p: number) => `▕${"█".repeat(Math.round(Math.min(100, p) / 10))}${"░".repeat(10 - Math.round(Math.min(100, p) / 10))}▏ ${p}%`
  return [l.line, `5-hour ${bar(l.five.used)}`, `week   ${bar(l.week.used)} (cap ${l.week.cap}%)`, ...(liftHint(l) ? [liftHint(l)] : [])].join("\n")
}

/** "💸 Costliest tickets this week: ..." in percent of the week; [] when nothing cost anything. Only with ticketBudget configured. */
export function costLine(db: DB, now = Date.now(), project?: string): string[] {
  const top = costliest(db, 3, now, project)
  return top.length ? [`💸 Costliest tickets: ${top.map((t) => `${short(t.title)} ${weekPoints(t.usd).toFixed(2)}%`).join(", ")} of the week`] : []
}

/** The last stored checks (health job), for the status board and the dashboard: [] before the first run. */
// each carries the run's time, so a figure from the hourly job (free disk) shows its age next to Health's live reading
export type HealthRow = { check: string; ok: boolean; text: string; at?: number; fix?: string; cmd?: boolean; waiting?: number }
export function healthSnapshot(db: DB): HealthRow[] {
  const setup = openCauses(db).map((c): HealthRow => ({ check: `setup:${c.key}`, ok: false, text: c.cause, at: c.since, fix: c.fix, cmd: c.cmd, waiting: waitingOn(db, c.key).length })) // setupFailures: one item per open cause, live (not from the hourly run)
  // project files: read again from the files now, not from the hourly run (a fixed file must clear its warning at once)
  const files = (c: HealthRow): HealthRow => {
    if (c.check !== "project files") return c
    try {
      const i = projectIssues()
      return { ...c, ok: !i.length, text: i.length ? `project file setting(s) ignored: ${i.join("; ")} (dobby config check)` : "ok", at: Date.now() }
    } catch {
      return c
    }
  }
  try {
    const v = JSON.parse((db.prepare("SELECT v FROM kv WHERE k='health:pipeline'").get() as { v: string } | undefined)?.v ?? "{}")
    return [...(v.checks ?? []).filter((c: { check: string }) => !(c.check === "disk" && setup.some((x) => x.check === "setup:disk:"))).map((c: HealthRow) => files({ ...c, at: v.at })), ...setup]
  } catch {
    return setup
  }
}
/** "Health: all 10 checks ok" or the problems; "" before the first health run. */
export function healthLine(db: DB, project?: string) {
  const hs = healthSnapshot(db)
  if (!hs.length) return ""
  // one project: pipeline-wide problems (jobs, claude, tick, disk, ...) still count, since they stop that project too; only the checks that list tickets
  // (stuck, fixing, running) narrow to problems that name the project or one of its tickets (they quote titles)
  const titles = project ? (db.prepare("SELECT title FROM tickets WHERE project=?").all(project) as { title: string }[]).map((t) => t.title.slice(0, 50)) : []
  const mine = (h: { check: string; text: string }) => !project || !["stuck", "fixing", "running"].includes(h.check) || h.text.includes(project) || titles.some((t) => h.text.includes(t))
  const bad = hs.filter((h) => !h.ok && mine(h))
  return bad.length
    ? `Health: ${bad
        .map((h) => h.text)
        .join(" · ")
        .slice(0, 400)}`
    : project
      ? `Health: no problems for ${project}`
      : `Health: all ${hs.length} checks ok`
}

/** The word "status" on its own (the front desk answers it without AI). */
export const isStatusAsk = (text: string) => /^\s*((?:dobby|foreman)\s+)?status[\s?!.]*$/i.test(text)

/**
 * The one status message in #daily-update (kv <platform>:msg:status), edited at the end of every tick: edits never ping, and it is skipped when
 * nothing changed. Records the tick time in kv tick:last. Pinned on its first post when the bot may (it needs Manage Messages; failure is ignored).
 */
export async function updateBoard(db: DB, on: boolean, fetcher: typeof fetch = fetch, now = Date.now()) {
  setKv(db, "tick:last", String(now))
  const kind = chatSetting("board") // live (default): plain words; status: the detailed status text; off: none
  if (!on || kind === "off") return
  if (kind === "live") {
    const projects = Object.values(loadProjects())
      .filter((p) => p.paused)
      .map((p) => p.name)
    const held = pauseList(db, now)
      .filter((x) => !/^(ticket|planning) /.test(x.scope))
      .map((x) => x.scope.replace(/^project /, ""))
    return updateLiveBoard(db, fetcher, now, [...new Set([...projects, ...held])])
  }
  const text = `📋 Status\n${statusText(db, now)}`
  if (kv(db, "status:text") === text) return
  const chat = await platform(),
    before = kv(db, `${chat.prefix}:msg:status`)
  const id = await chat.upsert(db, "status", { kind: "brief" }, text, undefined, fetcher)
  setKv(db, "status:text", text)
  const token = readSecrets().DISCORD_BOT_TOKEN
  // pinned on its first post, and again when it was deleted by hand and posted fresh
  if (id && id !== before && token && chat.name === "discord") await chat.api(token, "PUT", `/channels/${kv(db, "discord:ch:daily-update")}/pins/${id}`, undefined, fetcher).catch(() => {})
}

export type Scoreboard = {
  opened: number
  sentBack: number
  merged: number
  sizes?: SizeScore[]
  missed?: number
  checksAdded?: number
  engines?: { engine: string; found: number; fixed: number }[]
  sentBackPrs: { repo: string; pr: number; url: string; title?: string; rounds: number }[]
}

/**
 * PRs in the last `days`, read from the DB only (no GitHub). Opened = a PR whose first review row or first Dobby ticket (note holds the PR link, not a fix
 * round) is in the window, so owner PRs Dobby reviewed count too. Needed changes = a PR with a `fail` review head in the window (rounds = fail heads).
 * Merged = Dobby tickets shipped in the window, fix rounds excluded; merges of owner PRs are not recorded, so they are not counted.
 * PRs match on repo name + number (the owner part differs between forks).
 */
export function scoreboard(db: DB, days = 7, now = Date.now()): Scoreboard {
  const since = new Date(windowStart(days, now)).toISOString() // the same calendar days as the shipped bars and the Reviews headline
  const key = (repo: string, pr: number | string) => `${repo.split("/").pop()}#${pr}`
  const first = new Map<string, string>() // first time Dobby saw the PR
  const seen = (k: string, at: string) => {
    if (!first.has(k) || at < first.get(k)!) first.set(k, at)
  }
  const titles = new Map<string, string>()
  for (const t of db.prepare("SELECT title, note, created_at, onto FROM tickets WHERE note LIKE '%/pull/%'").all() as { title: string; note: string; created_at: string; onto: string | null }[]) {
    const m = t.note.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/)
    if (!m || t.onto) continue
    seen(key(m[1], m[2]), t.created_at)
    titles.set(key(m[1], m[2]), shortTitle(t.title))
  }
  const rows = db.prepare("SELECT repo, pr, verdict, at FROM reviews WHERE verdict != 'running' ORDER BY at").all() as { repo: string; pr: number; verdict: string; at: string }[]
  for (const r of rows) seen(key(r.repo, r.pr), r.at)
  const sent = new Map<string, Scoreboard["sentBackPrs"][number]>()
  for (const r of rows.filter((r) => r.verdict === "fail" && r.at >= since)) {
    const k = key(r.repo, r.pr),
      e = sent.get(k)
    if (e) e.rounds++
    else sent.set(k, { repo: r.repo, pr: r.pr, url: `https://github.com/${r.repo}/pull/${r.pr}`, title: titles.get(k), rounds: 1 })
  }
  const merged = (db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE ${MERGED} AND updated_at>=?`).get(since) as { n: number }).n // a ticket you marked done had no PR to merge
  const engines = engineScore(db, since) // review.engine both: what each engine found and what got fixed
  return {
    opened: [...first.values()].filter((at) => at >= since).length,
    sentBack: sent.size,
    merged,
    sizes: sizeScore(db, since),
    ...missCounts(db, since),
    ...(engines.length ? { engines } : {}),
    sentBackPrs: [...sent.values()].sort((a, b) => b.rounds - a.rounds || a.pr - b.pr),
  }
}

const SIZE_WORD: Record<string, string> = { XS: "Tiny", S: "Small", M: "Medium", L: "Large", XL: "Very large" }
/** "This week: 14 PRs opened, 11 merged, 3 needed changes", then the PRs that needed changes by title (5 at most), the cost per size and the review engines, in words. */
export function scoreboardText(sb: Scoreboard, label = "This week") {
  const s = (n: number) => (n === 1 ? "" : "s")
  const rounds = (n: number) => (n === 0 ? "no rework" : `${n} round${s(n)} of rework`)
  // verdict, then one action, then detail (Jev-scored shape); a PR with no stored title is counted, never shown as a bare number
  const titled = sb.sentBackPrs.filter((p) => p.title),
    worst = titled[0]
  const good = !sb.opened || sb.merged / sb.opened >= 0.75,
    period = /7 days|week/i.test(label) ? "week" : label.toLowerCase()
  const verdict = !sb.opened
    ? `${label}: Dobby opened no pull requests.`
    : good
      ? `Good ${period}: ${sb.merged} of ${sb.opened} pull request${s(sb.opened)} merged.`
      : `Slow ${period}: only ${sb.merged} of ${sb.opened} pull request${s(sb.opened)} merged.`
  const most = worst ? `the review comments on the one that needed the most rounds: ${wordClip(worst.title!, 70)} (${worst.rounds} round${s(worst.rounds)}).` : ""
  const act = good ? `Next: nothing to do.${worst ? `\n  For less rework, read ${most}` : ""}` : worst ? `Next: read ${most}` : "Next: run dobby inbox to see what is holding pull requests back."
  return [
    verdict,
    act,
    ...(titled.length > 1
      ? [
          "",
          `Also needed several rounds: ${titled
            .slice(1, 4)
            .map((p) => `${wordClip(p.title!, 50)} (${p.rounds})`)
            .join(", ")}${sb.sentBackPrs.length > 4 ? `, +${sb.sentBackPrs.length - 4} more` : ""}.`,
        ]
      : []),
    ...(sb.sizes?.length
      ? [
          "",
          `By size: ${sb.sizes.map((x) => `${(SIZE_WORD[x.size] ?? x.size).toLowerCase()} ${x.count} (about $${(x.medianUsd ?? 0).toFixed(2)} each${x.medianRounds ? `, ${rounds(x.medianRounds)}` : ""})`).join(", ")}.`,
        ]
      : []),
    ...(sb.missed
      ? [
          `${sb.missed} bug${s(sb.missed)} got past review this ${period}${sb.checksAdded ? `; ${sb.checksAdded} new check${s(sb.checksAdded)} now catch${sb.checksAdded === 1 ? "es" : ""} them` : ""}.`,
        ]
      : []),
  ].join("\n")
}

// ---- the receipt: what a window shipped and what it cost -------------------------------------------------------------------------
export type Receipt = { shipped: number; days: number; mode: "plan" | "apiKey"; planUsd?: number; extraUsd: number; weekPctUsed: number; from: string; to: string }
/** Tickets shipped in the last `days` days (fix rounds excluded); plan mode costs nothing extra, API-key mode pays the window's run costs. */
export function receipt(db: DB, days = 7, now = Date.now()): Receipt {
  const since = new Date(windowStart(days, now)).toISOString()
  const shipped = (db.prepare(`SELECT COUNT(*) n FROM tickets WHERE ${MERGED} AND updated_at>=?`).get(since) as { n: number }).n // PRs, so not the tickets marked done
  const usd = (db.prepare("SELECT COALESCE(SUM(cost_usd),0) s FROM runs WHERE at>=?").get(since) as { s: number }).s
  const mode = config().billing?.mode === "apiKey" ? "apiKey" : "plan"
  return {
    shipped,
    days,
    mode,
    planUsd: mode === "plan" ? config().billing?.planUsd : undefined,
    extraUsd: mode === "apiKey" ? usd : 0,
    weekPctUsed: weekPoints(usd),
    from: zonedDay(windowStart(days, now)),
    to: zonedDay(now),
  } // days in the configured zone, as the window counts them
}
const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`
export function receiptLine(r: Receipt) {
  const prs = `${r.shipped} PR${r.shipped === 1 ? "" : "s"}`
  return r.mode === "apiKey" ? `Shipped ${prs} for ${money(r.extraUsd)}` : `Shipped ${prs} on ${r.planUsd ? `a ${money(r.planUsd)} plan` : "your Claude plan"}, $0 extra`
}
const xml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
/** 1200x630, self-contained: system fonts, no images. */
export function receiptSvg(r: Receipt) {
  const line = receiptLine(r),
    size = Math.min(72, Math.floor(1040 / (line.length * 0.56)))
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<rect width="1200" height="630" fill="#0e0f0d"/>
<text x="80" y="120" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="40" font-weight="600" fill="#3ddc84">dobby</text>
<text x="80" y="340" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="${size}" font-weight="700" fill="#f4f5f2">${xml(line)}</text>
<text x="80" y="550" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="28" fill="#8a8f86">${r.from} to ${r.to}</text>
</svg>
`
}

/** `dobby cost <id>`: the same table the PR comment has, as plain text. */
export const costText = (db: DB, id: number) =>
  prCostText(prCost(db, id), config().billing?.mode === "apiKey")
    .split("\n")
    .slice(1)
    .join("\n")

/** "⏳ Queued but not built (size): ..." for ready tickets whose size builders don't take on their own; [] when none. */
function heldLine(db: DB, project?: string): string[] {
  const rows = (
    db.prepare(`SELECT id, project, size, title FROM tickets WHERE status='ready' AND dup_of IS NULL${project ? " AND project=?" : ""}`).all(...(project ? [project] : [])) as {
      id: number
      project: string
      size: string
      title: string
    }[]
  ).filter((t) => actionOf(t.size, t.project) !== "build")
  return rows.length
    ? [
        `Queued but not built (${rows.length}): ${rows
          .slice(0, 5)
          .map((t) => `${ticketRef(short(t.title), t.project, t.id)}: ${heldWhy(t.size, !!paused(db, { kind: "planning", project: t.project }), t.project)}`)
          .join("; ")}`,
      ]
    : []
}

/**
 * Cheap watching: `status since=<time or token>`. The token is a fingerprint of what a watcher cares about (ticket states, inbox, pauses); one kv row keeps
 * the last token and when it was first seen. With nothing changed the reply is one line (plus when builders are paused and idle); else the full text and the new token.
 * A time counts as "no change" only when the stored state is the same and was first seen at or before it; anything else returns the full text.
 */
export function statusSince(db: DB, full: () => string, token: string, since: string | undefined, project?: string, now = Date.now()): string {
  const prev = (db.prepare("SELECT v FROM kv WHERE k='status:seen'").get() as { v: string } | undefined)?.v.split("|")
  const same = prev?.[0] === token,
    seen = same ? Number(prev![1]) : now
  if (!same) db.prepare("INSERT OR REPLACE INTO kv VALUES ('status:seen', ?)").run(`${token}|${now}`)
  if (!since) return full()
  const at = (ms: number) => `${zoned(ms).toISOString().slice(5, 16).replace("T", " ")} ${config().timezoneLabel}`
  const t = Date.parse(since),
    unchanged = same && (since === token || (Number.isFinite(t) && seen <= t))
  if (!unchanged) return `${full()}\ntoken: ${token}`
  const idle = !(db.prepare(`SELECT COUNT(*) n FROM tickets WHERE status='running'${project ? " AND project=?" : ""}`).get(...(project ? [project] : [])) as { n: number }).n
  const p = pausedState(db, now)
  return `no change since ${at(since === token ? seen : t)}.${p && idle ? ` Builders paused since ${at(p.at)}, nothing running.` : ""} token: ${token}`
}
