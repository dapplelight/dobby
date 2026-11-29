// One scheduler step (`dobby tick`) and one ticket's build (`dobby run`), with the db passed in so tests can drive them.
// Moved out of cli.ts: cli.ts opens the db and the process-wide setup, this file holds the logic.
import { kvGet as kvGetOne, noteWindow, WT, WT_ROOTS } from "./db.ts"
import type { DB } from "./db.ts"
import { sweepTicketWorktrees } from "./lib.ts"
import { syncBoard } from "./board.ts"
import { withExperiment } from "./experiments.ts"
import {
  chatProjects,
  fixed,
  prDone,
  addTicket,
  syncGoals,
  apiKeyMode,
  keepGoingCaps,
  spendAllows,
  planSpendAllows,
  budgetAllows,
  getTicket,
  setTicket,
  isDuplicate,
  loadProjects,
  nextTicket,
  depNotices,
  readUsage,
  fallbackAllows,
  fallbackStarted,
  fallbackCool,
  fallbackFailed,
  blind,
  blindWorkers,
  limitHold,
  runErrorHold,
  STOPPED,
  capOverride,
  windowIdle,
  runningBuilds,
  unconfirmedMode,
  workQueued,
  setBuildClaim,
  clearBuildClaim,
  reserveBuild,
  claimTicket,
  resetOrphans,
  ticketScope,
  lockHeld,
  lockValue,
  selfProject,
} from "./lib.ts"
import { paused } from "./pause.ts"
import { compileTicketGraph, resumeInput, thread } from "./graphs/ticket.ts"
import { runLeads } from "./graphs/lead.ts"
import { areaDue, pmDue, runProduct } from "./graphs/product.ts"
import { runPrograms } from "./graphs/program.ts"
import { processAllowed, weekPerFive } from "./usage.ts"
import { stuckScan } from "./stuck.ts"
import { cleanNeedsYou, shipMerged } from "./needs-you-clean.ts"
import { builderCap, DISK_CLEANUPS, diskHold, freeGbAt, loadHold, memoryHold } from "./builders.ts"
import { diskMinGb, diskSetupHold, releaseSetup, setupCards, setupOn, type Probe } from "./setup-failure.ts"
import { updateCheck } from "./update.ts"
import { distCheck, rebuildDue, restartServices } from "./dist.ts"
import { chatOn as discordOn } from "./chat/platform.ts"
import { clip, digest, flushDigest, notify, shortTitle } from "./notify.ts"
import { coachSkills, scout, scoutDue, skillsDue } from "./scout.ts"
import { autoUpdateMode, chatSetting, config, zoned } from "./config.ts"
import { liftHint, limitsNow } from "./view.ts"
import { noteEvent, reportCrash } from "./stats.ts"
import { smallest } from "./sizes.ts"

type Usage = ReturnType<typeof readUsage>
type Ticket = NonNullable<ReturnType<typeof nextTicket>>

/** What tick and buildTicket reach outside the db for. Only `onboard` is required; the rest default to the real thing and exist so a test can stand in for them. */
export type Deps = {
  onboard: (project: string) => Promise<unknown>
  usage?: (db: DB) => Usage
  graph?: typeof compileTicketGraph
  dist?: typeof distCheck
  rebuildDue?: typeof rebuildDue
}

export const trainer = (text: string, buttons?: { text: string; data: string }[]) => notify(text, fetch, buttons, { kind: "idea", project: "dobby" })

async function eveningDigest(db: DB) {
  if (!chatSetting("eveningDigest")) return
  const day = new Date().toLocaleDateString("sv")
  if (zoned().getUTCHours() < 19 || db.prepare("SELECT 1 FROM kv WHERE k=?").get(`digest:${day}`)) return
  // fix pushes onto open PRs (onto set) are rework: counted apart, not shipped tickets (audit #12)
  const rows = db.prepare("SELECT id, project, title, note FROM tickets WHERE status='shipped' AND onto IS NULL AND date(updated_at, 'localtime') = ? ORDER BY updated_at").all(day) as {
    id: number
    project: string
    title: string
    note: string | null
  }[]
  const fixes = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE status='shipped' AND onto IS NOT NULL AND date(updated_at, 'localtime') = ?").get(day) as { n: number }).n
  const kvGet = (k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
  await notify(
    digest(rows, (id) => kvGet(`plain:${id}`), fixes),
    fetch,
    undefined,
    { kind: "brief" },
  )
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`digest:${day}`)
}

// "Keep building" (button on the pause ping): the daytime 5-hour cap rises to the night cap until that window resets.
// A run that said Claude's limit is reached holds everything until its reset first (limitHold): the readings lag behind it.
export const allowed = (db: DB, u: Usage) => {
  const h = limitHold(db),
    c = u && blind(u) ? fallbackCool(db) : null,
    e = runErrorHold(db, "build")
  const held = (why: string) => ({ ok: false, why, cap: 0, hold: true })
  if (h) return held(h.why)
  if (c) return held(c)
  if (e) return held(`held: ${e}`)
  const running = runningBuilds(db) // builds still running count against the caps: their spend is not in the reading yet
  if (apiKeyMode()) return spendAllows(db, undefined, undefined, running)
  // no live reading (unreadable, or only an estimate): nothing starts unless the owner chose the old fallback (pacing.unconfirmed)
  if ((!u || u.estimatedFrom) && unconfirmedMode() === "stop") return { ok: false, why: UNCONFIRMED, cap: 0, unconfirmed: true }
  return planCapped(db, u ? budgetAllows(u, zoned().getUTCHours(), capOverride(db), weekPerFive(db), undefined, running) : fallbackAllows(db))
}
/** The gate's words when usage cannot be read: shown on the pause ping and in `dobby limits`. */
export const UNCONFIRMED = "Dobby can't read your Claude usage, so it can't tell if you are under your cap"
/** May a run that is not a ticket build (an eval, a benchmark, an Actions review, a deploy fix) start now? The same gate the builders obey. */
export const gateNow = (db: DB) => allowed(db, readUsage(db))
/** Plan mode: the plan's own answer, unless the optional dollar cap (pacing.planDailyUsd / planWeeklyUsd) says stop. */
const planCapped = (db: DB, g: { ok: boolean; why: string; cap: number }) => {
  if (!g.ok) return g
  const s = planSpendAllows(db)
  return s.ok ? g : s
}
/** A hold (limit reset, failure cooldown, repeated run error) is not a budget pause: no keep-going buttons, its own words in the log. */
const isHold = (g: object) => "hold" in g
const isUnconfirmed = (g: object) => "unconfirmed" in g

/** Once per 5-hour window: tell the owner the builders paused for budget, with a button to keep going. */
async function pausePing(db: DB, u: Usage, why: string, unconfirmed = false) {
  const resetAt = u?.fiveMsToReset ? Date.now() + u.fiveMsToReset : 0
  // one ping per window (per day on a key; per 5 hours while usage cannot be read)
  const key = `budget:paused:${unconfirmed ? `unconfirmed:${Math.floor(Date.now() / (5 * 3_600_000))}` : apiKeyMode() ? `key:${Math.floor(Date.now() / 86_400_000)}` : Math.round(resetAt / 600_000)}`
  if (u) noteWindow(db, u.fiveUsed, u.fiveMsToReset, { paused: true })
  if (db.prepare("SELECT 1 FROM kv WHERE k=?").get(key)) return
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(key)
  const ready = (db.prepare("SELECT count(*) n FROM tickets WHERE status='ready' AND dup_of IS NULL").get() as { n: number }).n
  if (unconfirmed) {
    const text = `Builders paused: ${UNCONFIRMED}\n${ready} ticket(s) waiting. They start again on their own once the usage reading works. Nothing for you to do.`
    if (!discordOn()) console.log(text)
    await notify(text, fetch, undefined, { kind: "health" })
    return
  }
  const full = !!u && (u.weekUsed >= 100 || (!u.noFive && u.fiveUsed >= 100)) // at 100% nothing can be lifted: no buttons
  const weekly = /weekly/.test(why) || full
  const caps = full ? [] : keepGoingCaps(u?.fiveUsed)
  const lim = u || apiKeyMode() ? limitsNow(db, u) : null,
    head = `Builders paused: ${why}\n${ready} ticket(s) waiting. ${lim ? lim.line : "They start again on their own. Nothing for you to do."}`
  // terminal only: no buttons to tap, so the command that lifts the hold is printed instead (the tick of dobby start shares this terminal)
  if (!discordOn()) {
    const lift = lim ? liftHint(lim) : "",
      text = `${head}${lift ? `\n${lift}` : ""}`
    console.log(text)
    await notify(text, fetch, undefined, { kind: "health" })
    return
  }
  await notify(
    `${head}${weekly || !caps.length ? "" : "\n\nOr keep building up to a higher share of this 5-hour window (until it resets; your own sessions get less room):"}`,
    fetch,
    weekly ? undefined : caps.map((c) => ({ text: `▶️ ${c}%`, data: `keepgoing ${c}` })),
    { kind: weekly || !caps.length ? "health" : "approval" },
  ) // no button = nothing to decide: not #needs-you
}

/** No AI, every tick: Discord edits that failed on a network blip go out again, and every project has its channels (self-heal, discord.selfHeal). */
async function chatHousekeeping(db: DB) {
  const { edits, added } = await (await import("./chat/platform.ts")).chatHousekeep(chatProjects())
  if (edits) console.log(`discord: ${edits} kept edit(s) went through`)
  if (added.length)
    fixed(db, `${added.join(", ")} had no Discord channels, so ${added.length > 1 ? "their" : "its"} posts went to #system-status. I added ${added.length > 1 ? "them" : "it"} and made the channels.`)
}

/** Under the disk floor: Dobby's own finished worktrees and old temp folders go first (the same sweeps the hourly job runs; nothing of a running build). */
function cleanOwn(db: DB) {
  const repos = Object.fromEntries(Object.values(loadProjects()).map((x) => [x.name, x.repo]))
  for (const root of WT_ROOTS)
    try {
      sweepTicketWorktrees(db, root, repos)
    } catch (e) {
      console.log(`disk clean: ${(e as Error).message}`)
    }
  void import("./tmpclean.ts").then((m) => m.tmpHousekeeping(db)).catch((e) => console.log(`disk clean: ${(e as Error).message}`))
}

/** What the tick can test for a setup cause: the disk is back over the floor, the repo has its Dobby project. Anything else (a token, the rules, billing) is found out by trying the ticket again. */
const setupProbe: Probe = async (row) => {
  if (row.id === "disk") return freeGbAt(WT) >= diskMinGb()
  if (row.id === "project" && row.repo) return !!(await import("./graphs/review.ts")).projectFor(row.repo)
  return undefined
}

/** setupFailures: the setup cards (one per cause), then the waiting tickets whose cause cleared go back in the queue with one ✅ line. */
async function setupSweep(db: DB) {
  const say = (text: string) => notify(text, fetch, undefined, { kind: "health" })
  try {
    await setupCards(db, say)
    await releaseSetup(db, { probe: setupProbe, say })
  } catch (e) {
    console.log(`setup: ${(e as Error).message}`)
  }
}

/** Since when ready work has been held, and why: `list`, `show` and the health check read this, so every gate decision (tick start and each worker) writes it. */
function noteGate(db: DB, gate: { ok: boolean; why: string }, waiting: number) {
  if (gate.ok || !waiting) db.prepare("DELETE FROM kv WHERE k IN ('cap:blocked-since', 'cap:why')").run()
  else {
    if (!kvGetOne(db, "cap:blocked-since")) noteEvent(db, "pace_hold") // one count per hold, not per tick (usage stats, local until the owner opts in)
    db.prepare("INSERT OR IGNORE INTO kv VALUES ('cap:blocked-since', ?)").run(String(Date.now()))
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('cap:why', ?)").run(gate.why)
  }
}

export async function tick(db: DB, deps: Deps) {
  const readU = deps.usage ?? ((d: DB) => readUsage(d))
  const dist = deps.dist ?? distCheck
  const rebuild = deps.rebuildDue ?? rebuildDue
  const allPaused = paused(db, { kind: "all" })
  if (allPaused) return console.log(`${allPaused} (say "resume everything")`)
  try {
    const d = dist(db)
    if (d.line) console.log(d.line)
    if (d.restart) {
      restartServices()
      process.exit(0)
    }
  } catch (e) {
    console.log(`dist check: ${(e as Error).message}`)
  } // the supervisor starts the tick again on the new build
  void import("./deploy.ts")
    .then((m) => m.runQueuedDeploys(db))
    .then((r) => r.forEach((l) => console.log(l)))
    .catch((e) => console.log(`queued deploys: ${e}`)) // deploys held by a pause run once it ends (also on auto-resume)
  void import("./watch.ts")
    .then((m) => m.onCall(db))
    .then((r) => r.forEach((l) => console.log(l)))
    .catch((e) => console.log(`on-call: ${e}`)) // config watch.onCall (default off): an error spike or a failing health check files a fix ticket
  await eveningDigest(db).catch((e) => console.log(`digest: ${e}`))
  await (
    await import("./standup.ts")
  )
    .voiceStandup(db)
    .then((l) => l && console.log(l))
    .catch((e) => console.log(`voice standup: ${e}`)) // config standup.voice, default off
  await flushDigest(db).catch((e) => console.log(`notify digest: ${e}`)) // config notify.digest: held non-urgent messages go out as one
  const upd = autoUpdateMode()
  try {
    const l = updateCheck(db, { auto: upd === "on", ask: upd === "ask", post: (t) => void notify(t).catch((e) => console.log(`update note: ${e}`)) })
    if (l) console.log(l)
  } catch (e) {
    console.log(`update check: ${(e as Error).message}`)
  } // once a day; a git checkout never updates
  try {
    // after an update: defaults that changed for settings the owner has not set keep their old value until they say yes (src/defaults-note.ts)
    const ch = (await import("./defaults-note.ts")).defaultsCheck(db)
    if (ch.length) {
      const { changeNote } = await import("./defaults-note.ts")
      console.log(`defaults: ${ch.length} changed default(s) kept at the old value`)
      await notify(changeNote(ch))
    }
  } catch (e) {
    console.log(`defaults check: ${(e as Error).message}`)
  }
  // No AI: runs even when the budget skips. At most every 10 min: the tick now runs every minute, GitHub limits issue creation.
  const boardAt = Number((db.prepare("SELECT v FROM kv WHERE k='board:at'").get() as { v: string } | undefined)?.v ?? 0)
  if (Date.now() - boardAt > 10 * 60_000) {
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('board:at', ?)").run(String(Date.now()))
    try {
      for (const l of syncBoard(db)) console.log(l)
    } catch (e) {
      console.log(`board: ${(e as Error).message}`)
    }
    try {
      for (const l of await (await import("./gh-issues.ts")).issueIntake(db)) console.log(l)
    } catch (e) {
      console.log(`issues: ${(e as Error).message}`)
    } // github.issueLabel, default off
  }
  // Tickets in fixing for over 24h: one #needs-you card each (Haiku only for a card's first summary).
  await chatHousekeeping(db)
  if (setupOn()) await setupSweep(db) // setupFailures: setup cards out, waiting tickets back in the queue once their cause clears
  for (const l of await stuckScan(db).catch((e) => [`stuck: ${(e as Error).message}`])) console.log(l)
  if (config().shipMergedPrs ?? true)
    try {
      for (const l of shipMerged(db, config().shipMergedMinutes ?? 5)) console.log(l)
    } catch (e) {
      console.log(`ship merged: ${(e as Error).message}`)
    } // no AI; at most every shipMergedMinutes
  try {
    for (const l of cleanNeedsYou(db, config().needsYouCleanMinutes ?? 60)) console.log(l)
  } catch (e) {
    console.log(`needs-you clean: ${(e as Error).message}`)
  } // no AI; at most hourly
  if (config().experiments?.length)
    for (const l of await (await import("./experiment-stop.ts")).stopScan(db).catch((e) => {
      console.log(`experiment stop: ${(e as Error).message}`)
      return [] as string[]
    })) {
      console.log(l)
      await notify(l, fetch, undefined, { kind: "health" })
    } // no AI; an arm far behind its control stops
  try {
    ;(await import("./experiment-watch.ts")).watchScan(db)
  } catch (e) {
    console.log(`experiment watch: ${(e as Error).message}`)
  } // no AI; one row of metrics per finished day
  const held = lockHeld(db)
  if (held && !held.stale) return console.log("busy: another tick is running")
  if (held) console.log(`took over a stale tick lock: ${held.stale}`)
  const u = readU(db)
  if (u) noteWindow(db, u.fiveUsed, u.fiveMsToReset)
  const gate = allowed(db, u)
  const waiting = (db.prepare("SELECT count(*) n FROM tickets WHERE status='ready'").get() as { n: number }).n
  noteGate(db, gate, waiting)
  if (!gate.ok) {
    if ((u || apiKeyMode() || isUnconfirmed(gate)) && waiting && !isHold(gate)) await pausePing(db, u, gate.why, isUnconfirmed(gate)) // a limit hit was told by claude(); its buttons cannot lift it
    return console.log(`skip: ${u && !apiKeyMode() && !isHold(gate) && !isUnconfirmed(gate) ? limitsNow(db, u).line : gate.why}`)
  }
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('lock', ?)").run(lockValue())
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('tick:start', ?)").run(String(Date.now())) // the lock's own time is the heartbeat; status shows "running since" this
  // Heartbeat: the lock stays fresh while this process lives; if it dies, the next tick sees the pid gone (or the heartbeat LOCK_MS old) and takes over.
  const beat = setInterval(() => db.prepare("INSERT OR REPLACE INTO kv VALUES ('lock', ?)").run(lockValue()), 5 * 60_000)
  try {
    // We hold the lock, so a ticket still marked running was cut off (crash, reinstall, reboot): put it back.
    // Its LangGraph checkpoint makes it resume where it stopped, not start over.
    // A running ticket whose builder is still alive (`dobby run`, a fix path: they build outside this lock) is not cut off.
    const cut = resetOrphans(db)
    const orphans = cut.length
    if (orphans) {
      console.log(`resumed ${orphans} cut-off ticket(s)`)
      fixed(
        db,
        `${orphans} build${orphans > 1 ? "s were" : " was"} cut off (restart or crash) and ${orphans > 1 ? "are" : "is"} back in the queue, picking up where ${orphans > 1 ? "they" : "it"} stopped:\n${cut.map((c) => `• ${c.project}: ${c.title}`).join("\n")}`,
      )
    }
    // A parent that failed or was declined strands its children (they wait for "shipped"): tell the owner once per parent.
    for (const o of depNotices(db)) await notify(o.text, fetch, undefined, { kind: "stuck" })
    // Goals: the owner edits them in projects/<app>.md; the table follows, and every ticket links to one.
    for (const p of Object.values(loadProjects())) syncGoals(db, p.name, p.rules)
    // An active project with nothing ready gets a Lead run first (at most every 10 minutes), so the queue refills itself.
    // Program Manager every cycle (no AI unless a program finished): merged/closed PRs, one re-queue, next ticket, status.
    // A fresh install spends nothing until the user queues a ticket (pacing.idleUntilQueued): no programs, planning, Engineering Manager or Scout.
    const queuedYet = workQueued(db)
    if (!queuedYet) console.log("planning waits: nothing has been queued yet (queue a ticket to start; pacing.idleUntilQueued)")
    if (queuedYet)
      for (const p of Object.values(loadProjects()).filter((x) => !x.paused && !paused(db, { kind: "planning", project: x.name })))
        for (const l of await runPrograms(db, p.name).catch((e) => [`programs ${p.name}: ${(e as Error).message}`])) console.log(l)
    // Idle window (owner, 19 Oct): past its midpoint under 30% used means the queue is too short: the Lead promotes more, and 3 workers run by day.
    const idle = !!u && windowIdle(u)
    // Process roles get at most 20% and are throttled first: when this says no, only builders run this cycle.
    const p0 = processAllowed(db, gate, u?.fiveUsed)
    const proc = queuedYet ? p0 : { ok: false, why: "nothing queued yet" }
    if (!p0.ok) console.log(`process roles wait: ${p0.why}`)
    // Product Manager daily from 06:00 IST (Opus), then one Area PM (Sonnet); both feed the Engineering Manager.
    if (proc.ok) for (const p of pmDue(db, loadProjects())) console.log(await runProduct(db, p.name, "pm").catch((e) => `pm ${p.name}: ${(e as Error).message}`))
    if (proc.ok) for (const p of areaDue(db, loadProjects())) console.log(await runProduct(db, p.name, "area").catch((e) => `area pm ${p.name}: ${(e as Error).message}`))
    // Engineering Manager: the week's plan on Monday from 06:30 IST (Opus), then a daily top-up when nothing is ready.
    if (proc.ok) for (const l of await runLeads(db, idle)) console.log(l)
    // Coach: once a night, one repeated mistake and a rule or fix for it (owner, 17 Oct: improve daily); the web skill search is its own weekly job (coach.skills, off by default)
    if (proc.ok && scoutDue(db)) console.log(await scout(db, trainer).catch((e) => `coach: ${(e as Error).message}`))
    if (proc.ok && skillsDue(db)) console.log(await coachSkills(db, trainer).catch((e) => `coach skills: ${(e as Error).message}`))
    // Weekly usage review (usageReport.review.enabled, default off): one Sonnet run over the drain and overspend reports; each item waits for the owner's tap
    if (proc.ok) {
      const ur = await import("./usage-review.ts")
      if (ur.reviewDue(db)) console.log(await ur.usageReview(db).catch((e) => `usage review: ${(e as Error).message}`))
    }
    // Parallel + chained (owner, 16 Oct: "otherwise tokens won't be used"): WORKERS builders, each takes the next
    // ready ticket as soon as it finishes, while the budget allows. Claiming is synchronous (better-sqlite3), so two
    // workers can never take the same ticket. Each ticket has its own worktree and branch.
    // ponytail: two tickets touching the same lines conflict at merge; that ticket fails with "merge conflict"
    // and the Lead re-queues it. Add a pre-merge rebase if that shows up often.
    // No chain cap (owner, 18 Oct: "remove all such limits"): each worker keeps taking tickets until nothing is ready.
    // Worker cap back on 20 Oct: 16 parallel builders on the 10-core / 16 GB Mac hit load 38 and 1.9 GB free while the usage
    // budget was fine (5h window 42%), so the machine, not the budget, is the limit. 4 by day, 6 at night.
    const hr = zoned().getUTCHours(),
      day = hr >= 8 && hr < 23
    const workers = blindWorkers(
      u,
      Math.min(builderCap(config().builders, hr), Math.max(idle && day ? 3 : 1, (db.prepare("SELECT count(*) n FROM tickets WHERE status='ready'").get() as { n: number }).n)),
    ) // blind (no live reading): pacing.fallbackWorkers wide
    const seen = new Set<number>()
    let halted = false // a worker stopped for a gate or a failure: no new worker starts this tick (the next tick re-checks everything)
    const worker = async (w: number) => {
      const stop = (msg: string) => {
        halted = true
        console.log(`[w${w}] stops: ${msg}`)
      }
      for (let i = 0; ; i++) {
        const u2 = readU(db)
        const g2 = allowed(db, u2)
        noteGate(db, g2, g2.ok ? 0 : (db.prepare("SELECT count(*) n FROM tickets WHERE status='ready'").get() as { n: number }).n) // health reads the decision builders act on, not the one this tick made when it started
        if (!g2.ok) {
          // not halted: the top-up below starts a builder again once the gate allows (brake lifts, pacing settings change), while other builds still run
          if ((u2 || apiKeyMode() || isUnconfirmed(g2)) && !isHold(g2)) await pausePing(db, u2, g2.why, isUnconfirmed(g2))
          return console.log(`[w${w}] stops: ${u2 && !apiKeyMode() && !isHold(g2) && !isUnconfirmed(g2) ? limitsNow(db, u2).line : g2.why}`)
        }
        const bp = paused(db, { kind: "builders" })
        if (bp) return stop(`${bp} (resume from the dashboard or \`dobby resume\`)`)
        const mem = memoryHold(db, config().builders?.minFreePct)
        if (mem) return console.log(`[w${w}] stops: ${mem}`) // a machine hold passes: no halt, the top-up below starts a builder once it clears
        const load = loadHold(db, config().builders) // day and night: builders.max and maxQuietHours are ceilings, the machine load can lower them
        if (load) return console.log(`[w${w}] stops: ${load}`)
        const disk = setupOn() ? diskSetupHold(db, { free: () => freeGbAt(WT), clean: () => cleanOwn(db) }) : diskHold(db, config().build?.minFreeGb) // before any ticket is claimed; setupFailures: under diskMinGb Dobby's own worktrees and temp folders are cleaned first, and the card is a setup card
        if (disk.why) {
          halted = true
          if (disk.first && !setupOn()) await notify(`${disk.why}\n${DISK_CLEANUPS}`, fetch, undefined, { kind: "health" })
          return console.log(`[w${w}] stops: ${disk.why}`)
        }
        if (rebuild(db)) return stop("main has new code; the next tick rebuilds dist/ and builds on it") // a run lasts hours: without this the tick never drains and never rebuilds
        const t = nextTicket(db, seen) // a ticket already tried this run (back in the queue) is skipped, the next ready one is taken
        if (!t) return console.log(`[w${w}] done after ${i} ticket(s): nothing ready`)
        seen.add(t.id)
        if (u2) noteWindow(db, u2.fiveUsed, u2.fiveMsToReset, { build: true })
        else if (!apiKeyMode()) fallbackStarted(db)
        const release = reserveBuild() // counted against the week while it runs: the next worker's check sees it
        if ((await buildTicket(db, t, `w${w}`, g2.why, deps).finally(release)) === "stop") {
          halted = true
          return
        }
        if (blind(u2) && getTicket(db, t.id)?.status === "failed") {
          fallbackFailed(db)
          return stop(`#${t.id} failed while usage is unreadable (pacing.fallbackFailCooldownMin)`)
        } // blind: a failure does not chain into the next build
      }
    }
    // Workers that find nothing ready exit and are not replaced. But a ticket that turns ready while the tick runs (a Lead refill, a re-queue)
    // gets a new worker, up to this hour's cap, and every worker checks the same budget, memory and disk gates before it claims (builders.rescanSeconds).
    const running = new Set<Promise<void>>()
    let n = 0
    const start = () => {
      const w = ++n
      const p: Promise<void> = worker(w)
        .then(
          () => {},
          (e) => {
            halted = true
            console.log(`[w${w}] crashed: ${(e as Error).message}`)
          },
        )
        .finally(() => running.delete(p))
      running.add(p)
    }
    for (let i = 0; i < workers; i++) start()
    while (running.size) {
      await Promise.race([...running, new Promise((r) => setTimeout(r, (config().builders?.rescanSeconds ?? 30) * 1000))])
      if (!running.size) break // the last worker ended: tickets that turn ready now wait for the next tick
      const cap = blindWorkers(readU(db), builderCap(config().builders, zoned().getUTCHours()))
      while (!halted && running.size < cap && allowed(db, readU(db)).ok && !memoryHold(db, config().builders?.minFreePct) && !loadHold(db, config().builders) && nextTicket(db, seen)) start() // the gate is checked here too: a worker started into a shut gate stops at once, and with other builds still running that loop would never yield to the timer // a worker claims its ticket before its first await, so the next look sees one fewer ready
    }
  } finally {
    clearInterval(beat)
    db.prepare("DELETE FROM kv WHERE k='lock'").run()
  }
}

/** Runs one ticket through the graph: claims it, onboards the project first if needed, never throws. `why` is the budget line shown in the log. */
export async function buildTicket(db: DB, t: Ticket, w: string, why: string, deps: Deps): Promise<"ok" | "stop"> {
  if (!claimTicket(db, t.id)) {
    console.log(`[${w}] #${t.id} is already running in another process; not starting it twice`)
    return "ok"
  } // claim before any await, atomically
  setBuildClaim(db, t.id) // so a tick's orphan reset (any process) leaves this live build alone
  try {
    return await ticketScope.run({ db, id: t.id }, () => withExperiment(db, t.id, undefined, () => buildClaimed(db, t, w, why, deps)))
  } finally {
    clearBuildClaim(db, t.id)
    db.prepare("DELETE FROM kv WHERE k=?").run(`cancel:${t.id}`)
  } // the build is over: the cancel guard is no longer needed
}
async function buildClaimed(db: DB, t: Ticket, w: string, why: string, deps: Deps): Promise<"ok" | "stop"> {
  try {
    syncBoard(db, { only: t.id })
  } catch {} // the board shows "Building" now, not at the next tick
  if (!db.prepare("SELECT 1 FROM kv WHERE k=?").get(`onboarded:${t.project}`)) {
    setTicket(db, t.id, { status: "ready" })
    console.log(`[${w}] ${t.project} was never onboarded; onboarding first`)
    await deps.onboard(t.project)
    return "stop"
  }
  const dir = t.onto ? loadProjects()[t.project]?.repo : undefined
  const done = dir && t.onto ? await prDone(dir, t.onto) : null
  if (done) {
    setTicket(db, t.id, { status: "declined", note: `PR on ${t.onto} is ${done.toLowerCase()}; nothing left to fix` })
    console.log(`[${w}] #${t.id}: PR on ${t.onto} ${done.toLowerCase()}, closed`)
    return "ok"
  }
  console.log(`[${w}] #${t.id} ${t.project}: ${t.title} (${why})`)
  const app = (deps.graph ?? compileTicketGraph)(db)
  const cfg = thread(t.id)
  // A ticket sent back to "ready" restarts from scratch; a crashed one resumes from its last checkpoint.
  // One broken ticket must not crash the whole tick (17 Oct: #242's PR branch was gone, every tick died all night).
  try {
    const snap = await app.getState(cfg)
    const out = await app.invoke(resumeInput(snap, t.id), cfg)
    console.log(`[${w}] ` + (out.log as string[]).join(`\n[${w}] `))
    try {
      syncBoard(db, { only: t.id })
    } catch {}
  } catch (e) {
    await reportCrash(e, "tick", db) // opt-in crash reports: class and place only
    const why = (e as Error).message.slice(0, 300)
    // Known case, healed in place: a fix ticket whose PR branch is gone (merged or closed) has nothing left to do.
    if (t.onto && /couldn't find remote ref/.test(why)) {
      setTicket(db, t.id, { status: "declined", note: `PR branch ${t.onto} is gone (merged or closed); nothing left to fix` })
      console.log(`[${w}] #${t.id}: PR branch gone, closed`)
      return "ok"
    }
    // Claude signed out: nothing is wrong with the ticket. Put it back untouched and stop this worker (every build would fail the same way); claude() already pinged the owner once.
    // Claude did not start (binary missing or mid-update): same treatment, no owner ping; the next tick tries again.
    if (why.startsWith("Claude did not start")) {
      setTicket(db, t.id, { status: "ready", note: why })
      console.log(`[${w}] #${t.id}: ${why}; ticket put back, worker stops`)
      return "stop"
    }
    if (STOPPED.test(why)) {
      setTicket(db, t.id, { status: "ready", note: why })
      console.log(`[${w}] #${t.id}: ${why}; ticket put back, worker stops`)
      return "stop"
    }
    setTicket(db, t.id, { status: "failed", note: `crashed: ${why}` })
    console.log(`[${w}] #${t.id} crashed, marked failed, moving on: ${why}`)
    // Unknown case: Dobby files a ticket on itself (once per distinct error) and a builder fixes it like any other bug.
    // Only when the self project (config selfProject) exists: with none, a ticket on it could never be built and would loop. Then the crash is logged here and told to the owner once.
    const title = `Fix Dobby crash: ${why.split("\n")[0].slice(0, 120)}`
    const self = selfProject()
    if (!self) {
      const key = `crash-told:${title}`
      console.log(`[${w}] crash on #${t.id} (${t.project}), no "${config().selfProject ?? "dobby"}" project to file a fix on: ${clip((e as Error).stack ?? why, 600)}`)
      if (!db.prepare("SELECT 1 FROM kv WHERE k=?").get(key)) {
        db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(key)
        await notify(
          `🩺 Dobby crashed while building "${shortTitle(t.title)}" (${t.project}) and has no project of its own to file a fix in.\n${title}\nThe ticket was set aside and the rest keeps building. To see the error, open the tick log.`,
          fetch,
          undefined,
          { kind: "health" },
        ).catch(() => {})
      }
    } else if (!isDuplicate(db, self, title, true)) {
      const { id } = addTicket(db, {
        project: self,
        title,
        size: smallest(),
        priority: 95,
        done_when: `The tick no longer crashes this way. Ticket #${t.id} (${t.project}) hit it.\nError:\n${clip((e as Error).stack ?? why, 1500)}\nAdd a test that reproduces it.`,
      })
      setTicket(db, id, { status: "ready" })
      if (chatSetting("selfFixNotes"))
        await notify(
          `🩺 Dobby crashed and filed a ticket to fix itself\n${title}\n"${shortTitle(t.title)}" in ${t.project} was set aside and the rest keeps building. Nothing for you to do.`,
          fetch,
          undefined,
          { kind: "health" },
        )
    }
  }
  return "ok"
}
