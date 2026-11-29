// Watchman: hourly health check, no AI. Are the background jobs alive, are their configs valid, is there disk left?
// Prints a summary, logs to the checks table, exits 1 if anything is wrong.
import { actionOf } from "./sizes.ts"
import { gbFree } from "./checks.ts"
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { DATA, WT_ROOTS, dailyPrune, logCheck, open, type DB } from "./db.ts"
import { config, zoned, zonedDay } from "./config.ts"
import { paused } from "./pause.ts"
import { apiKeyMode, blindNotice, estimateUsage, usageStaleMs, loadProjects, projectIssues, pruneTranscripts, signedOut, sweepTicketBranches, sweepTicketWorktrees, unblocked, waitsOn } from "./lib.ts"
import { rulesetNotes, unscanned } from "./require-check.ts"
import { loginShell } from "./shell.ts"
import { JOBS, jobState, loadedProbe, unitFor } from "./jobs.ts"
import { MIN_FREE_GB } from "./checks.ts"
import { distBehind, staleSrc } from "./dist.ts"

// Dobby's own launchd jobs, plus any the owner asks it to watch (config watchJobs)
const prefixes = () => ["com.dobby.", ...(config().watchJobs?.prefixes ?? [])]
// Long-running servers: exit status 0 with no pid means they died.
const daemons = () => new Set(["com.dobby.listener", ...(config().watchJobs?.daemons ?? [])])

export type Job = { label: string; pid: number | null; status: number }

/** Parse `launchctl list` (PID, Status, Label columns). */
export function parseLaunchctl(out: string): Job[] {
  return out
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c.length === 3)
    .map(([pid, status, label]) => ({ label, pid: pid === "-" ? null : Number(pid), status: Number(status) }))
}

/** A job is unhealthy when its last exit was non-zero, or it is a daemon that is not running. */
export function jobProblem(j: Job): string | null {
  // A job that is running now was restarted by launchd; its old exit code (-15 = stopped for a restart) is history, not a problem.
  if (j.pid !== null) return null
  if (j.status !== 0) return `last exit ${j.status}`
  if (daemons().has(j.label) && j.pid === null) return "not running"
  return null
}

const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" })
  return { ok: r.status === 0, out: (r.stdout ?? "") + (r.stderr ?? "") }
}

export function healthCheck() {
  const db = open()
  const bad: string[] = []
  const check = (name: string, ok: boolean, detail = "") => {
    logCheck(db, name, ok, detail)
    if (!ok) bad.push(`${name}: ${detail}`)
  }
  // only jobs whose plist is under this HOME: launchctl lists every job of this user, including a second install's
  const jobs = parseLaunchctl(run("launchctl", ["list"]).out).filter((j) => prefixes().some((p) => j.label.startsWith(p)) && existsSync(`${homedir()}/Library/LaunchAgents/${j.label}.plist`))
  for (const j of jobs) check(`job ${j.label}`, !jobProblem(j), jobProblem(j) ?? "")
  const agents = `${homedir()}/Library/LaunchAgents`
  // macOS: lint each plist. No such folder (Linux, or a Mac that never had Dobby jobs) is not an error: Linux checks its systemd user units the way jobs.ts does.
  if (existsSync(agents))
    for (const f of readdirSync(agents).filter((f) => prefixes().some((p) => f.startsWith(p)))) {
      const lint = run("plutil", ["-lint", `${agents}/${f}`])
      check(`config ${f}`, lint.ok, lint.ok ? "" : (lint.out.trim().split("\n").pop() ?? ""))
    }
  if (process.platform === "linux")
    for (const j of JOBS.filter((j) => existsSync(`${homedir()}/.config/systemd/user/${unitFor(j)}`))) {
      const [cmd, args] = loadedProbe(j, "linux", process.getuid?.() ?? 0)
      const r = run(cmd, args)
      const st = jobState("linux", r) // systemctl show exits 0 for stopped and unknown units: read ActiveState
      check(`job ${unitFor(j)}`, st.loaded && !st.failing, st.failing ?? "not active")
    }
  const freeGb = gbFree(DATA) // the same reading as Health (src/checks.ts), not df on the system volume
  check("disk", freeGb >= MIN_FREE_GB, `${freeGb.toFixed(0)} GB free`)
  return { bad, jobs: jobs.length, freeGb }
}

/** "job com.acme.discover: last exit 1" -> "acme discover job failed (exit 1)" */
export function plain(problem: string) {
  const name = (l: string) =>
    l
      .replace(/\.plist$/, "")
      .replace(/^com\.(dobby|foreman)\./, "Dobby ")
      .replace(/^[a-z]+\.([\w-]+)\./, "$1 ")
  return problem
    .replace(/^job (\S+): last exit (-?\d+)$/, (_, l, c) => `${name(l)} job failed (exit ${c})`)
    .replace(/^job (\S+): not running$/, (_, l) => `${name(l)} stopped running`)
    .replace(/^config (\S+): .*$/, (_, l) => `${name(l)} job file is broken`)
    .replace(/^disk: (.*)$/, "Disk is low: $1")
}

const istTime = (ms: number) => zoned(ms).toISOString().slice(0, 16).replace("T", " ")

/** No brief sent by 09:00 IST: one #needs-you post that day, with the reason. Returns whether it posted. */
export async function briefWatch(db: DB, send: (text: string) => Promise<unknown>, now = Date.now()) {
  const day = zonedDay(now)
  const has = (k: string) => !!db.prepare("SELECT 1 FROM kv WHERE k=?").get(k)
  if (zoned(now).getUTCHours() < 9 || has(`brief:sent:${day}`) || has(`brief:alerted:${day}`)) return false
  const last = db.prepare("SELECT at, ok, reason FROM runs WHERE kind='cos' ORDER BY at DESC LIMIT 1").get() as { at: string; ok: number; reason: string | null } | undefined
  const ranToday = last && istTime(Date.parse(last.at)).startsWith(day)
  const why = !ranToday
    ? "the morning brief job did not run today (Mac asleep or off, or the job stopped)"
    : last.ok
      ? "the brief was written but could not be posted"
      : `the brief writer failed (${last.reason ?? "unknown"})`
  await send(`No morning brief yet today: ${why}. Make sure the machine Dobby runs on is awake and online.`)
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`brief:alerted:${day}`)
  return true
}

/** When the tick last ran (ms), or null before its first run. tick:last is written at the end of every tick (updateBoard). */
export function lastTick(db: DB): number | null {
  const v = (db.prepare("SELECT v FROM kv WHERE k='tick:last'").get() as { v: string } | undefined)?.v
  return v && /^\d+$/.test(v) ? Number(v) : null
}

/** What a problem is about, without its reading: "disk: 11.9 GB free" -> "disk". A new number is the same problem. */
const what = (b: string) => b.split(": ")[0]
const whats = (bad: string[]) => JSON.stringify(bad.map(what).sort())

/** Problems seen by this check and the one before it. */
export const confirmed = (now: string[], prev: string[]) => now.filter((b) => prev.some((p) => what(p) === what(b)))

/** A message (Discord) only when the set of problems changes, so a known failure (or a new disk reading) does not ping every hour. */
export function changed(last: string | undefined, bad: string[]) {
  const now = JSON.stringify([...bad].sort())
  return { now, send: whats(bad) !== whats(JSON.parse(last ?? "[]") as string[]) }
}

// ---- the pipeline itself (no AI) -----------------------------------------------------------------------------------------
export type Health = { check: string; ok: boolean; text: string }
const H = 3600_000,
  M = 60_000
const fileMs = (f: string) => {
  try {
    return statSync(f).mtimeMs
  } catch {
    return null
  }
}
const fileMb = (f: string) =>
  [f, `${f}-wal`].reduce((n, x) => {
    try {
      return n + statSync(x).size / 1048576
    } catch {
      return n
    }
  }, 0)
export type PipelineEnv = {
  now?: number
  dir?: string
  claudeFound?: () => boolean
  freeGb?: () => number
  persist?: boolean
  projects?: Record<string, { paused: boolean }>
  staleSrc?: () => number | null
  distBehind?: () => number | null
}
/**
 * Is the pipeline moving? Each check is {check, ok, text}. `claudeFound` (health job only) looks for the binary; without it the
 * last answer stored in kv is used (the dashboard's DB is read-only, so `persist: false` writes nothing).
 */
export function pipelineChecks(db: DB, o: PipelineEnv = {}): Health[] {
  const now = o.now ?? Date.now(),
    dir = o.dir ?? DATA,
    iso = (ms: number) => new Date(now - ms).toISOString()
  const all = <T>(sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as T[]
  const out: Health[] = []
  const add = (check: string, ok: boolean, bad: string, good = "ok") => out.push({ check, ok, text: ok ? good : bad })
  const titles = (r: { title: string }[]) =>
    r
      .slice(0, 3)
      .map((t) => t.title.slice(0, 50))
      .join("; ") + (r.length > 3 ? ` +${r.length - 3} more` : "")

  const kv = (k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
  const ms = (k: string) => {
    const v = kv(k)
    return v && /^\d+$/.test(v) ? Number(v) : 0
  }
  const lockAt = Number((kv("lock") ?? "").split(":")[0]) || 0 // the tick's heartbeat: refreshed every 5 minutes while its workers run
  const tickAlive = now - lockAt <= 15 * M
  // a job that failed at the last health run (kv health:raw, written by the health job before this runs): a looping job must not read as a healthy board
  const jobsBad = (JSON.parse(kv("health:raw") ?? "[]") as string[]).filter((b) => b.startsWith("job "))
  add("jobs", !jobsBad.length, `background job failing: ${jobsBad.join("; ")}. Run dobby jobs status`)
  const fixing = all<{ title: string }>("SELECT title FROM tickets WHERE status='fixing' AND updated_at < ? ORDER BY updated_at", iso(24 * H))
  add("fixing", !fixing.length, `${fixing.length} ticket(s) waiting on a review fix for over 24 hours: ${titles(fixing)}`)
  const stuck = all<{ title: string }>("SELECT title FROM tickets WHERE status IN ('running','approval') AND updated_at < ? ORDER BY updated_at", iso(24 * H))
  add("stuck", !stuck.length, `${stuck.length} ticket(s) have not moved for over 24 hours: ${titles(stuck)}`)
  const skippedAt = ms("review:skipped-since")
  // the same decision the scan and the tick made (their own words), not a second guess
  const scanWhy = (() => {
    try {
      return (JSON.parse(kv("review:scan:last") ?? "{}") as { skipped?: string }).skipped ?? ""
    } catch {
      return ""
    }
  })()
  add("reviews", !skippedAt || now - skippedAt < 2 * H, `reviews have been skipped for ${Math.round((now - skippedAt) / H)} hours (${scanWhy || "budget"}): PRs wait unreviewed`)
  const capAt = ms("cap:blocked-since")
  const builtSince = capAt && !!db.prepare("SELECT 1 FROM runs WHERE kind='build' AND at > ?").get(new Date(capAt).toISOString()) // a build started since: the hold lifted
  add("cap", !capAt || builtSince || now - capAt < 3 * H, `ready tickets have been held for ${Math.round((now - capAt) / H)} hours: ${kv("cap:why") ?? "the budget cap"}`)
  // review.requireCheck: a refused ruleset (403) is a problem; a private repo on GitHub Free is a plain note
  const rs = rulesetNotes(db)
  const gap = unscanned(db) // a gated repo review-scan cannot cover (no local clone): its required "Dobby Review" check never passes, so PRs there block forever
  add(
    "merge block scan",
    !gap.length,
    `Dobby's review gate is on ${gap.join(", ")} but review-scan does not cover ${gap.length > 1 ? "them" : "it"} (no local clone): clone it under the projects folder, or remove the "Dobby review gate" ruleset`,
    "ok",
  )
  add("merge block", !rs.some((l) => /403/.test(l)), rs.join("; "), rs.join("; ") || "ok")
  // A long build with the tick's heartbeat fresh (a claude run, checks wait or verify in progress) or live telemetry is working, not hung.
  const hung = tickAlive
    ? []
    : all<{ title: string }>(
        `SELECT title FROM tickets t WHERE status='running' AND updated_at < ? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.ticket=t.id AND r.at >= ?)
    AND NOT EXISTS (SELECT 1 FROM telemetry e WHERE e.ticket=t.id AND e.at >= ?)`,
        iso(2 * H),
        iso(30 * M),
        iso(30 * M),
      )
  add("running", !hung.length, `${hung.length} ticket(s) marked building for over 2 hours with no agent run in the last 30 minutes: ${titles(hung)}`)
  const b = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(ok=0), 0) bad FROM runs WHERE kind='build' AND at >= ?").get(iso(6 * H)) as { n: number; bad: number }
  add("builds", b.n < 6 || b.bad * 2 <= b.n, `${b.bad} of ${b.n} builds failed in the last 6 hours`, b.n ? `${b.n - b.bad} of ${b.n} builds ok in 6 h` : "ok")
  // only work a builder would take (nextTicket): not L, project not paused (dobby.md or pause), ticket not paused; none while the
  // budget paused this 5-hour window (windows.paused) or builders are paused
  const projects =
    o.projects ??
    (() => {
      try {
        return loadProjects()
      } catch {
        return {}
      }
    })()
  const ready = all<{ id: number; project: string; title: string; size: string; depends_on: number | null }>(
    `SELECT id, project, title, size, depends_on FROM tickets WHERE status='ready' AND dup_of IS NULL AND ${unblocked()}`,
  ).filter((t) => actionOf(t.size, t.project) === "build" && !projects[t.project]?.paused && !paused(db, { kind: "builders", project: t.project, ticket: t.id }, now) && !waitsOn(db, t)).length // the same filter the queue uses (nextTicket)
  const budgetPaused = !!db.prepare("SELECT 1 FROM windows WHERE paused=1 AND reset_at > ?").get(now)
  const last = Date.parse((db.prepare("SELECT MAX(at) at FROM runs").get() as { at: string | null }).at ?? "") || 0
  const idle = ready > 0 && now - last > 2 * H && !budgetPaused && !capAt && !paused(db, { kind: "builders" }, now)
  add("idle", !idle, `${ready} ticket(s) ready but no agent has run for ${last ? `${Math.round((now - last) / H)} hours` : "ever"} (and nothing is paused)`)
  // the tick: its lock heartbeat (every 5 min while it works) or tick:last (end of every run); neither yet = not set up, fine
  const tickAt = Math.max(lockAt, lastTick(db) ?? 0)
  const srcAt = (o.staleSrc ?? staleSrc)()
  add("dist", srcAt === null || now - srcAt <= H, `dist/ is older than main's newest src commit by over ${Math.round((now - (srcAt ?? 0)) / H)} hour(s): the tick should rebuild it (npm run build)`)
  const behind = (o.distBehind ?? distBehind)()
  // same 1-hour grace as "dist": the tick rebuilds after pullMain, but waits while a ticket runs or an hour after a failed build
  add(
    "dist build",
    behind === null || now - behind <= H,
    `dist/ was built before this checkout's newest src commit (${new Date(behind ?? 0).toISOString().slice(0, 16)}Z); a checkout runs src/, but rebuild it (npm run build) or delete dist/`,
  )
  add("tick log", !tickAt || now - tickAt <= 30 * M, `the tick has not run for ${Math.round((now - tickAt) / M)} minutes (is the job running?)`)
  const at = fileMs(`${dir}/logs/listener.log`) // the listener logs a review-scan line every 15 minutes
  add("listener log", at === null || now - at <= 30 * M, `Dobby has not heard from your chat app for ${Math.round((now - (at ?? 0)) / M)} minutes. To check the listener, run: dobby doctor`)
  // claude: binary missing (as last seen by the health job) or every run since the last good one signed out, for over 30 minutes
  if (o.claudeFound && o.persist !== false) {
    if (o.claudeFound()) db.prepare("DELETE FROM kv WHERE k='health:claude-missing'").run()
    else if (!kv("health:claude-missing")) db.prepare("INSERT INTO kv VALUES ('health:claude-missing', ?)").run(String(now))
  }
  const missing = Number(kv("health:claude-missing") ?? 0)
  const lastOk = (db.prepare("SELECT MAX(at) at FROM runs WHERE ok=1").get() as { at: string | null }).at ?? ""
  const issues = (() => {
    try {
      return projectIssues()
    } catch {
      return []
    }
  })() // unknown or misspelled keys in a project file
  add("project files", !issues.length, `project file setting(s) ignored: ${issues.join("; ")} (dobby config check)`)
  const out1 = all<{ at: string; reason: string | null }>("SELECT at, reason FROM runs WHERE ok=0 AND at > ? ORDER BY at", lastOk).find((r) => signedOut({ ok: false, reason: r.reason }))
  const since = out1 ? Date.parse(out1.at) : 0
  add(
    "claude",
    !(missing && now - missing > 30 * M) && !(since && now - since > 30 * M),
    missing && now - missing > 30 * M
      ? `the claude command has been missing for ${Math.round((now - missing) / M)} minutes`
      : `Claude has been signed out for ${Math.round((now - since) / M)} minutes (run claude, then /login)`,
  )
  // usage unreadable past pacing.staleMinutes (readUsage keeps usage:bad-since until a fresh reading): builders run blind, with what to do about it
  const badSince = ms("usage:bad-since")
  add("usage", apiKeyMode() || !badSince || now - badSince <= usageStaleMs(), blindNotice(badSince, estimateUsage(db, now) != null))
  for (const f of ["graph.db", "dobby.db"]) {
    const mb = fileMb(`${dir}/${f}`)
    add(f, mb <= 500, `${f} is ${Math.round(mb)} MB`)
  }
  const gb = o.freeGb ? o.freeGb() : gbFree(dir)
  add("disk", gb >= MIN_FREE_GB, `only ${gb.toFixed(1)} GB free on disk`, `${gb.toFixed(0)} GB free`)
  return out
}

/** Hourly: run the checks, keep them for the board and dashboard (kv health:pipeline), and post each problem to #needs-you once a day. */
export async function pipelineWatch(db: DB, send: (text: string) => Promise<unknown>, o: PipelineEnv = {}) {
  const now = o.now ?? Date.now(),
    day = zonedDay(now)
  const hs = pipelineChecks(db, o)
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('health:pipeline', ?)").run(JSON.stringify({ at: now, checks: hs }))
  const sent: string[] = []
  for (const h of hs.filter((x) => !x.ok)) {
    const k = `health:told:${h.check}:${h.check === "project files" ? h.text : day}` // a typo in a project file: told once, until the set of problems changes (not every day)
    if (db.prepare("SELECT 1 FROM kv WHERE k=?").get(k)) continue
    // told only once it went out: a failed post is tried again next hour
    const ok = await send(`🩺 Dobby pipeline: ${h.text}`).then(
      (r) => r !== false,
      () => false,
    )
    if (!ok) continue
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(k)
    sent.push(h.check)
  }
  return { checks: hs, sent }
}

if (import.meta.main || process.argv[2] === "health") {
  const { bad, jobs, freeGb } = healthCheck()
  const msg = bad.length ? `${bad.length} problem(s):\n- ${bad.join("\n- ")}` : `All ${jobs} jobs healthy, ${freeGb.toFixed(0)} GB free.`
  console.log(msg)
  const db = open()
  // A problem counts only when two checks in a row see it: a Wi-Fi blip (17 Oct: four jobs "failed" at once, all fine an hour later) is not an alert.
  const prevRaw = JSON.parse((db.prepare("SELECT v FROM kv WHERE k='health:raw'").get() as { v: string } | undefined)?.v ?? "[]") as string[]
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('health:raw', ?)").run(JSON.stringify(bad))
  const { notify: tell, asIs } = await import("./notify.ts")
  await briefWatch(db, (t) => tell(t, fetch, undefined, { kind: "approval" }, asIs)).catch((e) => console.log(`brief watch: ${e}`))
  const { notify: say } = await import("./notify.ts")
  const claudeFound = () => spawnSync(...loginShell("command -v claude"), { encoding: "utf8" }).status === 0
  await pipelineWatch(db, (t) => say(t, fetch, undefined, { kind: "approval" }), { claudeFound }).catch((e) => console.log(`pipeline checks: ${e}`))
  try {
    const t = (await import("./tmpclean.ts")).tmpHousekeeping(db)
    if (t) console.log(t)
  } catch (e) {
    console.log(`temp dir: ${(e as Error).message}`)
  } // hourly
  try {
    const { DATA } = await import("./db.ts")
    const t = (await import("./backup.ts")).rollingBackup(db, `${DATA}/backups`, config().backups?.keep ?? 2)
    if (t) console.log(t)
  } catch (e) {
    console.log(`backup: ${(e as Error).message}`)
  } // a new file once a day
  try {
    const p = dailyPrune(db, Date.now(), undefined, () => {
      const repos = Object.fromEntries(Object.values(loadProjects()).map((x) => [x.name, x.repo]))
      const freed = { bytes: 0 }
      return {
        worktrees: WT_ROOTS.reduce((n, root) => n + sweepTicketWorktrees(db, root, repos, Date.now(), freed).length, 0),
        branches: sweepTicketBranches(db, repos),
        freed: freed.bytes,
        transcripts: pruneTranscripts(db, WT_ROOTS, config().transcriptRetentionDays ?? 14),
      }
    })
    if (p) console.log(p)
  } catch (e) {
    console.log(`prune: ${(e as Error).message}`)
  }
  const sure = confirmed(bad, prevRaw)
  const c = changed((db.prepare("SELECT v FROM kv WHERE k='health'").get() as { v: string } | undefined)?.v, sure)
  if (c.send) {
    const { notify } = await import("./notify.ts")
    await notify(sure.length ? `⚠️ Dobby has a problem on this machine\n${sure.map((b) => `• ${plain(b)}`).join("\n")}` : "✅ All background jobs healthy again", fetch, undefined, { kind: "health" })
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('health', ?)").run(c.now)
  }
}
