// dobby <command>
// The command list (what `dobby help` prints, and the MCP form of each command) is src/commands.ts and src/actions.ts: add a command in both, tests/commands.test.ts checks.
import { sizeNames } from "./sizes.ts"
import { docsCommand } from "./docs.ts"
import { onboardRead } from "./onboard-read.ts"
import { capacityFromDb, DATA, WT, WT_ROOTS, open } from "./db.ts"
import {
  selfLinkedModules,
  runEndText,
  setSize,
  sizesText,
  installCmd,
  companyPath,
  doctor,
  plainReason,
  dropIdea,
  undoIdea,
  syncGoals,
  milestonesOf,
  apiKeyMode,
  KEEP_GOING_MAX,
  reviewBudget,
  claude,
  company,
  getTicket,
  home,
  ideaToTicket,
  isDuplicate,
  loadProjects,
  loadRole,
  memoryDir,
  parseGroups,
  queueTicket,
  readUsage,
  fallbackFailed,
  runErrorHold,
  usageKind,
  ROOT,
  runAsync,
  semaphore,
  stampLogs,
  sweepOrphanProcesses,
  sweepRebaseWorktrees,
  timeoutMs,
  doTimeoutMs,
  reserveBuild,
  lockHeld,
  reapDead,
  LOCK_MS,
} from "./lib.ts"
import { actionArgs, discardProposal, FRONT_DESK_ARGS, parseProposal, preview, runForeman, sendProposal, storeProposal, typedNeedsTap, type Proposal } from "./frontdesk.ts"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { plan as servicePlan, requireConfig, service, servicePath, startConflicts } from "./service.ts"
import { explain as explainPolicy } from "./policy.ts"
import { paused, pauseList, parsePause } from "./pause.ts"
import { compileTicketGraph } from "./graphs/ticket.ts"
import { runLead } from "./graphs/lead.ts"
import { runProduct } from "./graphs/product.ts"
import { autonomyLine, tagFor, TAGS, touch } from "./usage.ts"
import { runCos } from "./graphs/cos.ts"
import { cancelTicket, stuckTap } from "./stuck.ts"
import { decideLesson, setReason } from "./lessons.ts"
import { allowed, buildTicket, gateNow, tick, trainer } from "./tick.ts"
import { deleteRule, rulesOf } from "./reviewer/commands.ts"
import { acceptReview, automergeStrict, fixFinding, gateTap, fixReview, manualReview, instantScan, reviewOnce, scan, settingsFor } from "./graphs/review.ts"
import { tapMiss } from "./misses.ts"
import type { DB } from "./db.ts"
import { chatOn as discordOn } from "./chat/platform.ts"
import type { Event } from "./chat/common.ts"
import { scanIfDue } from "./scan-due.ts"
import { asIs, notify, parseReply } from "./notify.ts"
import { installSkill, mergeScout, rejectScout, scout, scoutCard, scoutSays, undoScout } from "./scout.ts"
import { startTelemetry, traceContent } from "./telemetry.ts"
import { guardReportText, traceCommand } from "./trace.ts"
import { config, configDir, privatePath, projectsDir, strayDrafts, zoned } from "./config.ts"
import { age, commandHelp, helpText, isStatusAsk, limitsNow, statusText, tickRuns, updateBoard } from "./view.ts"
import { configSetText } from "./config-edit.ts"
import { flushUsage, noteEvent, noteExpEnd, noteUse, reportCrash } from "./stats.ts"
import { COMMANDS } from "./stats-schema.ts"
import { missingId, unknownCommand } from "./plain-words.ts"
import {
  UserError,
  afterIds,
  applyAgentCmd,
  applyAgentEdit,
  applyAgentWords,
  refuse,
  addTicketText,
  addUsage,
  answerTicket,
  dependText,
  listText,
  pauseAct,
  queueText,
  receiptText,
  runAction,
  showText,
} from "./actions.ts"

const CHAT_NAME = { discord: "Discord", slack: "Slack", telegram: "Telegram" } as const
// the dashboard opens its own read-only handle; every other command gets the read-write one
const [cmd, ...a] = process.argv.slice(2)
// help and unknown commands never open the database (a first look must not create the data dir)
const KNOWN = new Set([...readFileSync(new URL(import.meta.url), "utf8").matchAll(/^\s+((?:case "[\w-]+":\s*)+)/gm)].flatMap((m) => [...m[1].matchAll(/"([\w-]+)"/g)].map((x) => x[1]))) // every `case "a": case "b":` on a line counts (src/cli.ts run directly used to miss resume and hint)
if (!cmd || ["help", "--help", "-h"].includes(cmd)) {
  console.log(helpText(a.includes("--all")))
  process.exit(0)
}
if (["--version", "-v", "version"].includes(cmd)) {
  console.log((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version)
  process.exit(0)
} // jobs run this once at install to prove node and the path work
if (a.some((x) => x === "--help" || x === "-h") && (KNOWN.has(cmd) || cmd === "docs" || cmd === "mcp")) {
  console.log(commandHelp(cmd))
  process.exit(0)
} // never runs the command: `dashboard --help` must not start a server
if (cmd === "docs") {
  const r = docsCommand(a[0])
  if (r.err) console.error(r.err)
  console.log(r.out)
  process.exit(r.code)
}
if (cmd === "mcp") {
  await (await import("./mcp.ts")).serve()
  process.exit(0)
} // stdout is the protocol: before open(), whose sweep prints
if (!KNOWN.has(cmd)) {
  console.error(unknownCommand(cmd, [...KNOWN]))
  process.exit(1)
}
{
  const bad = missingId(cmd, a)
  if (bad) {
    console.error(bad)
    process.exit(1)
  }
} // one check for every command that takes a ticket id, before the database opens
if ((cmd === "init" || cmd === "setup") && (!a[0] || a[0].startsWith("--")) && (a.includes("--dry-run") || a.includes("--dry"))) {
  // a dry run writes nothing: before open(), which creates the data dir and database
  const folders = (await import("./setup-steps.ts")).projectFolders(a)
  console.log(await (await import("./setup.ts")).setupDry({ noJobs: a.includes("--no-jobs"), projects: folders.length ? folders : undefined }))
  process.exit(0)
}
if ((cmd === "init" || cmd === "setup") && a[0] && !a[0].startsWith("--") && (a.includes("--dry-run") || a.includes("--dry"))) {
  try {
    console.log(await initDry(a[0]))
    process.exit(0)
  } catch (e) {
    console.error((e as Error).message)
    process.exit(1)
  }
} // init <project> --dry-run: also before open()
if ((cmd === "init" || cmd === "setup") && a.includes("--plan")) {
  // the plan writes nothing either: JSON on stdout
  const folders = (await import("./setup-steps.ts")).projectFolders(a)
  console.log(JSON.stringify(await (await import("./setup-plan.ts")).makePlan({ projects: folders }), null, 2))
  process.exit(0)
}
const db = cmd === "dashboard" ? (undefined as unknown as DB) : open()
if (db && COMMANDS.includes(cmd as never)) noteUse(db, `cmd:${cmd}`) // a local note; usage stats list the command names only if the owner turned them on
// A process killed mid-rebase (timeout, restart) leaves <worktrees>/*-rebase behind: every Dobby process clears the stale ones first.
if (cmd !== "dashboard") for (const n of WT_ROOTS.flatMap((root) => sweepRebaseWorktrees(root))) console.log(`removed a stale rebase worktree: ${n}`)
// Dev servers a builder started outlive its deleted worktree (wrangler's workerd): stop them.
if (cmd === "tick") {
  const p = WT_ROOTS.flatMap((root) => sweepOrphanProcesses(root))
  if (p.length) console.log(`stopped ${p.length} process(es) left from deleted worktrees`)
}

const tickDeps = { onboard: (p: string) => onboard(p) } // tick.ts holds the scheduler step; the db and onboarding come from here

const answer = async (id: number, decision: "approve" | "decline") => log(await answerTicket(db, id, decision))
const log = (m: string) => (refuse(m), console.log(m), m) // a refusal ("no ticket #1", "Can't ...") is an error line and exit 1 for every verb

/** Anything that is not a command goes to a small Haiku agent: the dobby CLI, this folder, and read-only mail/calendar/Drive. */
async function usageNow() {
  try {
    const u = await import("./usage.ts")
    return `${u.report(db, 1)}\n\n${u.report(db, 7)}`
  } catch (e) {
    return `(usage not available: ${(e as Error).message})`
  }
}

/** A draft or a Dobby action as a #needs-you card with Send / Do it and Discard: never sent or run from here (audit 20 Oct, item 4). */
async function propose(proposal: Proposal) {
  const id = storeProposal(db, proposal)
  const action = proposal.kind === "command"
  await notify(
    preview(id, proposal, db),
    fetch,
    [
      { text: action ? "✅ Do it" : "📤 Send", data: `send ${id}` },
      { text: "🗑 Discard", data: `discard ${id}` },
    ],
    { kind: "proposal" },
  )
  return `${action ? `\`dobby ${proposal.body}\` is waiting for your Do it` : `Draft ${id} is waiting for your Send`} in ${discordOn() ? "#needs-you" : "the message above"}.`
}

async function frontDesk(text: string, replyTo: string) {
  if (isStatusAsk(text)) return statusText(db, Date.now(), limitsNow(db)) // no AI, instant
  // The owner typed an action word for word ("queue 12", "pause everything"): their own words, so it runs as before, no AI,
  // except deploys, migrations and review overrides, which get a Do it card even when typed (owner, 20 Oct). run/company go to
  // the background so the listener never waits on them. Anything the front desk itself wants to do is a proposal (below).
  const typed = text.trim().replace(/\s+/g, " ")
  const own = actionArgs(typed)
  if (own && typedNeedsTap(typed)) return `${await propose({ kind: "command", to: [], subject: "", body: typed })}`
  if (own?.background) return runForeman(own.args, true).out + `: dobby ${typed}`
  if (own) return inChild(own.args)
  const role = loadRole("front-desk")
  const { recent } = await import("./notify.ts")
  const past = recent((db.prepare("SELECT v FROM kv WHERE k='tg:history'").get() as { v: string } | undefined)?.v)
  const convo = past.length ? `\n\nEARLIER IN THIS CONVERSATION (oldest first):\n${past.map((m) => `${m.who}: ${m.text.slice(0, 600)}`).join("\n")}` : ""
  const r = await claude(db, {
    project: "dobby",
    kind: "front-desk",
    model: role.meta.model ?? "haiku",
    effort: role.meta.effort,
    cwd: ROOT,
    // usage is always on hand (owner, 17 Oct: "nothing should be a command"); kept fresh by the 2-minute sampler
    prompt: `${role.body}${convo}\n\nCLAUDE USAGE NOW (answer usage, cost, token and limit questions from this; API-$ = what it would cost on the API, not money spent):\n${await usageNow()}\n\nMESSAGE: ${text}${replyTo ? `\n(It replies to this Dobby message: ${replyTo.slice(0, 1500)})` : ""}`,
    args: FRONT_DESK_ARGS,
  })
  const { reply, proposal } = parseProposal(r.ok ? r.text : "")
  let answer = (r.ok ? reply : `Couldn't handle that (${plainReason(r.reason)}). Try again, or ask at the Mac.`).slice(0, 3500)
  if (proposal) answer += `\n\n${await propose(proposal)}`
  else if (/"propose"/.test(r.text)) answer += "\n\n(The draft was dropped: it was malformed or held something that looks like a secret, so nothing is waiting. Ask again.)"
  const now = Date.now()
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('tg:history', ?)").run(JSON.stringify([...past, { at: now, who: "you", text }, { at: now, who: "foreman", text: answer }]))
  return answer
}

/** An owner command (button or typed): it ran, so it counts as an owner touch on its ticket, with a reason tag. */
async function command(text: string, replyTo = ""): Promise<string | null> {
  const out = await act(text, replyTo)
  if (out !== null) touch(db, { ticket: touchedTicket(text, replyTo), kind: "tap", tag: tagFor(text.trim()), note: text.trim().slice(0, 100) })
  return out
}
/** The ticket an owner command is about: "approve 12", "queue 12", a reply naming #12, or the ticket behind a PR. */
function touchedTicket(text: string, replyTo: string): number | null {
  const t = text.trim()
  const pr = t.match(/^(?:reviewfix|reviewaccept|gateallow|gatekeep)\s+([\w.-]+\/[\w.-]+)\s+(\d+)(?:\s+\w+)?$/i)
  if (pr) return (db.prepare("SELECT id FROM tickets WHERE note LIKE ? ORDER BY id DESC LIMIT 1").get(`%github.com/${pr[1]}/pull/${pr[2]}%`) as { id: number } | undefined)?.id ?? null
  if (/^(agentcmd|deploynow|watchrevert|watchkeep|confirm|keep|send|discard|buildidea|dropidea|undoidea|scoutmerge|scoutreject|undo-scout|coachmerge|coachreject|undo-coach|feedbackpost)/i.test(t))
    return null
  return Number(t.match(/#?(\d+)/)?.[1] ?? replyTo.match(/#(\d+)/)?.[1]) || null
}

/** One turn of an idea brainstorm: Sonnet, read-only, one resumed session per idea so the cache stays warm. Never builds. */
async function brainstorm(ideaId: number, text: string) {
  const i = db.prepare("SELECT * FROM ideas WHERE id=?").get(ideaId) as {
    project: string
    title: string
    why: string | null
    evidence: string | null
    risks: string | null
    size: string | null
    experiment: string | null
  }
  const role = loadRole("brainstorm")
  const fresh = !db.prepare("SELECT 1 FROM kv WHERE k=?").get(`sess:idea-${ideaId}`)
  const card = `IDEA #${ideaId} (${i.project}): ${i.title}\nWhy now: ${i.why ?? ""}\nRisks: ${i.risks ?? ""}\nSize: ${i.size ?? ""}\nFirst test: ${i.experiment ?? ""}\nEvidence: ${(i.evidence ?? "").slice(0, 800)}`
  const r = await claude(db, {
    project: i.project,
    kind: "brainstorm",
    model: role.meta.model ?? "sonnet",
    effort: role.meta.effort,
    cwd: loadProjects()[i.project]?.repo ?? ROOT,
    session: `idea-${ideaId}`,
    prompt: `${fresh ? `${role.body}\n\n${card}\n\n` : ""}OWNER: ${text || "(the owner just gave this idea a 👍: open the brainstorm)"}`,
    args: ["--setting-sources", "project", "--allowedTools", "Read,Glob,Grep", "--disallowedTools", "Edit,Write,NotebookEdit,WebFetch,Bash"],
  })
  return r.ok ? r.text.trim().slice(0, 1900) : `Couldn't think that through (${r.reason}). Send it again.`
}

/** An owner command from a button or a typed reply: approve/decline/queue <ticket>, send/discard <draft>, reviewfix/reviewaccept <repo> <pr>. null = not a command. */
/** Coach's voice in #dobby-ideas (its changes, with their Undo button). */

async function act(text: string, replyTo = ""): Promise<string | null> {
  // "undo-scout <sha>" (or undo-coach): the ↩️ button under a Coach change: a revert pull request (or closing the change's own PR if it never
  // merged). Never the owner's checkout, never a push to main (audit 20 Oct, item 5). Buttons on old cards keep the scout forms.
  const us = text.trim().match(/^undo-(?:scout|coach)\s+([0-9a-f]{7,40})$/i)
  if (us) return undoScout(db, us[1])
  // ✅ Approve / 🗑 Reject on a Coach card (changing what agents may do is the owner's call)
  const sc = text.trim().match(/^((?:scout|coach)merge|(?:scout|coach)reject)\s+([\w.-]+\/[\w.-]+)\s+(\d+)$/i)
  if (sc) return /merge$/i.test(sc[1]) ? mergeScout(db, sc[2], Number(sc[3])) : rejectScout(db, sc[2], Number(sc[3]))
  // pause / resume with levels (src/pause.ts): bare = builders; all|everything also stops the tick, killing the running builds (they resume from their checkpoints).
  const pc = parsePause(text)
  if (pc) return pauseAct(db, pc)
  const rv = text.trim().match(/^(reviewfix|reviewaccept)\s+([\w.-]+\/[\w.-]+)\s+(\d+)$/i)
  if (rv) return rv[1].toLowerCase() === "reviewfix" ? fixReview(db, rv[2], Number(rv[3])) : acceptReview(db, rv[2], Number(rv[3]))
  const gt = text.trim().match(/^(gateallow|gatekeep)\s+([\w.-]+\/[\w.-]+)\s+(\d+)\s+(\w+)$/i) // the buttons on a "same block twice" card
  if (gt) return gateTap(db, gt[1].toLowerCase() as "gateallow" | "gatekeep", gt[2], Number(gt[3]), gt[4])
  const r1 = text.trim().match(/^reviewfixone\s+(\d+)(?:\s+\d+)?$/i) // a "🛠 Fix N" button on the failure card: just that comment (the optional number is the button's label)
  if (r1) return fixFinding(db, Number(r1[1]))
  // "deploynow <project> [migrate <sha>]": the 🚀 / 🔁 buttons on deploy pings (migrate = owner OK'd the data migrations shown for <sha>)
  const dn = text.trim().match(/^deploynow\s+([\w-]+)(\s+migrate(?:\s+([0-9a-f]{7,40}))?)?$/i)
  if (dn) return (await import("./deploy.ts")).deployProject(db, dn[1], { tapped: true, migrate: Boolean(dn[2]), at: dn[3] })
  const wr = text.trim().match(/^watch(revert|keep)\s+([\w-]+)$/i) // the "↩️ Merge revert" / "Keep it" buttons on a "Deploy broke production" card (src/watch.ts)
  if (wr) {
    const w = await import("./watch.ts")
    return wr[1].toLowerCase() === "revert" ? w.mergeRevert(db, wr[2]) : w.keepBroken(db, wr[2])
  }
  const cf = text.trim().match(/^confirm\s+([\w.-]+)$/i) // the ✅ Confirm button on a new project's card
  if (cf) return (await runAction(db, "confirm", { project: cf[1] })).text
  const aw = text.trim().match(/^agentwords\s+([0-9a-f]{12})$/i) // the ✅ Add it button on an agent's hint or answer
  if (aw) return applyAgentWords(db, aw[1])
  const ae = text.trim().match(/^agentedit\s+([0-9a-f]{12})$/i) // the ✅ Apply edit button on an agent's edit of a ticket
  if (ae) return applyAgentEdit(db, ae[1])
  const ac = text.trim().match(/^agentcmd\s+([0-9a-f]{12})$/i) // the ✅ Run dobby <command> button on a command an agent asked for over MCP
  if (ac) return applyAgentCmd(db, ac[1])
  const fp = text.trim().match(/^feedbackpost\s+([0-9a-f]{12})$/i) // the 📮 Post button on a feedback draft an agent asked to send over MCP
  if (fp) return (await import("./feedback.ts")).applyFeedbackTap(db, fp[1])
  const uf = text.trim().match(/^usagefix\s+([0-9a-f]{12})$/i) // the ✅ Apply button on a weekly usage review item (src/usage-review.ts)
  if (uf) return (await import("./usage-review.ts")).applyUsageFix(db, uf[1])
  // the buttons on an agent's ask for one more fix round, a finding's fix, the rule a dismissal proposes, and the over-budget card (more budget, split the rest, take over)
  const ar = text.trim().match(/^(allowround|applyfinding|findingrule|budgetmore|splitrest|takeover)\s+(\d+)$/i)
  if (ar)
    return (
      await runAction(
        db,
        { allowround: "allow-round", applyfinding: "apply-finding", findingrule: "rule-from-finding", budgetmore: "budget-more", splitrest: "split-rest", takeover: "take-over" }[ar[1].toLowerCase()]!,
        { id: Number(ar[2]) },
      )
    ).text
  const mc = text.trim().match(/^(misscheck|missdrop)\s+(\d+)$/i) // the buttons on a "missed in review" card
  if (mc) return tapMiss(db, mc[1].toLowerCase() as "misscheck" | "missdrop", Number(mc[2]), (repo) => settingsFor(repo).maxMissChecks)
  const sk = text.trim().match(/^stuck(retry|decline)\s+(\d+)$/i) // the buttons on a "stuck in fixing" card
  if (sk) return stuckTap(db, sk[1].toLowerCase() as "retry" | "decline", Number(sk[2]))
  const ls = text.trim().match(/^lesson\s+(\d+)\s+(\S[\s\S]*)$/i) // the one-reason buttons after a decline or hand fix, or the owner's own words
  if (ls) return setReason(db, Number(ls[1]), ls[2])
  const lk = text.trim().match(/^(lessonok|lessonno)\s+(\d+)$/i) // the buttons on a Coach lesson card
  if (lk) return decideLesson(db, Number(lk[2]), lk[1].toLowerCase() === "lessonok")
  const r = parseReply(text, replyTo)
  if (r) return answerTicket(db, r.id, r.decision) // not answer(): it prints too, and `do` prints what this returns
  const kg = text.trim().match(/^keep ?(?:going|building)(?:\s+(\d{2,3}))?%?$/i)
  if (kg) {
    const cap = Math.min(KEEP_GOING_MAX, Math.max(60, Number(kg[1] ?? KEEP_GOING_MAX))) // never 100: extra usage starts there
    const u = readUsage(db)
    if (u && (u.weekUsed >= 100 || (!u.noFive && u.fiveUsed >= 100))) return "⏸ Your Claude usage is at 100%, so Dobby stays paused until the window resets. Nothing runs on extra usage."
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('budget:override', ?)").run(JSON.stringify({ until: Date.now() + (u?.fiveMsToReset ?? 5 * 3600_000), cap }))
    return `▶️ Builders are back on. They can use up to ${cap}% of this 5-hour window until it resets, and start within a minute.`
  }
  const bi = text.trim().match(/^(buildidea|dropidea|undoidea)\s+(\d+)$/i)
  if (bi) {
    const id = Number(bi[2]),
      verb = bi[1].toLowerCase()
    if (verb === "buildidea") return ideaToTicket(db, id)
    if (verb === "undoidea") return undoIdea(db, id)
    return dropIdea(db, id, ["new", "proposed", "brainstorm"])
  }
  const m = text.trim().match(/^(queue|send|discard)\s+(\w+)$/i)
  if (!m) return null
  const verb = m[1].toLowerCase()
  return verb === "queue" ? queueTicket(db, Number(m[2])) : verb === "send" ? sendProposal(db, m[2]) : discardProposal(db, m[2])
}

// PR reviews without GitHub Actions: every 15 minutes inside the always-on listener, never two scans at once.
let scanning = false

/**
 * Child time limits (audit #15: a hung child held its lane, or the scan flag, forever): `do` by verb (doTimeoutMs: 20 min, 3 h for
 * landing/deploy verbs), review-scan 90 min (DOBBY_TIMEOUT_SCAN_MS), the usage jobs 10 min. Owner-command children: at most
 * DOBBY_BUTTON_CONCURRENCY (3) at once across lanes.
 */
const USAGE_MS = 10 * 60_000
const buttonSlots = semaphore(Number(process.env.DOBBY_BUTTON_CONCURRENCY) > 0 ? Number(process.env.DOBBY_BUTTON_CONCURRENCY) : 3)
/** Run a heavy dobby command in a child process so the listener's event loop never blocks (Discord needs acks within 3 s). Stopped (whole process group) after `ms`. */
async function inChildResult(args: string[], ms = args[0] === "do" ? doTimeoutMs(args.slice(1).join(" ")) : USAGE_MS): Promise<{ text: string; ok: boolean }> {
  const go = async () => {
    const r = await runAsync(`${ROOT}bin/dobby`, args, { all: true, timeoutMs: ms })
    return { ok: r.ok, text: r.out.trim().split("\n").filter(Boolean).slice(-6).join("\n") || `${args[0]}: done` }
  }
  return args[0] === "do" ? buttonSlots(`dobby ${args.slice(0, 2).join(" ")}`, go) : go()
}
const inChild = async (args: string[], ms?: number) => (await inChildResult(args, ms)).text
/** One background job at a time per name; the flag always clears (finally), so a throw cannot stop it for good. */
const busy = new Set<string>()
async function once(name: string, args: string[]) {
  if (busy.has(name)) return
  busy.add(name)
  try {
    return await inChild(args, USAGE_MS)
  } catch (e) {
    return `${name}: ${(e as Error).message}`
  } finally {
    busy.delete(name)
  }
}

async function reviewScan(cmd = "review-scan") {
  if (scanning) return
  scanning = true
  try {
    const text = await inChild([cmd], timeoutMs("scan")) // child process: never blocks button acks
    if (cmd === "review-scan" || text !== "no change") console.log(`${cmd}: ${text}`)
  } catch (e) {
    console.log(`${cmd}: ${(e as Error).message}`)
  } finally {
    scanning = false
  }
}

/** review.instant (top level or any repo's override) on at start: poll every 60 s in a child (list calls only); a change runs the scan. Read at start: restart after changing it. */
function instantPoll() {
  if (settingsFor().instant === "on" || Object.keys(config().review?.repos ?? {}).some((r) => settingsFor(r).instant === "on")) setInterval(() => void reviewScan("review-instant"), 60_000)
}

/** The listener job: Discord plus its background samplers and the telemetry receiver. Shared by `listen` and `start`. */
async function listen(ddb: DB) {
  console.log(`listening on ${CHAT_NAME[config().chat?.platform ?? "discord"]}`)
  setInterval(() => void reviewScan(), 15 * 60_000) // backup only: GitHub Actions on the Mac runner triggers reviews instantly
  instantPoll()
  // usage sampler: limits + new session-file lines every 2 min, in a child so big files never block Discord heartbeats
  setInterval(() => void once("sampling", ["usage-sample"]), 2 * 60_000)
  setInterval(() => void once("logging", ["usage-log"]), 10 * 60_000)
  void startTelemetry(db) // Claude Code OpenTelemetry receiver (127.0.0.1); a busy port is logged, never fatal
  await discordListen(ddb)
}

/** Always-on Discord listener: buttons, #assistant messages, 👍/👎 on #ideas. Only the server owner is obeyed (filtered in ownerEvent). */
async function discordListen(ddb: DB) {
  const { answerTap, post, prefix } = await (await import("./chat/platform.ts")).platform(),
    { kv } = await import("./chat/common.ts")
  await (
    await (await import("./chat/platform.ts")).platform()
  ).listen(ddb, async (o) => {
    if (o.kind === "button") {
      ;(noteUse(ddb, "discord_buttons"), noteEvent(ddb, "tap"))
      // (already acknowledged on arrival in listen(), so a busy queue never makes Discord say "did not respond")
      const { text: out, ok } = await inChildResult(["do", o.data]) // heavy work (merge, fix, review) off the listener's event loop
      // The result goes into the message that was tapped (no echo posts in #needs-you); a new post only if that edit fails. A failed action leaves the card's buttons.
      if (!(await answerTap(o, out, fetch, ok))) await post(ddb, { kind: /^(send|discard)/.test(o.data) ? "proposal" : "approval" }, out)
    } else if (o.kind === "brain") {
      const { brainSay } = await (await import("./chat/platform.ts")).platform()
      const idea = Number(kv(ddb, `${prefix}:brain:${o.thread}`))
      if (/^(go|build( it)?)$/i.test(o.text)) await brainSay(o.thread, ideaToTicket(db, idea))
      else if (/^drop( it)?$/i.test(o.text)) await brainSay(o.thread, (await act(`dropidea ${idea}`)) ?? "dropped", [{ text: "↩️ Undo", data: `undoidea ${idea}` }])
      else await brainSay(o.thread, await brainstorm(idea, o.text))
    } else if (o.kind === "ask") {
      const a = await frontDesk(o.text, "")
      const { dm } = await (await import("./chat/platform.ts")).platform()
      if (o.dm && dm) await dm(o.dm, a)
      else await post(ddb, { kind: "ask" }, a)
    } else {
      const idea = Number(kv(ddb, `${prefix}:idea:${o.messageId}`))
      if (!idea) return
      const project = (db.prepare("SELECT project FROM ideas WHERE id=?").get(idea) as { project: string } | undefined)?.project ?? Object.keys(config().discord.apps)[0]
      const row = db.prepare("SELECT source, lens, evidence FROM ideas WHERE id=?").get(idea) as { source: string; lens: string | null; evidence: string | null } | undefined
      if (o.up && row?.source === "scout" && row.lens === "skill") {
        // a skill card: install it (pinned commit), no ticket needed
        db.prepare("UPDATE ideas SET status='approved' WHERE id=?").run(idea)
        const r = installSkill(db, JSON.parse(row.evidence ?? "{}"))
        if (r.pr) void scoutCard(db, r).catch((e) => console.log(`coach card: ${(e as Error).message}`))
        await post(ddb, { kind: "idea", project }, scoutSays(r), r.sha ? [{ text: "↩️ Undo", data: `undo-scout ${r.sha.slice(0, 12)}` }] : undefined)
      } else if (o.up) {
        // brainstorm first (owner, 18 Oct): a thread on the card, nothing queued until Build it / "go"
        const st = (db.prepare("SELECT status FROM ideas WHERE id=?").get(idea) as { status: string } | undefined)?.status
        if (st && !["new", "proposed"].includes(st)) return
        db.prepare("UPDATE ideas SET status='brainstorm' WHERE id=?").run(idea)
        const title = (db.prepare("SELECT title FROM ideas WHERE id=?").get(idea) as { title: string }).title
        const { openBrainThread, brainSay } = await (await import("./chat/platform.ts")).platform()
        const th = await openBrainThread(ddb, o.channelId, o.messageId, idea, title)
        await brainSay(th, await brainstorm(idea, ""), [
          { text: "Build it", data: `buildidea ${idea}` },
          { text: "Drop it", data: `dropidea ${idea}` },
        ])
      } else {
        await post(ddb, { kind: "idea", project }, dropIdea(db, idea, ["new", "proposed"]), [{ text: "↩️ Undo", data: `undoidea ${idea}` }])
      }
    }
  })
}

/** Onboarder: one read-only pass over every doc and skill; results land in Dobby, nothing in the repo changes. */
/** Same work under different words: Haiku groups them; the first of each group stays, the rest point to it. Running, fixing (bound to a PR branch) and split (already a program) tickets are never merged. */
async function dedupe(project: string) {
  const items = [
    ...(db.prepare("SELECT 't'||id AS id, title, status FROM tickets WHERE project=? AND dup_of IS NULL AND status NOT IN ('declined','shipped','running','fixing','split')").all(project) as {
      id: string
      title: string
      status: string
    }[]),
    ...(db.prepare("SELECT 'i'||id AS id, title, status FROM ideas WHERE project=? AND dup_of IS NULL AND status NOT IN ('rejected')").all(project) as { id: string; title: string; status: string }[]),
  ]
  if (items.length < 2) return
  const r = await claude(db, {
    project,
    kind: "dedupe",
    model: "haiku",
    args: ["--setting-sources", "project", "--tools", ""],
    prompt: `These are work items for one product. t = ticket, i = idea. Find items that describe the SAME piece of work in different words. Similar topic is not enough; it must be the same work.
For each group, put the item to KEEP first: prefer a ticket over an idea, an approved/parked item over a new one, the more specific one otherwise.
Answer with ONLY one JSON line: {"groups": [["t12","i3"], ...]} or {"groups": []}

${items.map((i) => `${i.id} [${i.status}] ${i.title}`).join("\n")}`,
  })
  const ids = new Set(items.map((i) => i.id))
  let n = 0
  for (const g of parseGroups(r.text)) {
    const [keep, ...rest] = g.filter((id) => ids.has(id))
    for (const id of rest) {
      db.prepare(`UPDATE ${id[0] === "t" ? "tickets" : "ideas"} SET dup_of=?${id[0] === "t" ? ", status='declined'" : ", status='rejected'"} WHERE id=?`).run(keep, Number(id.slice(1)))
      n++
    }
  }
  console.log(`dedupe ${project}: ${n} duplicate(s) merged into their original`)
}

/** Join a project: a draft dobby.md (repo path only) if none exists, then onboarding fills in commands and goal. */
/** The folder for a user's project drafts and onboarding notes (made on first use). */
function notesDir(root: string) {
  const d = projectsDir() || `${root}projects`
  mkdirSync(d, { recursive: true })
  return d
}

/** `init <path|name>` target: a path (anywhere in your home folder) or a name (the projects folder first, then the other folders). */
async function initTarget(arg: string) {
  const { existsSync } = await import("node:fs")
  const { home } = await import("./lib.ts")
  const { checkRepoPath, defaultRoots, findRepos, repoName } = await import("./setup-steps.ts")
  if (/^[~.]|\//.test(arg)) {
    const r = checkRepoPath(arg)
    if (!r.ok) throw new Error(r.reason)
    return { dir: r.d.dir, field: r.d.dir }
  }
  if (existsSync(home(`${config().paths.projects}/${arg}`))) return { dir: home(`${config().paths.projects}/${arg}`), field: `${config().paths.projects}/${arg}` }
  const hit = findRepos(defaultRoots()).find((d) => repoName(d) === arg)
  if (!hit) throw new Error(`no repo at ${home(`${config().paths.projects}/${arg}`)}`)
  return { dir: hit.dir, field: hit.dir }
}

/** `dobby init <project> --dry-run`: only prints what would happen. Writes nothing and never opens the database, so no project file, tickets, ideas, notes or channels. */
async function initDry(arg: string) {
  const { slugName } = await import("./setup-steps.ts"),
    { baseBranch } = await import("./detect.ts")
  const { dir } = await initTarget(arg)
  const project = slugName(dir.split("/").pop()!)
  const fresh = !loadProjects()[project]
  const chat = config().chat?.platform !== "slack" && config().chat?.platform !== "telegram" && !!discordOn()
  return [
    `Dobby init ${arg} (dry run: nothing is written, filed or sent)`,
    `Repo: ${dir} (base branch ${baseBranch(dir)})`,
    fresh
      ? `Would draft the project file projects/${project}.md, read the repo's docs with the Onboarder, and file backlog tickets and ideas from them.`
      : `${project} is already a Dobby project: would re-read its docs and file any new backlog tickets and ideas.`,
    `Would write notes ${project}.knowledge.md and ${project}.onboard.md next to the project file.`,
    chat ? `Would make Discord channels for ${project} (asks first without --yes).` : "No Discord channels would be made.",
    "Run again without --dry-run to do it.",
  ].join("\n")
}

async function init(arg: string) {
  const { existsSync, rmSync, writeFileSync } = await import("node:fs")
  const { dir, field } = await initTarget(arg)
  const { slugName } = await import("./setup-steps.ts"),
    { baseBranch, joinDraft } = await import("./detect.ts")
  const project = slugName(dir.split("/").pop()!),
    base = baseBranch(dir)
  const { ROOT } = await import("./lib.ts")
  const repo = dir
  const dirN = notesDir(ROOT)
  const draft = `${dirN}/${project}.md`
  const fresh = !loadProjects()[project]
  const yes = process.argv.includes("--yes") || process.argv.includes("-y") // a scripted setup confirms at once; otherwise the owner confirms the goal and rules (dobby confirm <project>)
  if (fresh) {
    console.log(`${project} is not a Dobby project yet, so this adds it: drafting projects/${project}.md, then onboarding. For the machine setup, run \`dobby init\` with no name.`)
    writeFileSync(draft, joinDraft(field, { base, confirmed: yes }))
  }
  // code map first (AST only, free): the Onboarder and later Builders query it instead of crawling
  const { sh } = await import("./lib.ts")
  console.log(sh("[ -d graphify-out ] && graphify update . >/dev/null && echo 'graphify: graph refreshed' || echo 'graphify: no graph yet, run /graphify in this repo once'", repo).out.trim())
  const rules = await onboard(project, !!process.stdin.isTTY && !process.argv.includes("--yes")).catch((e) => {
    if (fresh) rmSync(draft, { force: true })
    throw e
  }) // no placeholder project (verify: true) is left behind
  if (rules === undefined && fresh) {
    rmSync(draft, { force: true })
    throw new UserError("onboarding_failed", `onboarding ${project} did not finish, so no project file was written. Fix the error above, then run: dobby init ${arg}`)
  }
  if (fresh && rules) {
    const q = (v?: string) => (v ?? "").replace(/\n/g, " ") // a missing verify stays empty: it must never become "true"
    const { verifyField, missingWord, warmTools } = await import("./detect.ts"),
      { areaLines, detectWorkspaces } = await import("./workspaces.ts")
    const { verify, prose, cheap } = verifyField(q(rules.verify), dir),
      install = installCmd(q(rules.install))
    const gone = missingWord({ verify, install }, `dobby init ${arg}`)
    if (gone) {
      rmSync(draft, { force: true })
      throw new UserError("missing_tool", gone)
    } // before any build is spent
    writeFileSync(
      draft,
      `---\nrepo: ${field}\npriority: 5\nbase: ${base}\n${yes ? "" : "confirmed: false\n"}install: ${install}\n${verify ? `verify: ${verify}\n` : ""}${areaLines(detectWorkspaces(dir))}---\n## Goal (from the docs, you confirm)\n${rules.goal}\nDeadline: ${rules.deadline}\n\n## Scope now\n${rules.scope}${prose ? `\nVerify note from onboarding: ${q(prose)}` : ""}\n\n## Agents may do on their own\n${rules.may_do}\n\n## Always ask me\n${rules.always_ask}\n\n## Specialists\n${rules.specialists}\n`,
    )
    if (!yes) {
      // tickets of this project stay queued until the owner confirms (waitsOn): a one-tap card, or `dobby confirm`
      console.log(`${project} is unconfirmed: its tickets stay queued until you run: dobby confirm ${project}`)
      await notify(
        `🟡 Needs you · confirm ${project}: its goal and rules were drafted from its docs (projects/${project}.md). Its tickets stay queued until you confirm.`,
        fetch,
        [{ text: "✅ Confirm", data: `confirm ${project}` }],
        { kind: "approval" },
        asIs,
      ).catch(() => {})
    }
    console.log(
      `drafted projects/${project}.md from its docs; confirm the goal and rules before tickets run${prose ? "\nverify was a description, not a command, so it moved to the rules text." : ""}${cheap ? `\nverify set to a syntax check: ${cheap}. Replace it with real tests when you have them.` : ""}${verify ? "" : `\nno test command for ${project}: set verify in projects/${project}.md (builds stay stopped until you do)`}`,
    )
    for (const l of warmTools([verify, install], dir, `dobby init ${arg}`)) console.log(l)
  }
  // its own Discord channels now, not at the next tick's self-heal (a new project's posts used to land in #system-status for good)
  // asked first (--yes accepts); no terminal and no --yes = not made now, and an unconfirmed project's channels wait for `dobby confirm` (the tick skips it)
  const chat = !!rules && config().chat?.platform !== "slack" && config().chat?.platform !== "telegram" && !!discordOn()
  const makeChannels = chat && (yes || (!!process.stdin.isTTY && (await (await import("@clack/prompts")).confirm({ message: `Make Discord channels for ${project}?`, initialValue: false })) === true))
  if (chat && !makeChannels) console.log(`no Discord channels made for ${project}; they are made after you run: dobby confirm ${project}`)
  if (makeChannels) {
    for (const p of (await (await import("./chat/platform.ts")).chatHousekeep([project])).added) console.log(`✓ Discord: channels made for ${p}`)
  }
  // verifySkillBootstrap: verification is on (config or the project's dobby.md) and the repo has no verify skill: offer the ticket that writes it
  const proj = loadProjects()[project]
  if (proj) {
    const { appCfgFor, VERIFY_SKILL } = await import("./appcheck.ts"),
      { fileBootstrap, initOffer } = await import("./verifyrun.ts")
    const ac = appCfgFor(proj.app),
      offer = initOffer(project, ac, existsSync(`${dir}/${VERIFY_SKILL}`))
    if (offer) {
      console.log(offer)
      const now =
        ac.skillBootstrap === "auto" &&
        (yes || (!!process.stdin.isTTY && (await (await import("@clack/prompts")).confirm({ message: `File the "Write the verify skill" ticket for ${project} now?`, initialValue: true })) === true))
      if (now) console.log(`filed #${fileBootstrap(db, project, base, ac.url) ?? "(already open)"}: write the verify skill for ${project}`)
    }
  }
}

/** `interactive`: a person is at the terminal (init <project> or onboard without --yes), so the first backlog can be offered for queueing. */
async function onboard(project: string, interactive = false): Promise<Record<string, string> | null | undefined> {
  const p = loadProjects()[project]
  if (!p) throw new Error(`no dobby.md for ${project}`)
  const first = !db.prepare("SELECT 1 FROM kv WHERE k=?").get(`onboarded:${project}`) // a project the owner already runs keeps its Lead as it is
  const role = loadRole("onboarder")
  const { turns, reading } = onboardRead(config().onboard)
  const once = (cap: number) =>
    claude(db, {
      project,
      kind: "onboard",
      model: role.meta.model ?? "sonnet",
      effort: role.meta.effort,
      cwd: p.repo,
      args: [
        ...(cap > 0 ? ["--max-turns", String(cap)] : []),
        "--setting-sources",
        "project",
        ...(existsSync(memoryDir(p.repo)) ? ["--add-dir", memoryDir(p.repo)] : []),
        "--allowedTools",
        "Read,Glob,Grep,Bash(ls:*),Bash(graphify:*)",
        "--disallowedTools",
        "Edit,Write,NotebookEdit,WebFetch,WebSearch",
      ],
      prompt:
        role.body.replace("{reading}", () => reading(cap)).replaceAll("{project}", project) +
        (existsSync(memoryDir(p.repo))
          ? `\n\nALSO READ the founder's Claude memory notes for this project, every file in ${memoryDir(p.repo)}. "feedback" notes are how they want work done: fold them into the rules line (may_do, always_ask, specialists). "project" notes are decisions and status: use them for tickets, ideas and conflicts (a note that contradicts a doc is a conflict). Never copy secrets, tokens or personal data.`
          : "") +
        company(),
    })
  let r = await once(turns)
  if (!r.ok && turns > 0 && r.reason === "error_max_turns") r = await once(0) // the cap stopped it before the answer: one more run without it
  if (!r.ok) {
    console.log(`onboarder failed: ${r.reason}`)
    return undefined // failed, as opposed to null: finished with no rules block
  }
  const now = new Date().toISOString()
  const docs: string[] = [],
    conflicts: string[] = []
  const filed: number[] = [],
    saved: number[] = [],
    skipped = { ticket: 0 } // ids this pass wrote, for the summary
  let rules: Record<string, string> | null = null
  for (const line of r.text.split("\n")) {
    let j: Record<string, string>
    try {
      j = JSON.parse(line.trim())
    } catch {
      continue
    }
    if ((j.type === "ticket" || j.type === "idea") && isDuplicate(db, project, j.title ?? "")) {
      if (j.type === "ticket") skipped.ticket++
      continue
    }
    if (j.type === "ticket")
      filed.push(
        Number(
          db
            .prepare("INSERT INTO tickets (project,title,done_when,size,priority,status,note,created_at,updated_at) VALUES (?,?,?,?,?,'backlog',?,?,?)")
            .run(project, j.title, j.done_when ?? "", j.size ?? "M", Number(j.priority) || 50, `from ${j.source ?? "docs"}`, now, now).lastInsertRowid,
        ),
      )
    else if (j.type === "idea")
      saved.push(
        Number(
          db
            .prepare("INSERT INTO ideas (project,title,source,lens,why,evidence,status,created_at) VALUES (?,?,'docs',?,?,?,'proposed',?)")
            .run(project, j.title, j.lens ?? null, j.why ?? null, j.source ?? null, now).lastInsertRowid,
        ),
      )
    else if (j.type === "doc") docs.push(`- \`${j.path}\`: ${j.covers}`)
    else if (j.type === "conflict") conflicts.push(`- ${j.detail}`)
    else if (j.type === "rules") rules = j
  }
  const { writeFileSync } = await import("node:fs")
  const { ROOT } = await import("./lib.ts")
  const dir = notesDir(ROOT)
  writeFileSync(
    `${dir}/${project}.knowledge.md`,
    `# ${project}: knowledge map (from onboarding ${now.slice(0, 10)})\n\n## Documents\n${docs.join("\n")}\n\n## Conflicts or stale docs\n${conflicts.join("\n") || "none found"}\n`,
  )
  if (rules)
    writeFileSync(
      `${dir}/${project}.onboard.md`,
      `Suggested dobby.md content from the docs. Review, then copy what you agree with into ${dir}/${project}.md.\n\n${Object.entries(rules)
        .filter(([k]) => k !== "type")
        .map(([k, v]) => `## ${k}\n${v}`)
        .join("\n\n")}\n`,
    )
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`onboarded:${project}`, now)
  await dedupe(project)
  if (first) {
    const { onboardPromote } = await import("./graphs/lead.ts")
    const choose = interactive
      ? async (titles: string[]) => {
          const c = await import("@clack/prompts")
          const a = await c.select({
            message: `Proposed from the docs (more are in the backlog). Queue any now?\n${titles.map((t) => `  ${t}`).join("\n")}`,
            initialValue: "no",
            options: [
              { value: "no", label: "No, leave them in backlog" },
              { value: "pick", label: "Let me pick" },
              { value: "yes", label: "Yes, queue all" },
            ],
          })
          if (a === "yes") return titles.map((_, i) => i)
          if (a !== "pick") return []
          const m = await c.multiselect({ message: "Which ones?", options: titles.map((t, i) => ({ value: i, label: t })), required: false })
          return c.isCancel(m) ? [] : m
        }
      : undefined
    const line = await onboardPromote(db, project, config().lead?.onboardPromote ?? "ask", choose)
    if (line && line.startsWith("queued ")) console.log(line) // the other lines (held, nothing queued) are replaced by the summary below
  }
  // what onboarding left behind, by id, so the owner's first `dobby add` is no surprise; dedupe may have merged some since they were filed
  const kept = (t: "tickets" | "ideas", ids: number[]) =>
    ids.length ? (db.prepare(`SELECT id, status FROM ${t} WHERE dup_of IS NULL AND id IN (${ids.join(",")}) ORDER BY id`).all() as { id: number; status: string }[]) : []
  const tk = kept("tickets", filed),
    idn = kept("ideas", saved).length,
    queued = tk.filter((t) => t.status !== "backlog").length
  const merged = skipped.ticket + filed.length - tk.length
  const a = tk[0]?.id,
    b = tk[tk.length - 1]?.id
  const tail = merged ? ` (${merged} already existed, skipped)` : ""
  // only the hold (promote-hold kv) keeps the scheduled Lead from queueing these; with lead.onboardPromote: auto there is none
  const held = (await import("./graphs/lead.ts")).promoteHeld(db, project)
  const after = queued
    ? `${tk.length} filed, ${queued} queued.`
    : held
      ? `Nothing runs until you queue ${tk.length === 1 ? "it" : "one"}.`
      : `The Lead may queue some (lead.onboardPromote: ${config().lead?.onboardPromote ?? "ask"}).`
  console.log(
    !tk.length
      ? `No backlog tickets filed from the docs.${tail}`
      : `Filed ${tk.length} backlog ticket${tk.length === 1 ? "" : "s"} from the docs (#${a}${tk.length === 1 ? "" : ` to #${b}`}). ${after}${tail}\nSee them: dobby list --all · queue one: dobby queue ${a}`,
  )
  if (idn) console.log(`Saved ${idn} idea${idn === 1 ? "" : "s"}: dobby ideas ${project}`)
  console.log(`Notes: ${dir}/${project}.onboard.md, ${dir}/${project}.knowledge.md`)
  return rules as Record<string, string> | null
}

/** `dobby add discord|dashboard|jobs`: one add-on over a terminal-only start; tickets run without any of them. */
async function addOn(what: string, yes = false) {
  const { installJobs } = await import("./jobs.ts")
  const { startPid, jobsGate } = await import("./install.ts")
  const o = { bin: `${ROOT}bin/dobby`, home: homedir(), uid: process.getuid?.() ?? 0 }
  if (what === "discord") {
    const { readSecrets } = await import("./notify.ts")
    if (!readSecrets().DISCORD_BOT_TOKEN && process.stdin.isTTY) await (await import("./setup.ts")).askDiscordToken()
    if (!readSecrets().DISCORD_BOT_TOKEN)
      return console.log(
        `Discord in three steps:\n1. Create a bot at discord.com/developers and copy its token\n2. Add DISCORD_BOT_TOKEN=<token> to ${configDir()}/secrets.env\n3. Run: dobby discord invite, then dobby add discord again`,
      )
    console.log(
      `✓ Discord: channels ready in "${await (await (await import("./chat/platform.ts")).platform(undefined, undefined, "discord")).setup(db)}". Restart dobby start (or the listener job) to get the buttons; dobby discord test sends a hello to each.`,
    )
    const hint = await (await (await import("./chat/platform.ts")).platform(undefined, undefined, "discord")).intentHint().catch(() => null)
    if (hint) console.log(hint)
    if (config().chat?.platform && config().chat?.platform !== "discord")
      console.log(`chat.platform is ${config().chat?.platform}, so Dobby still talks on ${CHAT_NAME[config().chat!.platform!]}. To switch: dobby config set chat.platform discord`)
    return
  }
  if (what === "slack") {
    const p = await import("@clack/prompts")
    if (!process.stdin.isTTY) return console.log("dobby add slack asks for your tokens and hides them as you type, so run it in a terminal.")
    return (await import("./setup.ts")).setupSlack(db, p.spinner())
  }
  if (what === "telegram") {
    const p = await import("@clack/prompts")
    if (!process.stdin.isTTY) return console.log("dobby add telegram asks for your bot token and hides it as you type, so run it in a terminal.")
    return (await import("./setup.ts")).setupTelegram(db, p.spinner())
  }
  if (what === "jobs") {
    const pid = startPid(db)
    if (pid) throw new Error(`dobby start is running (pid ${pid}): stop it with Ctrl-C first; the jobs replace it, and both would build every ticket twice`)
    const no = await jobsGate({
      config: existsSync(privatePath()),
      signedIn: spawnSync("gh", ["auth", "token"], { stdio: "ignore" }).status === 0,
      tty: !!process.stdin.isTTY,
      yes,
      ask: async () => {
        const p = await import("@clack/prompts")
        return (await p.confirm({ message: "Install the six background jobs?", initialValue: true })) === true
      },
    })
    if (no) {
      console.log(no)
      process.exitCode = 1
      return
    }
    configSetText({ key: "backgroundJobs", unset: true }) // jobs wanted again: drop an earlier init --no-jobs choice
  }
  // dashboard alone runs beside dobby start: it only reads the database and runs owner taps
  for (const r of installJobs({ ...o, discord: !!discordOn(), only: what === "dashboard" ? ["dashboard"] : undefined })) {
    console.log(`${r.ok ? "✓" : "✗"} ${r.name}: ${r.detail}`)
    if (!r.ok) process.exitCode = 1
  }
}

/** `dobby add mcp`: connect the MCP server to Claude Code (asks first; --yes runs it) and print the block for Claude Desktop's config. */
async function addMcpHttp(yes: boolean, base: string) {
  const { claudeAddHttpCommand } = await import("./mcp.ts")
  const show = (a: string[]) => a.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ")
  console.log(
    `Claude Code over HTTP (the dashboard serves /mcp; use its https tunnel address for a phone or remote client):\n  ${show(claudeAddHttpCommand(base))}\n\nDASHBOARD_TOKEN is the token in ~/.config/dobby/secrets.env. Export it yourself; Dobby does not print it.`,
  )
  if (!yes) return console.log("\nRun it yourself, or: dobby add mcp --http --yes (needs DASHBOARD_TOKEN exported)")
  const token = process.env.DASHBOARD_TOKEN
  if (!token) {
    console.log("DASHBOARD_TOKEN is not set in this shell; export it, then run this again.")
    process.exitCode = 1
    return
  }
  const [bin, ...args] = claudeAddHttpCommand(base, `Authorization: Bearer ${token}`)
  const r = spawnSync(bin, args, { encoding: "utf8" })
  if (r.stdout || r.stderr) console.log(`${r.stdout}${r.stderr}`.split(token).join("$DASHBOARD_TOKEN").trim())
  if (r.status !== 0) {
    console.log("Dobby could not connect Claude Code for you. Run the command above yourself, then restart Claude Code.")
    process.exitCode = 1
  } else console.log("✓ Connected. Restart Claude Code, then ask it for your Dobby status.")
}

async function addMcp(yes: boolean) {
  const { claudeAddCommand, desktopConfig } = await import("./mcp.ts")
  const [bin, ...args] = claudeAddCommand(`${ROOT}bin/dobby`)
  console.log(
    `Claude Code:\n  ${[bin, ...args].map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ")}\n\nClaude Desktop: add this to claude_desktop_config.json:\n${desktopConfig(`${ROOT}bin/dobby`)}`,
  )
  if (!yes) {
    if (!process.stdin.isTTY) return console.log("\nRun it yourself, or: dobby add mcp --yes")
    const { confirm, isCancel } = await import("@clack/prompts")
    const ok = await confirm({ message: "Run the Claude Code command now?" })
    if (isCancel(ok) || !ok) return
  }
  const r = spawnSync(bin, args, { stdio: "inherit" })
  if (r.status !== 0) {
    console.log("Dobby could not connect Claude Code for you. Run the command above yourself, then restart Claude Code.")
    process.exitCode = 1
  } else console.log("✓ Connected. Restart Claude Code, then ask it for your Dobby status.")
}

// A refused command (wrong ticket state, bad id) is a UserError: one plain line and exit 1, never a stack trace. Anything else is a real bug and still throws.
try {
  switch (cmd) {
    case "dashboard":
      await (await import("./dashboard-server.ts")).run(a)
      break
    case "policy": {
      if (a[0] !== "explain" || !a[1]) {
        console.log('usage: dobby policy explain "<text or path>"')
        break
      }
      console.log(explainPolicy(a.slice(1).join(" ")))
      break
    }
    case "safety": {
      if (a[0] !== "explain" || !a[1]) {
        console.log('usage: dobby safety explain "<ticket text>" | <pr number> | <owner/repo#pr>')
        break
      }
      const { check, explainOutcome, isMigrationFile, sqlFromDiff } = await import("./safety.ts")
      const arg = a.slice(1).join(" ").trim()
      const m = arg.match(/^(?:([\w.-]+\/[\w.-]+)#|#)?(\d+)$/)
      let input: Parameters<typeof check>[0] = { text: arg }
      if (m) {
        // a PR: title, branch, files and the migration SQL, read with gh
        const R = m[1] ? ["-R", m[1]] : []
        const v = spawnSync("gh", ["pr", "view", m[2], ...R, "--json", "title,headRefName,files"], { encoding: "utf8" })
        if (v.status !== 0) {
          console.log(`gh could not read PR ${m[2]}: ${(v.stderr || v.stdout).slice(0, 200)}`)
          break
        }
        const j = JSON.parse(v.stdout) as { title: string; headRefName: string; files: { path: string }[] }
        const files = j.files.map((f) => f.path)
        const diff = files.some(isMigrationFile) ? spawnSync("gh", ["pr", "diff", m[2], ...R], { encoding: "utf8", maxBuffer: 50_000_000 }).stdout : ""
        const repo = m[1]?.split("/")[1]
        input = { text: `${j.title} ${j.headRefName}`, title: j.title, files, sql: sqlFromDiff(diff), project: repo && loadProjects()[repo] ? repo : undefined }
      } else {
        const proj = Object.keys(loadProjects()).find((n) => new RegExp(`\\b${n}\\b`, "i").test(arg))
        input = { text: arg, project: proj }
      }
      console.log(explainOutcome(await check(input, { db })))
      if (!m) console.log("note: migrations are checked from the PR's files, not the ticket text")
      break
    }
    case "add": {
      // flags may come before the project word: dobby add mcp --yes, dobby add --yes mcp
      const yes = a.includes("--yes") || a.includes("-y"),
        u = a.indexOf("--url"),
        af = a.indexOf("--after")
      const w = a.filter((x, i) => !["--yes", "-y", "--no-issue", "--http", "--url", "--after"].includes(x) && !(u >= 0 && i === u + 1) && !(af >= 0 && i === af + 1))
      if (["discord", "slack", "telegram", "dashboard", "jobs"].includes(w[0]) && !w[1]) {
        await addOn(w[0], yes)
        break
      }
      if (w[0] === "skill" && !w[1]) {
        // dobby add skill: the setup-help skill, for your own Claude Code
        const { addSkill } = await import("./setup-help.ts")
        console.log(
          await addSkill({
            yes,
            confirm: process.stdin.isTTY
              ? async (m) => {
                  const p = await import("@clack/prompts")
                  const v = await p.confirm({ message: m, initialValue: true })
                  return v === true
                }
              : undefined,
          }),
        )
        break
      }
      if (w[0] === "mcp" && !w[1]) {
        if (a.includes("--http")) await addMcpHttp(yes, (u >= 0 && a[u + 1]) || "http://127.0.0.1:4710")
        else await addMcp(yes)
        break
      }
      const noIssue = a.includes("--no-issue")
      const [project, title, done_when, size, priority] = w
      if (!project || !title) throw new Error(addUsage())
      const after = af >= 0 ? afterIds(a[af + 1]) : undefined // --after 12,15,20: built only once all of those tickets ship
      console.log(await addTicketText(db, { project, title, done_when, size, priority: priority ? Number(priority) : undefined, noIssue, depends_on: after }, process.env.DOBBY_ROLE))
      break
    }
    case "list":
      console.log(listText(db, a[0] === "--all"))
      break
    case "status":
      {
        const i = a.indexOf("--since"),
          since = i < 0 ? undefined : a[i + 1],
          rest = a.filter((x, j) => (j !== i && j !== i + 1) || i < 0)
        const full = rest.includes("--full"),
          words = rest.filter((x) => x !== "--full")
        console.log((await runAction(db, "status", { project: words[0], since, ...(full ? { detail: "full" } : {}) })).text)
      }
      break
    case "inbox":
      console.log((await runAction(db, "inbox")).text)
      break
    case "parked": // dobby parked: what waited over inbox.staleDays and left the inbox
      console.log((await runAction(db, "parked")).text)
      break
    case "unpark": // dobby unpark <id>: bring a parked item back to the inbox
      log((await runAction(db, "unpark", { id: Number(a[0]) })).text)
      break
    case "limits":
      console.log((await runAction(db, "limits")).text)
      break
    case "scoreboard":
      console.log((await runAction(db, "scoreboard", { days: Number(a[0]) || 7 })).text)
      break
    case "reviewers": // dobby reviewers [days] [--full]: each review model's accuracy per project
      console.log((await runAction(db, "reviewers", { days: Number(a.find((x) => /^\d+$/.test(x))) || 30, detail: a.includes("--full") ? "full" : "short" })).text)
      break
    case "tick":
      stampLogs() // tick.log: ISO time on every line
      await tick(db, tickDeps)
      scanIfDue(db, {
        discord: !!discordOn() || process.env.DOBBY_TICK_SCAN === "off",
        staleMs: timeoutMs("scan"),
        start: () => spawn(`${ROOT}bin/dobby`, ["review-scan"], { stdio: "inherit", detached: true, env: process.env }).unref(),
      }) // no Discord = no listener = nothing else runs the PR review scan
      {
        const l = await flushUsage(db)
        if (l) console.log(l)
      } // opt-in usage stats: at most one batch a day
      await updateBoard(db, !!discordOn()).catch((e) => console.log(`status board: ${(e as Error).message}`)) // no AI; after every run, early returns included
      break
    case "show":
      log(await showText(db, Number(a[0]), "full"))
      break
    case "cost": // dobby cost <id>: what the ticket's PR cost, by stage
      log((await runAction(db, "cost", { id: Number(a[0]) })).text)
      break
    case "trace": // dobby trace <id | owner/repo#n> [--follow]: the run trace tree (a PR: its review trace)
      process.exitCode = await traceCommand(db, a.find((x) => !x.startsWith("-")) ?? "", {
        write: (s) => console.log(s),
        follow: a.includes("--follow"),
        tz: config().timezone,
        content: traceContent(),
      })
      break
    case "guard-report": // dobby guard-report [days]: the most frequent guard refusals per role and project (default 7 days), and refusals per ticket
      console.log(guardReportText(db, Number(a[0]) || 7))
      break
    case "gates": // dobby gates [days] [project] | experiment <project>: each gate's mode, would-block count and false rate per project
      if (a[0] === "experiment") {
        if (!a[1] || !loadProjects()[a[1]]) throw new UserError("usage", "usage: dobby gates experiment <project> (a project Dobby knows)")
        console.log((await import("./experiments.ts")).addFlowsEnforce(a[1]))
      } else console.log((await runAction(db, "gates", { days: Number(a.find((x) => /^\d+$/.test(x))) || 14, project: a.find((x) => !/^\d+$/.test(x)) })).text)
      break
    case "receipt": // dobby receipt [days]: the shipped-vs-spent line, and a 1200x630 card at <data>/receipt.svg
      noteUse(db, "week_report")
      console.log(receiptText(db, Number(a[0]) || 7, true))
      break
    case "approve":
    case "decline":
      await answer(Number(a[0]), cmd)
      break
    case "cancel":
      log(cancelTicket(db, Number(a[0])))
      break
    case "merge": // dobby merge <id>: the owner's merge of a waiting ticket's PR (a ticket at its gate is approved)
      log(refuse((await runAction(db, "merge", { id: Number(a[0]) })).text))
      break
    case "answer":
    case "hint": // dobby answer|hint <id> <words>: your words go into the ticket's done rule; an answer also queues it again
      log((await runAction(db, cmd, { id: Number(a[0]), text: a.slice(1).join(" ") })).text)
      break
    case "edit": {
      // dobby edit <id> [--title <text>] [--done-when <text>] [--after <ids|none>]: new words for a ticket that is not shipped; a running ticket's Tester reads them at its next check
      const flag = (n: string) => {
        const i = a.indexOf(n)
        return i >= 0 ? (a[i + 1] ?? "") : undefined
      }
      const after = flag("--after") // --after 12,15,20 | none: what it waits on (replaces the list)
      log((await runAction(db, "edit", { id: Number(a[0]), title: flag("--title"), done_when: flag("--done-when"), depends_on: after === undefined ? undefined : afterIds(after) })).text)
      break
    }
    case "retry": // dobby retry <id>: a ticket stuck in fixing starts over, a failed one is queued again
      log(refuse((await runAction(db, "retry", { id: Number(a[0]) })).text))
      break
    case "done": {
      // dobby done <id> [--pr <url|owner/repo#n|n>]: the work landed elsewhere (a merged PR is checked); it ships and its dependants start
      const p = a.indexOf("--pr")
      log((await runAction(db, "done", { id: Number(a[0]), text: p >= 0 ? a[p + 1] : undefined })).text)
      break
    }
    case "takeover": // dobby takeover <id>: pause the ticket and leave its branch to you
      log((await runAction(db, "take-over", { id: Number(a[0]) })).text)
      break
    case "allowround": // dobby allowround <id>: one more automatic fix round on its PR
      log(refuse((await runAction(db, "allow-round", { id: Number(a[0]) })).text))
      break
    case "budgetmore": // dobby budgetmore <id>: an over-budget ticket gets 50% more budget, once, and resumes from its saved branch
      log(refuse((await runAction(db, "budget-more", { id: Number(a[0]) })).text))
      break
    case "splitrest": // dobby splitrest <id>: an over-budget ticket's remaining work goes to the Engineering Manager to split
      log(refuse((await runAction(db, "split-rest", { id: Number(a[0]) })).text))
      break
    case "applyfinding": // dobby applyfinding <finding id>: a fix ticket on the PR's branch for that one finding
      log(refuse((await runAction(db, "apply-finding", { id: Number(a[0]) })).text))
      break
    case "dismissfinding": // dobby dismissfinding <finding id>: the finding is intentional (like `@dobby learn`)
      log((await runAction(db, "dismiss-finding", { id: Number(a[0]) })).text)
      break
    case "findingrule": // dobby findingrule <finding id> [rule words]: a learning for the whole repo
      log((await runAction(db, "rule-from-finding", { id: Number(a[0]), text: a.slice(1).join(" ") || undefined })).text)
      break
    case "rules": {
      // dobby rules <owner/repo> [rm <n>]
      if (!/^[\w.-]+\/[\w.-]+$/.test(a[0] ?? "")) throw new Error("usage: rules <owner/repo> [rm <n>]")
      if (a[1] === "rm") {
        const g = deleteRule(db, a[0], Number(a[2]))
        log(g ? `Deleted rule ${a[2]}: ${g.problem}` : `no rule ${a[2]} for ${a[0]}`)
        break
      }
      const rs = rulesOf(db, a[0])
      log(rs.length ? rs.map((r, i) => `${i + 1}. ${r.path === "any file" ? "" : `${r.path}: `}${r.problem}`).join("\n") : `no rules for ${a[0]}`)
      break
    }
    case "depend": {
      // dobby depend <id> <parent|none>: the ticket is built only after the parent ships (none drops it)
      if (!Number(a[0]) || !a[1] || (a[1] !== "none" && !Number(a[1]))) throw new Error("usage: depend <id> <parent id|none>")
      log(dependText(db, Number(a[0]), a[1] === "none" ? null : Number(a[1])))
      break
    }
    case "unqueue": // dobby unqueue <id>: a queued ticket goes back to the backlog
      log((await runAction(db, "unqueue", { id: Number(a[0]) })).text)
      break
    case "goal": // dobby goal <goal id> <id>...: move tickets to another goal of their app
      for (const id of a
        .slice(1)
        .map(Number)
        .filter((n) => n > 0))
        log((await runAction(db, "goal", { id, goal: Number(a[0]) })).text)
      break
    case "reorder": // dobby reorder <id> [before]: move a queued ticket above another (or last)
      log((await runAction(db, "reorder", { id: Number(a[0]), before: Number(a[1]) || undefined })).text)
      break
    case "ideaticket": // dobby ideaticket <id>: an idea becomes a backlog ticket and is queued
      log((await runAction(db, "idea-ticket", { id: Number(a[0]) })).text)
      break
    case "ideadrop": // dobby ideadrop <id>: drop an idea
      log((await runAction(db, "idea-drop", { id: Number(a[0]) })).text)
      break
    case "confirm": // dobby confirm <project>: shows its goal, verify, install and may-do/always-ask, and releases its tickets (a project joined with dobby init <project>)
      log(refuse((await runAction(db, "confirm", { project: a[0] })).text))
      break
    case "deploy": // dobby deploy <project>: the Deploy tap, from the terminal (a migration that changes data still waits for its own tap)
      log(refuse((await runAction(db, "deploy", { project: a[0] })).text))
      break
    case "graph":
      console.log((await compileTicketGraph(db).getGraphAsync()).drawMermaid())
      break
    case "idea": {
      const [project, ...words] = a
      if (!loadProjects()[project] || !words.length) throw new Error('usage: idea <project> "<idea>"')
      if (isDuplicate(db, project, words.join(" "), true)) {
        console.log("That idea is already on the list.")
        break
      }
      db.prepare("INSERT INTO ideas (project,title,source,created_at) VALUES (?,?,'you',?)").run(project, words.join(" "), new Date().toISOString())
      console.log("Saved. The Product Manager turns it into a ticket on its next run.")
      break
    }
    case "usage-sample": {
      // the listener's 2-minute sampler (quiet)
      const u = await import("./usage.ts")
      u.ingest(db)
      await u.pollLive(db)
      // the evening usage post, once a day after 21:00 IST (config eveningPostHour, timezone), in #system-status (no command needed)
      const ist = zoned(),
        day = ist.toISOString().slice(0, 10)
      if (ist.getUTCHours() >= config().eveningPostHour && (db.prepare("SELECT v FROM kv WHERE k='usage:posted'").get() as { v: string } | undefined)?.v !== day) {
        await notify(`${u.report(db, 1)}\n\nWeek so far:\n${u.report(db, 7).split("\n").slice(1).join("\n")}`, fetch, undefined, { kind: usageKind() })
        db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:posted', ?)").run(day)
      }
      break
    }
    case "usage-log": {
      // the listener's 10-minute logger: 5h %, weekly %, API-$ and tokens since the last reading
      const u = await import("./usage.ts")
      u.ingest(db)
      u.logReading(db, await u.pollLive(db))
      break
    }
    case "usage": {
      // usage report: dobby usage [days] [--drain | --overspend]
      const u = await import("./usage.ts")
      const n = u.ingest(db)
      await u.pollLive(db)
      const view = a.includes("--drain") ? "drain" : a.includes("--overspend") ? "overspend" : ""
      if (view) {
        console.log((await runAction(db, view, { days: Number(a.find((x) => /^\d+$/.test(x))) || undefined })).text)
        break
      }
      console.log(`${n ? `(read ${n} new calls)\n` : ""}${u.report(db, Number(a[0] ?? 1))}`)
      break
    }
    case "coach": // Coach now (normally once a night from tick); scout is its old name, still accepted
    case "scout":
      console.log(await scout(db, trainer))
      break
    case "strategize": // old name
    case "pm":
      console.log(await runProduct(db, a[0], a.includes("--area") ? "area" : "pm"))
      break
    case "ideas":
      for (const i of db
        .prepare("SELECT * FROM ideas WHERE status IN ('new','proposed') AND dup_of IS NULL AND (? IS NULL OR project=?) ORDER BY score DESC NULLS LAST, id")
        .all(a[0] ?? null, a[0] ?? null) as Record<string, string>[])
        console.log(
          `#${i.id} [${i.project} ${i.lens ?? "seed"} ${i.size ?? "?"} ${i.score ?? "-"}] ${i.title}${i.why ? `\n    why: ${i.why}\n    risks: ${i.risks}\n    test first: ${i.experiment}` : ""}`,
        )
      break
    case "dedupe":
      await dedupe(a[0])
      break
    case "company": {
      const dir = home(config().paths.memory)
      const r = await claude(db, {
        project: "dobby",
        kind: "company",
        model: "sonnet",
        args: ["--setting-sources", "project", "--add-dir", dir, "--allowedTools", "Read,Glob", "--disallowedTools", "Edit,Write,Bash,WebFetch,WebSearch"],
        prompt: `${loadRole("company").body}\n\nMEMORY FOLDER: ${dir}`,
      })
      if (r.ok && r.text.trim()) writeFileSync(companyPath(), r.text.trim() + "\n")
      console.log(r.ok ? `wrote ${companyPath()}` : `failed: ${r.reason}`)
      break
    }
    case "init":
    case "setup": // dobby init: one-command setup (--yes, --projects <dir>, --no-jobs, --dry-run); dobby init <project>: join one project; setup = init
      if (a.includes("--apply")) {
        // dobby setup --apply plan.json: writes a plan from --plan; values already set are kept
        const f = a[a.indexOf("--apply") + 1]
        if (!f || f.startsWith("--") || !existsSync(f)) {
          console.error("usage: dobby setup --apply <plan.json> (make one with: dobby setup --plan > plan.json)")
          process.exitCode = 1
          break
        }
        let plan: unknown
        try {
          plan = JSON.parse(readFileSync(f, "utf8"))
        } catch {
          console.error(`${f} is not JSON`)
          process.exitCode = 1
          break
        }
        const r = await (await import("./setup-plan.ts")).applyPlan(plan, { root: ROOT, db })
        console.log(r.lines.join("\n"))
        if (!r.ok) process.exitCode = 1
      } else if (!a[0] || a[0].startsWith("--")) {
        const folders = (await import("./setup-steps.ts")).projectFolders(a) // --projects a --projects b, or --projects a,b; absolute; no folder after the flag is an error
        if (a.includes("--agent")) {
          console.log(await (await import("./setup.ts")).setupAgent(db, { projects: folders.length ? folders : undefined }))
          break
        } // for the agent that onboards the user: checks, then one block to it
        const yes = a.includes("--yes"),
          ui = a.includes("--ui")
        const { askFace, initUi } = await import("./init-ui.ts")
        if (ui || (!yes && process.stdin.isTTY && (await askFace()) === "browser")) await initUi({ projects: folders })
        else await (await import("./setup.ts")).setup(db, { yes, noJobs: a.includes("--no-jobs"), projects: folders.length ? folders : undefined, root: ROOT, onboard: (project) => onboard(project) })
      } else await init(a[0])
      break
    case "onboard":
      await onboard(a[0], !!process.stdin.isTTY && !a.includes("--yes"))
      break
    case "featuremap": {
      // dobby featuremap <project>: the first feature map, by hand only (src/done.ts)
      const p = loadProjects()[a[0]]
      if (!p) throw new Error(`usage: featuremap <project> (no dobby.md for ${a[0] ?? "that name"})`)
      console.log((await import("./done.ts")).writeFeatureMap(p.name, p.repo))
      break
    }
    case "api": // Max plan API credits: on (auto, falls back when empty) | off | status | balance <amount>
      console.log((await import("./api.ts")).apiCommand(db, a[0], Date.now(), a[1]))
      break
    case "run": {
      // dobby run <id>: build this ticket now, in this process. No worker cap, budget gate or tick lock; the owner asked for it.
      const t = getTicket(db, Number(a[0]))
      if (!t) throw new Error(`no ticket #${a[0]}`)
      reapDead(db) // a hard crash leaves the ticket "running" with no builder: put it back first
      if (getTicket(db, t.id)?.status === "running") throw new Error(`#${t.id} is already running`)
      if (["shipped", "declined"].includes(t.status)) throw new Error(`#${t.id} is ${t.status}`)
      if (db.prepare("UPDATE tickets SET status='ready' WHERE id=? AND status!='running'").run(t.id).changes !== 1) throw new Error(`#${t.id} is already running`) // another process claimed it since the check above
      // a new project is onboarded first, which ends that step: the owner asked for this ticket, so it is built now too
      if ((await buildTicket(db, t, "run", "on demand", tickDeps)) === "stop" && db.prepare("SELECT 1 FROM kv WHERE k=?").get(`onboarded:${t.project}`) && getTicket(db, t.id)?.status === "ready")
        await buildTicket(db, t, "run", "on demand", tickDeps)
      const end = getTicket(db, t.id)
      console.log(runEndText(t.id, end))
      if (end?.status === "ready") process.exitCode = 1 // nothing was built: say so in the exit code too
      break
    }
    case "size": {
      // dobby size <id> <size>
      const [id, size] = a
      if (!Number(id) || !size) throw new Error(`usage: size <id> <${sizeNames().join("|")}>`)
      console.log(setSize(db, Number(id), size))
      break
    }
    case "sizes": // dobby sizes | dobby sizes broken: rows whose size is not a configured size (listed, never changed)
      if (a[0] === "broken") {
        const { brokenSizes } = await import("./sizing.ts")
        console.log(brokenSizes(db).join("\n") || "Every ticket has a configured size.")
      } else console.log(sizesText())
      break
    case "queue": // backlog -> ready (Owner:/deploy-type tickets stay put; same rule the Lead follows). A re-queue by hand is an owner touch.
      console.log(refuse(queueText(db, Number(a[0]))))
      break
    case "touch": {
      // dobby touch <ticket|-> <decision|broke|unclear|permission> [note]: log a fix you made by hand in a session
      const [id, tag, ...note] = a
      if (!TAGS.includes(tag)) throw new Error(`usage: touch <ticket|-> <${TAGS.join("|")}> [note]`)
      touch(db, { ticket: Number(id) || null, kind: "manual", tag, note: note.join(" ") })
      console.log(`noted: ${tag} touch${Number(id) ? ` on #${id}` : ""}. ${autonomyLine(db, 7)}`)
      break
    }
    case "pause":
    case "resume": // dobby pause|resume [all|<kind>|project <name>|ticket <id>] [for 30m|2h|1d]; pause status
      {
        const p = (await import("./pause.ts")).parsePause([cmd, ...a].join(" "))
        if (p && "error" in p) {
          console.error(p.error)
          process.exit(1)
        }
      } // an invalid target is an error, not a hint with exit 0
      console.log((await command([cmd, ...a].join(" "))) ?? "")
      break
    case "experiment": {
      // dobby experiment add '<json>' [--allow-protected] | oracle | list | stop <name> | report <name> | promote <name> <arm>
      const x = await import("./experiments.ts")
      if (a[0] === "add") console.log(x.addExperiment(a[1] ?? "", { allowProtected: a.includes("--allow-protected") }))
      else if (a[0] === "stop") {
        const text = x.stopExperiment(a[1] ?? "")
        if (!text.includes("already")) noteExpEnd(db, a[1] ?? "", "stopped_early")
        console.log(text)
      } // a local note for the usage stats
      else if (a[0] === "report") console.log(await (await import("./experiment-report.ts")).experimentReport(db, a[1] ?? ""))
      else if (!a[0] || a[0] === "list") console.log(x.listExperiments(db))
      else if (a[0] === "promote") {
        const why = await (await import("./experiment-report.ts")).reviewModelWhy(db, a[1] ?? "", a[2] ?? "")
        if (why) throw new Error(why)
        console.log(x.promoteExperiment(a[1] ?? "", a[2] ?? ""))
        noteExpEnd(db, a[1] ?? "", "promoted", a[2])
      } else if (a[0] === "watch") {
        // dobby experiment watch <name> --keys <k,...> --metrics <m,...> [--days N]
        const flag = (n: string) => {
            const i = a.indexOf(n)
            return i > 0 ? a[i + 1] : undefined
          },
          list = (n: string) =>
            flag(n)
              ?.split(",")
              .map((s) => s.trim())
              .filter(Boolean)
        console.log(
          (await import("./experiment-watch.ts")).startWatch(db, a[1]?.startsWith("--") ? "" : (a[1] ?? ""), {
            keys: list("--keys"),
            metrics: list("--metrics"),
            days: flag("--days") === undefined ? undefined : Number(flag("--days")),
          }),
        )
      } else if (a[0] === "keep" || a[0] === "rollback") console.log((await import("./experiment-watch.ts")).decideWatch(db, a[1] ?? "", a[0] === "keep" ? "kept" : "rolled back"))
      else if (a[0] === "first") console.log(x.addFirstExperiments(loadRole("designer").meta.effort))
      else if (a[0] === "oracle") console.log(x.addOracleCheck())
      else if (a[0] === "jev-floor") console.log(x.addJevMergeFloor())
      else if (a[0] === "size-signals") console.log(x.addSizeSignals())
      else
        throw new Error(
          "usage: dobby experiment add '<json>' [--allow-protected] | first | oracle | jev-floor | size-signals | list | stop <name> | report <name> | promote <name> <arm> | watch <name> --keys <k,...> --metrics <m,...> [--days N] | keep <name> | rollback <name>",
        )
      break
    }
    case "do": {
      // run one button/command in its own process (used by the listener)
      console.log(refuse((await command(a.join(" "))) ?? `Unknown: ${a.join(" ")}`))
      break
    }
    case "ask": // try the front desk from the terminal
      console.log(await frontDesk(a.join(" "), ""))
      break
    case "capacity": // how full the 5-hour windows got this week, and what to change
      console.log(capacityFromDb(db) || "no windows recorded yet")
      break
    case "listen": {
      // the launchd job
      stampLogs() // listener.log: ISO time on every line
      const ddb = discordOn()
      if (!ddb)
        throw new Error(
          {
            slack: "Slack is not set up (needs SLACK_BOT_TOKEN, SLACK_APP_TOKEN and a finished setup): run `dobby add slack` first",
            telegram: "Telegram is not set up (needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID): run `dobby add telegram` first",
            discord: "Discord is not set up: run `dobby discord` first",
          }[config().chat?.platform ?? "discord"],
        )
      await listen(ddb)
      break
    }
    case "start": {
      // dobby start: the listener (if Discord is set up) and the queue loop, in this terminal. Ctrl-C stops it.
      requireConfig()
      const clash = startConflicts(process.platform, process.getuid?.() ?? 0)
      if (clash.length) throw new Error(`another Dobby is already running, and two would handle every tap twice: ${clash.join("; ")}`)
      stampLogs()
      db.prepare("INSERT OR REPLACE INTO kv VALUES ('start:pid', ?)").run(String(process.pid)) // dobby add jobs refuses while this runs
      process.on("exit", () => {
        try {
          db.prepare("DELETE FROM kv WHERE k='start:pid'").run()
        } catch {}
      })
      const ddb = discordOn()
      if (ddb)
        void listen(ddb).catch((e) => {
          console.log(`The chat listener stopped: ${(e as Error).message}. Fix that, then run dobby start again.`)
          process.exitCode = 1
        })
      else {
        console.log("Discord is not set up: running the queue loop and the PR review scan")
        setInterval(() => void reviewScan(), 15 * 60_000)
        instantPoll()
      } // listen() starts the scan with Discord; without it the scan (and @dobby comments) would never run
      void reviewScan() // one scan now, then every 15 minutes (the intervals above): a fresh draft PR is reviewed without a wait
      console.log("queue loop running (Ctrl-C to stop)")
      // Each tick is a child process that inherits our output: a long install/verify never blocks the listener's event loop, every tick runs fresh code,
      // and its lines reach the terminal or service.log as they happen. It leads its own process group; its pid sits in kv so "pause everything" can stop it.
      const stop = () => {
        try {
          const v = (db.prepare("SELECT v FROM kv WHERE k='tick:pid'").get() as { v: string } | undefined)?.v
          if (v) {
            process.kill(-Number(v), "SIGTERM")
            db.prepare("DELETE FROM kv WHERE k='lock'").run()
          } // the killed tick never reaches its finally: free the lock so the next start is not "busy" for 90 min
        } catch {}
        process.exit(0)
      }
      process.on("SIGINT", stop).on("SIGTERM", stop) // the detached child does not get the terminal's Ctrl-C
      for (;;) {
        await new Promise<void>((done) => {
          const c = spawn(`${ROOT}bin/dobby`, ["tick"], { stdio: "inherit", detached: true, env: process.env })
          if (c.pid) db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run("tick:pid", String(c.pid))
          c.on("error", (e) => {
            console.log(`tick: ${e.message}`)
            done()
          })
          c.on("close", () => {
            db.prepare("DELETE FROM kv WHERE k='tick:pid'").run()
            done()
          })
        })
        await new Promise((r) => setTimeout(r, 60_000)) // the launchd tick job restarts 60 s after each run; same pace
      }
    }
    case "service": // dobby service install|uninstall [--dry]: run `dobby start` as a launchd (macOS) or systemd user (Linux) service
      service(
        a[0],
        a.includes("--dry"),
        servicePlan(process.platform, {
          exec: [process.execPath, "--no-warnings", import.meta.filename, "start"],
          path: servicePath([dirname(process.execPath), process.env.PATH ?? ""]), // the folder of this node first: a per-shell fnm PATH entry is gone after a reboot
          log: `${home("~/.local/share/dobby/logs")}/service.log`,
          home: homedir(),
          uid: process.getuid?.() ?? 0,
          dir: process.env.DOBBY_DIR,
        }),
      )
      break
    case "telemetry-serve": // the receiver alone; stays up until killed
      if (!(await startTelemetry(db, Number(a[0]) || undefined))) process.exitCode = 1
      break
    case "slack":
    case "telegram":
    case "discord": {
      const d = await (await import("./chat/platform.ts")).platform(undefined, undefined, cmd as "slack" | "telegram" | "discord") // the command typed picks the platform, not the config
      const Name = CHAT_NAME[d.name as "discord"]
      if (a[0] === "invite") console.log(await d.inviteUrl())
      else if (a[0] === "setup") {
        if (d.name === "slack") await (await import("./setup.ts")).askSlackOwner(db)
        console.log(
          d.name === "telegram"
            ? `Telegram set up: ${await d.setup(db)} talks to you in one chat`
            : `${Name} set up in "${await d.setup(db)}": #${d.channels.join(", #")}${d.name === "slack" ? ", private channels" : ", one webhook each"}`,
        )
      } else if (a[0] === "test") {
        const tries: [Event, string][] = [
          [{ kind: "approval" }, "Test: this is #needs-you, the only channel that pings you."],
          [{ kind: "brief" }, "Test: the morning brief lands here."],
          ...Object.keys(config().discord.apps).map((p): [Event, string] => [{ kind: "lead", project: p }, `Test: ${p} tickets get one thread each here.`]),
          [{ kind: "idea", project: Object.keys(config().discord.apps)[0] }, "Test: idea cards land here. 👍 queues one, 👎 drops it."],
          [{ kind: "health" }, "Test: job and disk problems land here."],
          [{ kind: "ask" }, "Test: write here to talk to the front desk."],
        ]
        // asIs: no summary call for a test card; a hello that fails is not replayed by the brief (takeOutbox drops "Test: ")
        for (const [e, text] of tries) console.log(`${(await notify(text, fetch, undefined, e, asIs)) ? "ok " : "FAIL"} ${e.kind}`)
      } else console.log(`usage: ${d.name} invite | setup | test`)
      break
    }
    case "lead": {
      const dry = a.includes("--dry")
      const only = a.find((x) => !x.startsWith("--"))
      const names = only
        ? [only]
        : Object.values(loadProjects())
            .filter((p) => !p.paused)
            .map((p) => p.name)
      if (!names.length) console.log("no projects yet: run dobby init to set up, or dobby init <project> to add one repo")
      for (const n of names) {
        if (!dry) (await import("./graphs/lead.ts")).releasePromote(db, n) // asking the Lead by hand lifts the first-backlog hold
        const r = await runLead(db, n, dry)
        if (dry) console.log(`plan: ${JSON.stringify(r.plan, null, 2)}`)
        console.log(r.report)
      }
      break
    }
    case "cos": {
      const r = await runCos(db, a.includes("--dry"))
      if (!a.includes("--dry")) console.log(r.brief) // lands in logs/cos.log
      console.log(a.includes("--dry") ? "dry run, nothing sent" : `${r.sent} of ${r.pings + 1} message(s) sent`)
      break
    }
    case "brief": {
      // the archived morning summary of a day (default today); --dry builds today's from live facts and sends nothing
      const { istDay, gather } = await import("./graphs/cos.ts"),
        { buildBrief, briefMarkdown } = await import("./brief.ts")
      const day = a.find((x) => /^\d{4}-\d\d-\d\d$/.test(x)) ?? istDay(),
        file = `${DATA}/briefs/${day}.md`
      if (a.includes("--dry")) {
        const b = buildBrief(db, gather(db, loadProjects(), readUsage()))
        if (!tickRuns(db)) b.building = []
        console.log(briefMarkdown(b))
      } // nothing builds the queue without a tick: not "Building today"
      else if (existsSync(file)) console.log(readFileSync(file, "utf8").trimEnd())
      else {
        console.error(`No summary was sent for ${day}.`)
        process.exitCode = 1
      }
      break
    }
    case "review": {
      if (a[0] === "app") {
        // dobby review app: the GitHub App setup it needs, and a check of a configured one
        const rv = await import("./graphs/review.ts"),
          slugs = rv.reposThatMatter(db, rv.run, false).map((r) => r.slug)
        if (a[1] === "create") {
          // dobby review app create: make your own private GitHub App (manifest flow, one browser click), or reuse the one you have
          const me = rv.run("gh", ["api", "user", "--jq", ".login"]),
            login = me.out.trim()
          if (!me.ok || !login) {
            console.error("Dobby needs your GitHub login to name the app: run `gh auth login` first.")
            process.exitCode = 1
            break
          }
          const { appCreate } = await import("./gh-app-create.ts")
          console.log((await appCreate({ login, repos: slugs, say: console.log }).catch((e: Error) => [`✗ ${e.message}`])).join("\n"))
          break
        }
        const { syncRuleset, rulesetNotes } = await import("./require-check.ts"),
          { gateName } = await import("./gh-app.ts")
        const lines = (await Promise.all(slugs.map(async (s) => syncRuleset(rv.ownerGh(rv.real), s, rv.settingsFor(s).requireCheck, await rv.gateFor(s), db)))).filter(Boolean) // review.requireCheck, at once
        console.log(await (await import("./gh-app.ts")).appCommandText(slugs, [...new Set([...lines, ...rulesetNotes(db)])]))
        break
      }
      // by hand: an already-reviewed head is reported (--force: a fresh pass; --full: the whole PR); under Actions: respect the claim, so a ship or scan on the same head is not reviewed twice
      // under Actions (the self-hosted runner, not a person at the keyboard): the same pacing gate review-scan obeys; refused = not a pass
      if (process.env.GITHUB_ACTIONS) {
        const u = readUsage(db),
          g = reviewBudget(allowed(db, u), u, config().reviewCap, undefined, db)
        if (!g.ok) {
          console.log(`not reviewed now: ${g.why}. The next push or @dobby review tries again.`)
          process.exitCode = 1
          break
        }
      }
      const r = process.env.GITHUB_ACTIONS
        ? await reviewOnce(db, a[0], Number(a[1]), { actions: true, strict: automergeStrict(db, a[0], Number(a[1])) })
        : await manualReview(db, a[0], Number(a[1]), { force: a.includes("--force") || a.includes("--full"), full: a.includes("--full") })
      console.log(`${r.log.join("\n")}\n${r.state}: ${r.why}${r.url ? `\n${r.url}` : ""}`)
      if (process.env.GITHUB_ACTIONS && r.state !== "success") process.exitCode = 1 // under Actions the job's exit code is the verdict (error and busy are not a pass)
      break
    }
    case "review-instant": {
      // review.instant on: the listener's 60 s poll; a change runs scan() at once
      const out = await instantScan(db, {
        budget: () => {
          const u = readUsage(db)
          return reviewBudget(allowed(db, u), u, config().reviewCap, undefined, db)
        },
      })
      console.log(out.join("\n") || "no change")
      break
    }
    case "review-scan": {
      const out = await scan(db, {
        dry: a.includes("--dry"),
        budget: () => {
          const u = readUsage(db)
          return reviewBudget(allowed(db, u), u, config().reviewCap, undefined, db)
        },
      })
      console.log(out.join("\n") || "nothing new to review")
      break
    }
    case "health":
      await import("./health.ts")
      break
    case "graphify": // daily 05:30 (before the PMs at 06:00): refresh every repo's code graph, no LLM; agents run `graphify update .` on demand
      for (const p of Object.values(loadProjects())) console.log(`${p.name}: ${spawnSync("graphify", ["update", p.repo], { encoding: "utf8" }).status === 0 ? "updated" : "FAILED"}`)
      break
    case "stats": {
      // dobby stats [on|off [crashes|usage] | show | log | reset-id | report [--days N]]: opt-in crash reports and usage stats (docs/manual/stats.md)
      const s = await import("./stats.ts")
      const set = (key: string, value: boolean) => void configSetText({ key, value })
      if (a[0] === "on" || a[0] === "off") console.log(s.setStats(a[0] === "on", a[1], set))
      else if (a[0] === "show") console.log(await s.showText(db))
      else if (a[0] === "log") console.log(s.sentLog())
      else if (a[0] === "reset-id") console.log(`New install id: ${s.resetId()}`)
      else if (a[0] === "report") console.log((await runAction(db, "stats-report", { days: Number(a[a.indexOf("--days") + 1]) || 30 })).text)
      else console.log(s.statusText())
      break
    }
    case "timelapse": {
      // dobby timelapse [YYYY-MM-DD] [--show <project>]... [--out <base>] [--yes] [--dry] | verify <clip> <manifest> [--sig file] (docs/manual/timelapse.md)
      const T = await import("./timelapse.ts")
      const miss = T.ffmpegMissing()
      if (miss) {
        console.error(miss)
        process.exit(1)
      }
      if (a[0] === "verify") {
        if (!a[1] || !a[2]) {
          console.error("usage: dobby timelapse verify <clip.mp4> <manifest.json> [--sig <file>]")
          process.exit(1)
        }
        const v = await T.verify(a[1], a[2], a.includes("--sig") ? a[a.indexOf("--sig") + 1] : undefined)
        console.log(`${v.ok ? "OK" : "FAILED"}: ${v.detail}${v.key ? ` Signed by key ${v.key}; a signature proves the files are unedited, not that the log was honest.` : ""}`)
        process.exit(v.ok ? 0 : 1)
      }
      const flagVals = (f: string) => a.flatMap((x, i) => (x === f && a[i + 1] ? [a[i + 1]] : []))
      const day = a.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)) ?? new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
      const { repoOfUrl } = await import("./privacy.ts")
      const { spawnSync } = await import("node:child_process")
      const slugOf = (p: string) => {
        const r = loadProjects()[p]?.repo
        return r ? repoOfUrl(spawnSync("git", ["remote", "get-url", "origin"], { cwd: home(r), encoding: "utf8" }).stdout ?? "") : ""
      }
      let m
      try {
        m = T.buildManifest(db, { day, show: flagVals("--show"), slugOf })
      } catch (e) {
        console.error((e as Error).message)
        process.exit(1)
      }
      const blocked = T.privacyGate(m)
      if (blocked) {
        console.error(blocked)
        process.exit(1)
      }
      console.log(T.previewText(m))
      if (a.includes("--dry")) break
      let yes = a.includes("--yes")
      if (!yes && process.stdin.isTTY) {
        const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout })
        yes = /^y/i.test(await rl.question("\nWrite the clip, manifest and signature? [y/N] "))
        rl.close()
      }
      if (!yes) {
        console.error("Nothing written. Run again with --yes to write the files.")
        process.exit(1)
      }
      const r = await T.exportClip(m, flagVals("--out")[0] ?? `${process.cwd()}/dobby-timelapse-${day}`, `${configDir()}/timelapse-key.pem`)
      console.log(`\nWrote ${r.clip}, ${r.manifest} and ${r.sig} (signing key ${r.key}). Nothing was uploaded.`)
      break
    }
    case "feedback": {
      // dobby feedback [text] [--bug|--idea] [--yes] [--list]: a scrubbed draft, posted only on a yes (src/feedback.ts)
      const rl = process.stdin.isTTY ? (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout }) : null
      try {
        process.exitCode = await (await import("./feedback.ts")).feedbackCli(db, a, { tty: !!rl, ask: (q) => rl!.question(q), out: console.log })
      } finally {
        rl?.close()
      }
      break
    }
    case "tools": {
      // dobby tools [on|off <name>]: agent tooling (graphify, rtk, caveman, ponytail, jev)
      const t = await import("./tools.ts")
      console.log(a[0] === "on" || a[0] === "off" ? t.setTool(a[1] ?? "", a[0] === "on") : t.toolsTable())
      break
    }
    case "config":
      if (a[0] === "set" || a[0] === "unset") log((await runAction(db, "config-set", { key: a[1], value: a.slice(2).join(" ") || undefined, unset: a[0] === "unset" })).text)
      else console.log(await (await import("./migrate.ts")).configCmd(a[0]))
      break
    case "role": {
      // dobby role show <name> | save <name> [text] | reset <name>: your edited copy in <config dir>/roles/
      const { resetRole, roleText, saveRole } = await import("./dashboard-team.ts")
      if (a[0] === "show") console.log(roleText(a[1] ?? ""))
      else if (a[0] === "reset") console.log(resetRole(a[1] ?? ""))
      else if (a[0] === "save") {
        noteUse(db, "role_override")
        console.log(saveRole(a[1] ?? "", a.length > 2 ? a.slice(2).join(" ") : readFileSync(0, "utf8")))
      } else if (a[0] === "list") {
        // custom roles (src/custom-roles.ts): what each takes and may do, and the files that did not parse
        const { customRoles, rolesDir } = await import("./custom-roles.ts"),
          { roles, errors } = customRoles()
        console.log(`Custom roles in ${rolesDir()}:${roles.length || errors.length ? "" : " none"}`)
        for (const r of roles)
          console.log(
            `  ${r.name}: takes ${[r.projects.length ? `projects ${r.projects.join(", ")}` : "", r.tickets.length ? `tickets ${r.tickets.join(", ")}` : "", r.label ? `[${r.label}] tickets` : ""].filter(Boolean).join(", ") || "every ticket"} at ${r.stage}; tools ${r.tools.join(", ")}${r.commands.length ? `; commands ${r.commands.join(", ")}` : ""}${r.files.length ? `; files ${r.files.join(", ")}` : ""}${r.locks.length ? `; locks ${r.locks.join(", ")}` : ""}; ${r.max} at once`,
          )
        for (const e of errors) console.log(`  ✗ ${e}`)
        if (errors.length) process.exitCode = 1
      } else throw new Error("usage: dobby role show <name> | dobby role save <name> [text] | dobby role reset <name> | dobby role list")
      break
    }
    case "goals": {
      // dobby goals [app]: each app's goals in rank order; dobby goals import <app>: turn the file's goals into milestones
      const { goals: active } = await import("./lib.ts")
      if (a[0] === "import") {
        const p = loadProjects()[a[1]]
        if (!p) throw new Error("usage: dobby goals import <app>")
        const { repoOf } = await import("./board.ts"),
          { run: gh } = await import("./graphs/review.ts")
        const repo = repoOf(p.repo, gh)
        if (!repo) throw new Error(`${p.name} has no GitHub repo`)
        syncGoals(db, p.name, p.rules)
        const lines = (await import("./milestones.ts")).importGoals(db, p.name, repo, gh)
        for (const l of lines) console.log(l)
        if (lines.some((l) => l.startsWith("✗"))) {
          console.error(`Goals import did not finish. Fix the error above, then run dobby goals import ${p.name} again (goals already imported are skipped).`)
          process.exitCode = 1
          break
        }
        if (!lines.length) {
          console.log(`Nothing to import: ${p.name} has no goals in its project file (a "## Goals" list) that are not milestones yet.`)
          break
        }
        console.log(`Goals now live at https://github.com/${repo}/milestones (soonest due date first). Remove the "## Goals" list from the project file once Dobby has read them (within 10 minutes).`)
        break
      }
      if (a[0] === "relink") {
        // dobby goals relink <project> --dry-run: suggestions only; the owner applies them with dobby goal <goal id> <ids>
        const p = loadProjects()[a[1]]
        if (!p) throw new Error("usage: dobby goals relink <project> --dry-run")
        if (!a.includes("--dry-run")) throw new Error(`relink only suggests: run dobby goals relink ${p.name} --dry-run, then apply the lines you agree with (dobby goal <goal id> <ticket ids>)`)
        console.log((await (await import("./goalmatch.ts")).relinkSuggestions(db, p.name, { useJev: p.jev })).join("\n"))
        break
      }
      for (const p of Object.values(loadProjects()).filter((x) => !a[0] || x.name === a[0])) {
        console.log(`${p.name}${milestonesOf(db, p.name).length ? " (GitHub milestones)" : " (project file)"}`)
        for (const g of active(db, p.name)) console.log(`  ${g.rank}. ${g.title.slice(0, 120)}${g.milestone ? ` [milestone ${g.milestone}]` : ""}`)
      }
      break
    }
    case "jobs": {
      // dobby jobs install|uninstall|status [--dry]: the six background jobs (launchd on macOS, systemd --user on Linux)
      const { installJobs, uninstallJobs, loadedProbe, jobState, JOBS, ownedHere, NOT_HERE } = await import("./jobs.ts")
      const o = { bin: `${ROOT}bin/dobby`, home: homedir(), uid: process.getuid?.() ?? 0, dry: a.includes("--dry") }
      if (process.platform !== "darwin" && process.platform !== "linux") throw new Error(`background jobs are not available on ${process.platform}: run \`dobby start\` in a terminal`)
      if (a[0] === "install" && !o.dry) configSetText({ key: "backgroundJobs", unset: true }) // jobs wanted again: drop an earlier init --no-jobs choice
      if (a[0] === "install")
        for (const r of installJobs({ ...o, discord: !!discordOn(), startPid: (await import("./install.ts")).startPid(db) })) {
          console.log(`${r.ok ? "✓" : "✗"} ${r.name}: ${r.detail}`)
          if (!r.ok) process.exitCode = 1
        }
      else if (a[0] === "uninstall") console.log(uninstallJobs(o).join("\n") || "no Dobby jobs were installed")
      else if (a[0] === "status")
        for (const j of JOBS) {
          if (!ownedHere(j, process.platform, o.home)) {
            console.log(`✗ ${j.name}: ${NOT_HERE}`)
            continue
          } // same label may be another install's: not probed
          const [c, args] = loadedProbe(j, process.platform, o.uid),
            r = spawnSync(c, args, { encoding: "utf8" }),
            st = jobState(process.platform, { ok: r.status === 0, out: `${r.stdout}${r.stderr}` })
          console.log(`${st.loaded && !st.failing ? "✓" : "✗"} ${j.name}: ${st.failing ? `loaded, last run failed (${st.failing})` : j.what}`)
        }
      else console.log("usage: dobby jobs install | uninstall | status [--dry]")
      break
    }
    case "secrets": {
      // dobby secrets set KEY: the value from a hidden prompt (or piped stdin), into secrets.env at 0600; never printed
      if (a[0] !== "set" || !/^[A-Z][A-Z0-9_]*$/.test(a[1] ?? "")) {
        console.error("usage: dobby secrets set <KEY> (KEY in capitals, like DISCORD_BOT_TOKEN; the value is asked hidden, or piped in)")
        process.exitCode = 1
        break
      }
      const { setSecret, secretsFile } = await import("./notify.ts")
      let v: string
      if (process.stdin.isTTY) {
        const p = await import("@clack/prompts")
        const r = await p.password({ message: `${a[1]} (hidden)` })
        if (p.isCancel(r)) {
          process.exitCode = 1
          break
        }
        v = r
      } else {
        let s = ""
        for await (const c of process.stdin) s += c
        v = s
      }
      v = v.replace(/\r?\n$/, "").trim()
      try {
        setSecret(a[1], v)
      } catch {
        console.error(`${a[1]} was not saved. The value is empty, or it has a quote or a line break. Try again with a plain value.`)
        process.exitCode = 1
        break
      }
      console.log(`${a[1]} saved in ${secretsFile()} (only you can read it)`)
      break
    }
    case "uninstall": {
      // dobby uninstall: stop and remove the background jobs; data, config and secrets stay
      const { uninstallJobs, uninstallService } = await import("./jobs.ts")
      const o = { bin: `${ROOT}bin/dobby`, home: homedir(), uid: process.getuid?.() ?? 0, dry: a.includes("--dry") }
      console.log([...uninstallJobs(o), ...uninstallService(o)].join("\n") || "no Dobby jobs were installed")
      console.log(`Kept: ${configDir()} (config, secrets, project drafts) and ${DATA} (database, logs). Delete them by hand to remove everything.`)
      break
    }
    case "doctor": {
      // dobby doctor: the basics (tools, sign-ins, config, jobs, add-ons), then one line per pipeline check; exit 1 if a required one fails
      const { basics, formatChecks } = await import("./checks.ts")
      const base = await basics({ jobs: true, apiKeyMode: apiKeyMode() })
      const { watchCheck } = await import("./watch-config.ts") // one "deploy watch" row per project: on, or off with how to turn it on (never red)
      for (const p of Object.values(loadProjects())) base.push(watchCheck(p.name, p, (db.prepare("SELECT v FROM kv WHERE k=?").get(`watch:note:${p.name}`) as { v: string } | undefined)?.v))
      if (config().verifyCoverage !== false) {
        // one "verify coverage" row per project: CI and deploy steps its verify line skips (optional, never changes the exit code)
        const { verifyCoverage, coverageCheck } = await import("./verifycov.ts")
        for (const p of Object.values(loadProjects())) base.push(coverageCheck(p.name, verifyCoverage(p.repo, { verify: p.verify, install: p.install, deploy: p.deploy })))
      }
      for (const p of Object.values(loadProjects())) {
        // a node_modules/node_modules link in the main checkout: loops, and breaks imports in every build folder cloned from it
        const bad = selfLinkedModules(p.repo)
        if (bad.length)
          base.push({
            name: `node_modules link: ${p.name}`,
            ok: false,
            detail: `${bad[0]} is a symlink (it loops or points back at itself); build folders drop it, but the main checkout's own imports can break`,
            required: false,
            fix: `rm ${bad[0]}`,
          })
      }
      try {
        // two clones of one repo: review and auto-fix use the one that is a project's repo path, else the first folder
        const { clonesByRepo } = await import("./graphs/review.ts"),
          dup = [...clonesByRepo()].filter(([, d]) => d.length > 1)
        base.push({
          name: "duplicate clones",
          ok: !dup.length,
          detail: dup.length ? dup.map(([slug, d]) => `${slug}: ${d.join(", ")}`).join("; ") : "one clone per repo",
          required: false,
          ...(dup.length ? { fix: "remove the extra clone, or make the one you want a project's repo path" } : {}),
        })
      } catch {} // no projects folder yet
      try {
        base.push(await (await import("./experiment-report.ts")).modelOverrideRow(db, loadProjects()))
      } catch {} // a project file's size model against a stopped experiment (warns only)
      const asJson = a.includes("--json") // dobby doctor --json: every row as data, for scripts and the dobby-setup skill
      if (!asJson) console.log(formatChecks(base))
      if (base.some((r) => r.required && !r.ok)) process.exitCode = 1
      const origins = Object.values(loadProjects()).map((p) => ({
        project: p.name,
        base: p.base,
        ok: spawnSync("git", ["-C", p.repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${p.base}`]).status === 0,
      }))
      const auth = await claude(
        db,
        { project: "dobby", kind: "doctor", model: "haiku", prompt: "Reply with the word ok.", args: [], cwd: (await import("node:os")).tmpdir(), stallMs: 60_000 },
        undefined,
        async () => {},
      ) // no owner ping: you are looking at it
      const scanLast = (db.prepare("SELECT v FROM kv WHERE k='review:scan:last'").get() as { v: string } | undefined)?.v
      const lk = lockHeld(db)
      const { lockHosts } = await import("./detect.ts")
      const lock = {
        known: config().installDomains ?? [],
        projects: Object.values(loadProjects()).map((p) => ({ project: p.name, hosts: [...new Set(lockHosts(p.repo).flatMap((l) => l.hosts))].sort() })),
      }
      const rows = doctor({
        stray: strayDrafts(),
        lock,
        tickets: db.prepare("SELECT id, status, updated_at FROM tickets WHERE status='running'").all() as never,
        pauses: pauseList(db),
        origins,
        auth,
        scan: scanLast ? JSON.parse(scanLast) : undefined,
      })
      if (lk)
        rows.push({
          name: "tick lock",
          ok: !lk.stale,
          detail: `held by process ${lk.pid || "unknown"} for ${Math.round(lk.age / 60_000)} min. ${lk.stale ? `Stale (${lk.stale}): the next tick or run/retry clears it.` : `A tick is running; it frees the lock when it ends, or after ${LOCK_MS / 60_000} min without a heartbeat.`}`,
        })
      // the pipeline checks the hourly health job posts, read only here
      const { pipelineChecks } = await import("./health.ts")
      const oldReady = db
        .prepare("SELECT COUNT(*) n, MIN(updated_at) at FROM tickets WHERE status='ready' AND dup_of IS NULL AND updated_at < ?")
        .get(new Date(Date.now() - 86_400_000).toISOString()) as { n: number; at: string | null }
      const calm: Record<string, string> = {
        stuck: `no ticket building or at approval over 24 hours${oldReady.n ? `; ${oldReady.n} ready ticket(s) have waited over 24 hours (oldest ${age(oldReady.at!)})` : ""}`,
        reviews: "no reviews skipped",
        cap: "nothing held by the budget cap",
      }
      for (const h of pipelineChecks(db, { persist: false }).filter((x) => ["stuck", "reviews", "cap"].includes(x.check)))
        rows.push({ name: h.check, ok: h.ok, detail: !origins.length && h.ok ? "no projects yet" : h.ok ? calm[h.check] : h.text })
      const summary = (await import("./doctor-summary.ts")).doctorSummary({
        base,
        rows,
        projects: Object.values(loadProjects()),
        paused: { builders: !!paused(db, { kind: "builders" }), merges: !!paused(db, { kind: "merges" }) },
      })
      if (asJson)
        console.log(
          JSON.stringify(
            {
              checks: base.map(({ name, ok, detail, fix, required }) => ({ name, ok, detail, fix: fix ?? null, required })),
              pipeline: rows.map(({ name, ok, detail, fix }) => ({ name, ok, detail, fix: fix ?? null })),
              summary,
            },
            null,
            2,
          ),
        )
      else for (const r of rows) console.log(`${r.ok ? "✓" : "✗"} ${r.name}: ${r.detail}${!r.ok && r.fix ? `\n    fix: ${r.fix}` : ""}`)
      if (rows.some((r) => !r.ok)) process.exitCode = 1
      if (!asJson) console.log(`\n${summary}`)
      break
    }
    case "eval": {
      // dobby eval [--n 20] [--model a,b] [--project p] [--dry]: replay shipped tickets, score each model (src/eval.ts)
      const E = await import("./eval.ts")
      const flag = (n: string) => {
        const i = a.indexOf(`--${n}`)
        return i < 0 ? undefined : a[i + 1]
      }
      const n = Number(flag("n") ?? config().eval?.n ?? 20)
      if (!Number.isInteger(n) || n < 1) throw new Error("usage: eval [--n 20] [--model a,b] [--project <p>] [--dry]")
      const models = (flag("model")?.split(",") ?? config().eval?.models ?? []).map((m) => m.trim()).filter(Boolean)
      if (!models.length) models.push(loadRole("builder").meta.model ?? "sonnet")
      const projects = loadProjects()
      const { cases, skipped } = E.shippedCases(db, projects, n, flag("project"))
      if (!cases.length) throw new Error(`no shipped ticket to replay${skipped.length ? `:\n${skipped.join("\n")}` : ""}`)
      if (a.includes("--dry")) {
        console.log(
          `would replay ${cases.length} ticket(s) with ${models.join(", ")}:\n${cases.map((c) => `  #${c.id} ${c.project} @ ${c.base.slice(0, 8)} ${c.title}`).join("\n")}${skipped.length ? `\nskipped:\n${skipped.map((s) => `  ${s}`).join("\n")}` : ""}`,
        )
        break
      }
      const { open: openDb, logRun } = await import("./db.ts")
      const out: import("./eval.ts").Outcome[] = []
      const hooks = {
        before() {
          const g = gateNow(db)
          if (!g.ok) throw new Error(`eval stopped: ${g.why}`)
        }, // the same pacing gate the builders obey (plan windows, or the key's dollar caps)
        record: (o: import("./eval.ts").Outcome) => logRun(db, { project: o.project, kind: "eval", model: o.model, ok: o.pass, reason: o.note || undefined, duration_ms: o.ms, cost_usd: o.cost }), // no ticket: the cap sees the spend, build caps and cost estimates do not
      }
      try {
        await E.evalRun(cases, models, await E.realDeps(openDb(`${DATA}/eval.db`), projects, WT), out, hooks)
      } // the replays' own runs go to eval.db, so ticket costs and build caps stay clean
      finally {
        if (out.length) {
          const f = E.save(`${DATA}/eval`, out, skipped)
          console.log(`${E.text(E.scoreboard(out), skipped)}\n\nsaved: ${f}`)
        }
      }
      break
    }
    case "eval-review": {
      // dobby eval-review [--file f] [--project p] [--runs 2] [--dry]: manual only (src/eval-review.ts)
      const E = await import("./eval-review.ts")
      const flag = (n: string) => {
        const i = a.indexOf(`--${n}`)
        return i < 0 ? undefined : a[i + 1]
      }
      const s = { ...E.DEFAULTS, ...config().evalReview }
      if (flag("runs")) s.runs = Number(flag("runs"))
      if (!Number.isInteger(s.runs) || s.runs < 1 || s.runs > 5) throw new Error("usage: eval-review [--file cases.json] [--project <p>] [--runs 1-5] [--dry]")
      const file = flag("file") ?? `${DATA}/eval-review/cases.json`
      if (!existsSync(file)) throw new Error(`no cases file at ${file}: a JSON list of { id, project, base, head, key: [{ path, from, to }] } (no key = a clean control)`)
      const cases = E.pick(
        E.readCases(file).filter((c) => !flag("project") || c.project === flag("project")),
        s,
      )
      if (!cases.length) throw new Error("no case to review")
      if (a.includes("--dry")) {
        console.log(
          `would review ${cases.length} case(s) ${s.runs}x each:\n${cases.map((c) => `  ${c.id} ${c.project} ${c.key?.length ? `bug, ${c.key.length} key line(s)` : "clean control"} [${E.splitOf(c, s.testPercent)}]`).join("\n")}`,
        )
        break
      }
      const out: import("./eval-review.ts").Result[] = []
      const before = () => {
        const g = gateNow(db)
        if (!g.ok) throw new Error(`eval-review stopped: ${g.why}`)
      } // the same pacing gate the builders obey
      const { logRun } = await import("./db.ts")
      const spent = (x: import("./eval-review.ts").Spent) => logRun(db, { project: x.project, kind: "eval", model: x.model, ok: x.ok, duration_ms: x.ms, cost_usd: x.usd }) // no ticket: the gate sees the spend, ticket costs do not
      try {
        await E.evalReview(cases, await E.realDeps(loadProjects(), WT, config().review, spent), s, out, before)
      } finally {
        if (out.length) console.log(`${E.text(out)}\n\nsaved: ${E.save(`${DATA}/eval-review`, out)}`)
      }
      break
    }
    case "verify-board": // dobby verify-board [--days 30]
      {
        const vb = await import("./verify-board.ts"),
          days = Number(a[a.indexOf("--days") + 1]) || config().verifyBoard?.days || 30
        console.log(`${vb.verifyBoardLine(db, days)}\n${vb.mergedOnFailLine(db, days)}`)
      }
      break
    case "verify-skill": {
      // dobby verify-skill <project>: files the "Write the verify skill" ticket now (verifySkillBootstrap ask, or a retry); nothing when the repo has the skill
      const p = loadProjects()[a[0] ?? ""]
      if (!p) {
        console.error("usage: dobby verify-skill <project>")
        process.exit(1)
      }
      const { existsSync } = await import("node:fs"),
        { appCfgFor, VERIFY_SKILL } = await import("./appcheck.ts"),
        { fileBootstrap } = await import("./verifyrun.ts")
      const id = existsSync(`${p.repo}/${VERIFY_SKILL}`) ? null : fileBootstrap(db, p.name, p.base, appCfgFor(p.app).url)
      console.log(
        existsSync(`${p.repo}/${VERIFY_SKILL}`)
          ? `${p.name} already has ${VERIFY_SKILL}; it is used as it is.`
          : id
            ? `filed #${id}: write the verify skill for ${p.name}`
            : `a "Write the verify skill" ticket is already open for ${p.name}`,
      )
      break
    }
    case "migrate": {
      const dry = a.includes("--dry-run") || a.includes("--dry")
      try {
        console.log((await import("./migrate.ts")).migrate({ dryRun: dry }))
        if (!dry) noteEvent(db, "migrate_ok")
      } catch (e) {
        if (!dry) noteEvent(db, "migrate_fail")
        throw e
      }
      break
    }
    case "update": {
      // dobby update [yes | defaults [accept [setting ...]]]: the owner's yes to an update (autoUpdate: ask) and to changed defaults
      const { approveUpdate, updateLine } = await import("./update.ts"),
        d = await import("./defaults-note.ts")
      if (a[0] === "yes") console.log(approveUpdate(db))
      else if (a[0] === "defaults" && a[1] === "accept") {
        const done = d.acceptDefaults(db, a.slice(2))
        console.log(done.length ? `Now on the new defaults: ${done.join(", ")}.` : "Nothing was waiting for a yes.")
      } else if (a[0] === undefined || a[0] === "defaults")
        console.log(
          [...updateLine(db), ...(d.pendingDefaults(db).length ? ["Old defaults kept until you say yes (`dobby update defaults accept`):", ...d.pendingDefaults(db).map((l) => `  ${l}`)] : [])].join(
            "\n",
          ) || "No update or changed default is waiting for you.",
        )
      else throw new UserError("usage", "usage: dobby update [yes | defaults [accept [setting ...]]]")
      break
    }
    case "providers": {
      const { providersCmd, runner } = await import("./providers/wire.ts")
      const { readSecrets } = await import("./notify.ts")
      console.log(await providersCmd(db, a, { env: { ...readSecrets(), ...process.env }, run: runner(), fetch, cfg: config().providers }))
      break
    }
  }
} catch (e) {
  if (!(e instanceof UserError)) await reportCrash(e, cmd, db)
  // expected refusals and real bugs alike: one line, exit 1. The stack only with DOBBY_DEBUG=1.
  const err = e as Error
  console.error(process.env.DOBBY_DEBUG === "1" && err?.stack ? err.stack : (err?.message ?? String(e)))
  process.exit(1)
}
