// The owner's actions in one registry: each has a CLI verb, an MCP tool + op, a class, and one `run`. cli.ts and mcp.ts both call these;
// a CLI case with no function of its own got one here. `cls` is what the MCP tool is annotated as: read, write (reversible), destructive.
// Nothing here asks the owner: the MCP tool asks (confirm) before it calls a destructive run, and sends it to the inbox when it cannot ask.
import { modelLine } from "./model-pick.ts"
import { baseRef } from "./diffstat.ts"
import { HELP, rowHeads } from "./commands.ts"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { DATA, timeline, type DB, type TimelineStep } from "./db.ts"
import { clearBlocked } from "./blocked-twice.ts"
import { guardReportText, traceDecision } from "./trace.ts"
import { config, zoned } from "./config.ts"
import { MANUAL, docsCommand, pages } from "./docs.ts"
import {
  agentFiled,
  agentFiledKey,
  addTicket,
  depsOf,
  goals as activeGoals,
  setDeps,
  waitsCount,
  confirmProject,
  repoArgs,
  claimKey,
  dropIdea,
  getTicket,
  ideaToTicket,
  label,
  loadProjects,
  queueTicket,
  readyQueue,
  reapDead,
  ROOT,
  runAsync,
  setTicket,
  short,
  splitLimit,
  type Project,
  type Ticket,
} from "./lib.ts"
import { cancelTicket, stuckTap } from "./stuck.ts"
import { gatesFor, gatesText } from "./gates.ts"
import { askReason } from "./lessons.ts"
import { run, type Run } from "./graphs/review.ts"
import { Command, compileTicketGraph, thread } from "./graphs/ticket.ts"
import { applyFinding, automergeKey, dismissFinding, fixCommand, getWait, ownerLand, real as reviewDeps, rebaseOne, ruleFromFinding, settingsFor, type Behind } from "./graphs/review.ts"
import { findingById, proposeRule } from "./findings.ts"
import { deployProject, runQueuedDeploys } from "./deploy.ts"
import { asIs, clip, notify, redact, type Buttons } from "./notify.ts"
import { parsePause, pauseLine, pauseList, setPause } from "./pause.ts"
import { touch } from "./usage.ts"
import { riskFromWords, triage } from "./jev.ts"
import { goalLabel, matchGoal } from "./goalmatch.ts"
import { sizeFromSignals } from "./sizing.ts"
import { withExperiment } from "./experiments.ts"
import { reviewersText } from "./reviewers.ts"
import {
  capHold,
  commandHelp,
  costText,
  helpText,
  NOTHING_OPEN,
  limitsNow,
  limitsText,
  listView,
  receipt,
  receiptLine,
  receiptSvg,
  scoreboard,
  scoreboardText,
  statusSince,
  statusText,
} from "./view.ts"
import { inbox } from "./dashboard.ts"
import { inboxText, parkedText } from "./mcp-apps.ts"

/** The inbox without its relative ages ('4m', '3h'): same value until an item or the parked count changes, so a status token stays put as time passes. */
const inboxState = (db: DB, now: number) => {
  const i = inbox(db, now)
  return [i.rows.map((r) => [r.key, r.status, r.primary]), i.parked.length]
}
import { lastReviewFailed, mergedOnFailLine } from "./verify-board.ts"
import { humanCause, plainStep, showTop, ticketRef, wordClip } from "./plain-words.ts"
import { weekPoints } from "./savings.ts"
import { PR_RE, budgetRaised, budgetState, isOverBudget, repoSlug } from "./savings.ts"
import { resetCounts } from "./lib.ts"
import { defaultSize, isSize, sizeNames, withAction } from "./sizes.ts"
import { stageStart } from "./trace.ts"
import { accuracy, accuracyText, testGuardText } from "./findings.ts"
import { ConfigError, configSetText } from "./config-edit.ts"
import { buildsUsed, statusWord, ticketCap } from "./lib.ts"
import { doneFor } from "./done.ts"
import { noteEvent, noteRetry, noteUse, reportText } from "./stats.ts"
import { drain } from "./usage-drain.ts"
import { overspend } from "./usage-overspend.ts"

export type Cls = "read" | "write" | "destructive"
/** One call's inputs. `agent` is set by the MCP server only (never by a client): an agent's add is filed to the backlog and its queue of an agent-filed ticket waits for the owner. */
export type Args = {
  id?: number
  project?: string
  title?: string
  done_when?: string
  size?: string
  priority?: number
  days?: number
  before?: number
  goal?: number
  detail?: "short" | "full"
  cursor?: string
  since?: string
  topic?: string
  query?: string
  target?: string
  for?: string
  text?: string
  key?: string
  value?: string
  unset?: boolean
  args?: string[]
  agent?: boolean
  depends_on?: number | number[] | null
}
export type Out = { text: string; nextCursor?: string; pending?: boolean }
/** A CLI command that MCP reaches by running the CLI itself (argument array, never a shell line). `ok`: on a read, only words it accepts pass (an allow list, so a new write word is refused by default; use `twin`). `bg`: runs detached, its output goes to <data>/mcp-jobs.log. */
export type Via = { ok?: (argv: string[]) => boolean; twin?: string; bg?: boolean }
/**
 * One CLI command's MCP form. `cli` is the command word (`also`: its other names). `terminal`: it only makes sense in a terminal, and MCP answers with that reason.
 * `via`: no function of its own, MCP runs the CLI with the call's words. `yes`: it needs the owner's yes (a tap in the inbox, or yes in the client).
 */
export type Action = {
  name: string
  cli: string
  mcp: { tool: string; op: string }
  cls: Cls
  run: (db: DB, a: Args, d: Deps) => Out | Promise<Out>
  also?: string[]
  terminal?: string
  via?: Via
  yes?: boolean
}

/** What an action reaches outside the database. Tests replace these; `real` is the live one. */
export type Deps = {
  answer: (db: DB, id: number, decision: "approve" | "decline") => Promise<string>
  cancel: (db: DB, id: number) => string
  land: (db: DB, repo: string, pr: number) => Promise<string>
  deploy: (db: DB, project: string) => Promise<string>
  pause: (db: DB, text: string) => Promise<string>
  /** One more automatic fix round on a PR (the `@dobby fix` rules). */
  fix: (db: DB, repo: string, pr: number, force?: boolean) => Promise<string>
  /** One review finding queued as a fix ticket on the PR's branch. */
  applyFinding: (db: DB, id: number) => Promise<string>
  /** The owner's inbox: a #needs-you card with these buttons (Discord, else the terminal and outbox.log). */
  inbox: (text: string, buttons: Buttons, key: string, o?: { plain?: boolean }) => Promise<unknown> // plain: post the text as it is, never sent to a model for a summary
  projects: () => Record<string, Project>
  git: (args: string[], cwd: string) => string
  /** Rebase one behind or conflicting Dobby PR (the review sweep's rebase, or the ticket that resolves it). One line back. */
  rebase?: (db: DB, p: Project, slug: string, x: Behind) => Promise<string>
  /** Run `dobby <args>` as its own process (detached into <data>/mcp-jobs.log when `background`). */
  cli: (args: string[], o?: { background?: boolean }) => Promise<{ ok: boolean; out: string }>
}

/** A refusal with a plain message. Shaped like Hono's HTTPException so Signet's error mapping keeps the message (any other error becomes "Internal error"). */
export class UserError extends Error {
  status: number
  code: string
  constructor(code: string, message: string, status = 400) {
    ;(super(message), (this.name = "HTTPException"), (this.code = code), (this.status = status))
  }
}
/**
 * The openings of the plain lines a refused owner command answers with (not landed, not queued, no such ticket, nothing to apply...).
 * The CLI turns these into a UserError (exit 1), so the dashboard and scripts see a refusal instead of a success.
 */
const REFUSED =
  /^(not landed|merge failed|no (ticket|finding|idea) #|Won't|Can't|Couldn't|Not on a|Unknown:|No project called|Finding #\d+ is |This PR has had|#\d+ (needs the owner|failed the same way|was not queued|has no pull|is \w+;)|[\w.-]+: (no deploy step configured|deploy failed:))/
export function refuse(text: string): string {
  if (REFUSED.test(text.trim())) throw new UserError("REFUSED", text, 409)
  return text
}
const fail = (m: string, code = "BAD_REQUEST"): never => {
  throw new UserError(code, m)
}
const need = (id: number | undefined) => (id && Number.isInteger(id) && id > 0 ? id : fail("Which ticket? This needs a ticket id (a whole number); dobby_read view list shows ids."))

// ---- bodies moved out of cli.ts ---------------------------------------------------------------------------------------------

/** approve|decline a ticket parked at the graph's gate (decline on any other ticket = cancel). One resume per gate: a typed approve and a tap must not both ship it. */
export async function answerTicket(db: DB, id: number, decision: "approve" | "decline"): Promise<string> {
  const app = compileTicketGraph(db)
  const snap = await app.getState(thread(id))
  if (!snap.next.includes("gate")) {
    if (decision === "decline") return cancelTicket(db, id)
    const t = getTicket(db, id)
    return t ? `Nothing waits for approval on ${t.title}; ${t.note?.match(PR_RE) ? `its PR waits for your merge: run dobby merge ${id}` : "merges are approved on its PR card"}.` : `no ticket #${id}`
  }
  const key = `resume:${id}:gate`
  if (!claimKey(db, key)) return `${label(db, id)} is already being answered`
  try {
    const out = await app.invoke(new Command({ resume: decision }), thread(id))
    return `${label(db, id)}: ${out.outcome}`
  } finally {
    if ((await app.getState(thread(id))).next.includes("gate")) db.prepare("DELETE FROM kv WHERE k=?").run(key)
  }
}

/** A parsed pause/resume. `all` also stops the tick, killing the running builds (they resume from their checkpoints). */
export async function pauseAct(db: DB, pc: Exclude<ReturnType<typeof parsePause>, null>): Promise<string> {
  if ("error" in pc) return pc.error
  if ("status" in pc)
    return (
      pauseList(db)
        .map((x) => `• ${x.text}`)
        .join("\n") || "Nothing is paused."
    )
  const sc = pc.scope
  if ("project" in sc && sc.project && !loadProjects()[sc.project]) return `No project called ${sc.project}.`
  if ("ticket" in sc && !getTicket(db, sc.ticket)) return `No ticket #${sc.ticket}.`
  const r = setPause(db, sc, pc.on, process.env.DOBBY_BY ?? "the owner", { until: pc.until })
  if (r.line && !("kind" in sc && sc.kind === "notify")) await notify(r.line, fetch, undefined, { kind: "health" })
  if ("all" in sc && pc.on) {
    const launchd = !existsSync(`${homedir()}/Library/LaunchAgents/com.dobby.tick.plist`)
      ? NaN
      : Number(spawnSync("launchctl", ["print", `gui/${process.getuid?.()}/com.dobby.tick`], { encoding: "utf8" }).stdout?.match(/\bpid = (\d+)/)?.[1]) // no launchctl (Linux): NaN, skipped
    const started = Number((db.prepare("SELECT v FROM kv WHERE k='tick:pid'").get() as { v: string } | undefined)?.v) // the tick child of `dobby start` and the service
    const running = (db.prepare("SELECT count(*) n FROM tickets WHERE status='running'").get() as { n: number }).n
    for (const pid of [launchd, started])
      try {
        if (pid) process.kill(-pid, "SIGTERM")
      } catch {} // each leads its own process group: this stops their claude runs too
    db.prepare("DELETE FROM kv WHERE k='lock'").run()
    // the killed builds no longer run: say so (back to ready with a note; the checkpoint and worktree stay, so resume continues them, and the queue reads "Paused")
    for (const t of db.prepare("SELECT id FROM tickets WHERE status='running'").all() as { id: number }[]) {
      db.prepare("DELETE FROM kv WHERE k=?").run(`build:${t.id}`)
      setTicket(db, t.id, { status: "ready", note: "paused by you; continues where it stopped when you resume" })
    }
    return `⏸ Paused everything${pc.until ? " for the time you said" : ""}.${running ? ` Stopped ${running} build(s); they pick up where they left off.` : ""} Say "resume everything" to start again.`
  }
  if ("all" in sc && !pc.on) return r.changed ? "▶️ Resumed. Builders start again within a minute." : r.reply
  if (!pc.on) for (const l of await runQueuedDeploys(db)) r.reply += `\n${l}` // a resume releases the deploys it was holding
  return r.reply
}
/** "pause all for 2h", "resume project x": null when the text is not a pause command. */
export async function pauseText(db: DB, text: string): Promise<string | null> {
  const pc = parsePause(text)
  return pc ? pauseAct(db, pc) : null
}

export const addUsage = () => `usage: add <project> "<title>" ["<done when>"] [${sizeNames().join("|")}] [priority] [--after <id,id,...>]`
/** `dobby add <project> "<title>" ...`: the ticket, its triage and its issue note. `role` set = an agent filed it: backlog, and the Lead never promotes it. */
export async function addTicketText(
  db: DB,
  a: { project: string; title: string; done_when?: string; size?: string; priority?: number; noIssue?: boolean; depends_on?: number | number[] | null },
  role?: string,
  deps: { fetcher?: typeof fetch; ask?: (prompt: string) => Promise<string> } = {},
): Promise<string> {
  const p = loadProjects()[a.project]
  if (!p) throw new UserError("NOT_FOUND", `no dobby.md for ${a.project}. Run dobby init (or dobby init ${a.project}) first.`, 404)
  if (a.size && !isSize(a.size)) throw new UserError("INVALID", `"${String(a.size).slice(0, 40)}" is not a size. ${addUsage()}`) // the 4th word of dobby add was taken as the size with no check
  if (!role && !a.done_when?.trim() && doneFor(p).doneWhenRequired === "block")
    throw new UserError("INVALID", `${a.project} needs a done-when line on every ticket (doneWhenRequired is block). Add one and try again.`)
  const labels = config().goals?.assign === "top" ? [] : activeGoals(db, a.project).map(goalLabel) // goals.assign match (default): the goal comes from the words
  const tri = p.jev
    ? await triage(a.title, a.done_when ?? "", a.size, deps.fetcher, labels)
    : {
        size: a.size ?? defaultSize(),
        sizeBy: a.size ? ("given" as const) : ("default" as const),
        goal: null,
        risk: riskFromWords(a.title, a.done_when ?? ""),
        riskBy: "words" as const,
        fromJev: false,
      }
  const g = labels.length ? await matchGoal(db, a.project, a.title, a.done_when ?? "", tri.goal, deps.ask) : { goal: null, by: "none" as const }
  // An agent (the front desk reads mail, Claude over MCP) only files to the backlog; queuing it is the owner's tap (security review 20 Oct).
  const { id, parts } = addTicket(db, {
    project: a.project,
    title: a.title,
    done_when: a.done_when,
    size: tri.size,
    sizeBy: tri.sizeBy,
    risk: tri.risk,
    priority: a.priority,
    goal: g.goal,
    depends_on: parentsOf(db, a.project, a.depends_on),
    split: true,
    ...(role ? { status: "backlog" } : {}),
  })
  // Jev unsure and nobody named a size: config sizing.fallback (default "default"; an experiment arm may say "signals") decides how the size is chosen. A split ticket's parts are medium already.
  let size = tri.size,
    sizeBy: string = tri.sizeBy,
    sizeWhy = ""
  if (sizeBy === "default" && !parts.length && withExperiment(db, id, "intake", () => config().sizing?.fallback) === "signals") {
    const s = sizeFromSignals(db, a.project, a.title, a.done_when ?? "", id)
    size = s.size
    sizeBy = "signals"
    sizeWhy = s.why
    db.prepare("UPDATE tickets SET size=?, size_by=? WHERE id=?").run(size, sizeBy, id)
  }
  traceDecision(
    db,
    id,
    tri.riskBy === "jev" ? "Jev score" : "triage",
    `size ${size} (${sizeBy}${sizeWhy ? `: ${sizeWhy}` : ""}), risk ${tri.risk} (${tri.riskBy === "jev" ? "Jev" : "words"})${labels.length ? `, goal ${g.goal ? `G${g.goal}` : "none"} (${g.by})` : ""}`,
  )
  if (role) for (const x of [id, ...parts]) db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(agentFiledKey(x), role) // the Lead never promotes it
  const out = [
    `#${id} size ${size}${sizeBy === "signals" ? ` (from its words: ${sizeWhy})` : ""}, risk ${tri.risk} (${tri.riskBy === "jev" ? "Jev" : "words"})${labels.length ? `, ${g.goal ? `goal G${g.goal}` : "no goal"}` : ""}${role ? ", in the backlog (propose queue <id> to build it)" : ""}`,
  ]
  if (parts.length)
    out.push(
      `The done-when has more than ${splitLimit(a.project)} numbered parts, so it is split into ${parts.length + 1} chained medium tickets: #${[id, ...parts].join(" → #")} (each waits for the one before it). Turn off: split.maxParts 0.`,
    )
  // onboarding is a model run of its own, so it is not started here; the owner is told the first build reads the repo first
  if (!role && !db.prepare("SELECT 1 FROM kv WHERE k=?").get(`onboarded:${a.project}`))
    out.push(`${a.project} is new to Dobby: before the first build, Dobby reads the repo once (a few minutes). dobby run ${id} does both now.`)
  const { issueRepo, noIssueKey } = await import("./board.ts")
  if (a.noIssue) db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(noIssueKey(id), "1")
  else {
    const repo = issueRepo(a.project)
    if (repo) out.push(`Will appear as an issue on ${repo} at the next sync (private repo). Turn off: --no-issue, or board.issues false in your config.`)
  }
  return out.join("\n")
}

/** `--after 12,15,20` (or "none"): the ticket ids, each a positive whole number. */
export function afterIds(text: string | undefined): number[] {
  if (!text) return fail("--after takes ticket ids like 12,15,20, or none")
  if (text === "none") return []
  return text.split(",").map((x) => (/^#?\d+$/.test(x.trim()) ? Number(x.trim().replace("#", "")) : fail(`--after takes ticket ids like 12,15,20, or none; got "${x}"`)))
}
/** Parents for depends_on (one id or a list): each must exist and be in the same project (a cross-project wait would never be seen by that project's queue). */
function parentsOf(db: DB, project: string, ids: number | number[] | null | undefined): number[] {
  return [...new Set([ids ?? []].flat())].map((id) => {
    const p = getTicket(db, id)
    if (!p) fail(`no ticket #${id} to wait on`, "NOT_FOUND")
    if (p!.project !== project) fail(`#${id} is in ${p!.project}, not ${project}; a ticket can only wait on one in its own project`)
    return id
  })
}
/** `show`: every ticket it waits on, with its state and whether that still holds it. */
const dependsLines = (db: DB, t: Ticket) =>
  depsOf(db, t.id)
    .map((id) => {
      const p = getTicket(db, id)
      return `  waits on: #${id}${p ? ` ${short(p.title)} [${p.status}]${p.status === "shipped" ? " (done, no longer holds it)" : ""}` : " (gone)"}\n`
    })
    .join("")
/** Set what a ticket waits on. No loops: no parent may (transitively) wait on the ticket. */
function setParents(db: DB, t: Ticket, parents: number[]): string {
  const seen = new Set<number>()
  for (const todo = parents.map((p) => [p, p]); todo.length;) {
    const [x, via] = todo.pop()!
    if (x === t.id) fail(via === t.id ? `#${t.id} cannot wait on itself` : `#${via} already waits on #${t.id}; that would be a loop`)
    if (!seen.has(x)) {
      seen.add(x)
      todo.push(...depsOf(db, x).map((d) => [d, x]))
    }
  }
  setDeps(db, t.id, parents)
  db.prepare("UPDATE tickets SET updated_at=? WHERE id=?").run(new Date().toISOString(), t.id)
  return waitsCount(db, t.id)
}
/** `dobby depend <id> <parent|none>`: set or drop what a ticket waits on (one parent; dobby edit --after takes a list). */
export function dependText(db: DB, id: number, parent: number | null): string {
  const t = openTicket(db, id)
  if (parent == null) {
    setParents(db, t, [])
    return `#${id} waits on nothing now.`
  }
  setParents(db, t, parentsOf(db, t.project, parent))
  const p = getTicket(db, parent)!
  return `#${id} waits on #${parent} (${short(p.title)}, ${p.status})${p.status === "shipped" ? ": already shipped, so it does not hold it" : ": it starts once that ships"}.`
}

/** `dobby queue <id>`: backlog/failed -> ready. A re-queue by hand is an owner touch. */
export function queueText(db: DB, id: number): string {
  const t = getTicket(db, id)
  if (t && !t.done_when.trim() && !t.onto && doneFor(loadProjects()[t.project]).doneWhenRequired === "block")
    return `#${id} was not queued: it has no done-when line, and doneWhenRequired is block. Add one with dobby edit ${id}, then queue it.`
  const was = getTicket(db, id)?.status
  const out = queueTicket(db, id)
  if (was) touch(db, { ticket: id, kind: "queue", tag: was === "failed" ? "broke" : "decision" })
  return out
}

/** `dobby unqueue <id>`: a queued ticket goes back to the backlog (a running one is not touched; cancel it instead). */
export function unqueueText(db: DB, id: number): string {
  const t = openTicket(db, id)
  if (t.status !== "ready") return `#${id} is ${t.status}; only a queued (ready) ticket goes back to the backlog.`
  setTicket(db, id, { status: "backlog" })
  return `#${id} is back in the backlog: ${short(t.title)}`
}

/** A PR named as a URL, owner/repo#n, or a bare number (in the ticket's own repo). null = not a PR reference. */
export function parsePrRef(ref: string, ownSlug: string | null): { slug: string; n: number } | null {
  const m = ref.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/) ?? ref.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/)
  if (m) return { slug: m[1], n: Number(m[2]) }
  return /^#?\d+$/.test(ref) && ownSlug ? { slug: ownSlug, n: Number(ref.replace("#", "")) } : null
}

/**
 * `dobby done <id> [--pr <url|owner/repo#n|n>]`: the ticket's work landed outside Dobby (another PR, by hand). With a PR, gh must say
 * it is merged. The ticket ships with the PR in its note, so tickets waiting on it (depends_on) start, and the usual "merged" line goes
 * to the project's releases channel. A declined (cancelled) ticket may be marked done too. No PR, branch or worktree is touched.
 */
export async function doneText(db: DB, id: number, pr?: string, git: Deps["git"] = real.git, projects = loadProjects(), gh: Run = run, post: typeof notify = notify): Promise<string> {
  const t = getTicket(db, id) ?? fail(`no ticket #${id}`, "NOT_FOUND")
  if (t.status === "shipped") fail(`#${id} is already shipped.`)
  if (t.status === "running") fail(`#${id} is running; cancel it or wait for it to end first.`)
  let url = ""
  if (pr) {
    const own = /^#?\d+$/.test(pr) ? repoSlug(git(["remote", "get-url", "origin"], projects[t.project]?.repo ?? ".")) : null
    const ref = parsePrRef(pr, own) ?? fail(`--pr takes a PR link, owner/repo#n or a number; got "${pr}"`)
    const v = gh("gh", ["pr", "view", String(ref.n), "-R", ref.slug, "--json", "state,url"])
    if (!v.ok) fail(`could not read ${ref.slug}#${ref.n}: ${v.out.trim().slice(0, 160)}`)
    const s = JSON.parse(v.out) as { state: string; url?: string }
    if (s.state !== "MERGED") fail(`${ref.slug}#${ref.n} is ${s.state.toLowerCase()}, not merged; nothing changed.`)
    url = s.url || `https://github.com/${ref.slug}/pull/${ref.n}`
  }
  setTicket(db, id, { status: "shipped", note: `Marked done by owner${url ? `\n${url}` : ""}` })
  const kids = db.prepare("SELECT id, title FROM tickets WHERE id IN (SELECT ticket FROM ticket_edges WHERE parent=?) AND status NOT IN ('shipped','declined')").all(id) as {
    id: number
    title: string
  }[]
  const { shippedText } = await import("./chat/messages.ts")
  await post(shippedText({ project: t.project, title: t.title, summary: url ? "You marked it done." : "You marked it done: the work landed outside Dobby.", url }), fetch, undefined, {
    kind: "shipped",
    project: t.project,
  })
  return `#${id} is marked shipped: ${short(t.title)}${kids.length ? `\nNo longer waiting on it: ${kids.map((k) => `#${k.id} ${short(k.title)}`).join("; ")}` : ""}`
}

/**
 * `dobby reorder <id> [before]`: put queued ticket `id` just above ticket `before`, or last when `before` is missing.
 * The order is the dashboard's (readyQueue: fewest builds running in the project, then priority, then id). Only the moved ticket's project is rewritten, from that project's own priorities; a `before` in another project only raises this ticket's priority to just above it.
 * Priority cannot beat the running count, so a ticket never lands above one from a project with fewer builds running; the reply says so.
 * ponytail: more than ~100 tickets in one project tie at 0 and fall back to id order; widen the scale if that ever happens.
 */
export function reorderText(db: DB, id: number, before?: number): string {
  const queued = () => [...readyQueue(db)].filter((r) => !r.t.dup_of).map((r) => r.t) // the order the dashboard shows
  const all = queued(),
    ready = all.map((t) => t.id),
    mine = all.find((t) => t.id === id)
  if (!mine) return `#${id} is not queued, so it has no place in the order.`
  const rest = ready.filter((x) => x !== id)
  const at = before === undefined || before === 0 ? rest.length : rest.indexOf(before)
  if (at < 0) return `#${before} is not queued, so #${id} cannot go above it.`
  const target = all.find((t) => t.id === before)
  const set = db.prepare("UPDATE tickets SET priority=?, updated_at=? WHERE id=?"),
    stamp = new Date().toISOString()
  if (target && target.project !== mine.project) set.run(Math.min(100, target.priority + 1), stamp, id) // another project's ticket: change only this ticket's priority
  else {
    // only this project's tickets are rewritten: they take the project's own priorities in the new order (kept distinct, never below 0), so other projects' priorities never change
    const proj = all.filter((t) => t.project === mine.project),
      slots = proj.map((t) => t.priority)
    const order = proj.map((t) => t.id).filter((x) => x !== id)
    order.splice(target ? order.indexOf(target.id) : order.length, 0, id)
    let p = Infinity
    order.forEach((x, k) => set.run((p = Math.max(0, Math.min(slots[k], p - 1))), stamp, x))
  }
  // builders take the project with fewest builds running first, so a priority cannot lift a ticket above one from a quieter project: say where it really landed
  const placed = queued().map((t) => t.id),
    pos = placed.indexOf(id)
  const below = rest.slice(at) // the tickets it was meant to go above
  const over = placed.slice(0, pos).find((x) => below.includes(x)) // one still ahead of it
  return `#${id} is now ${pos + 1} of ${ready.length} in the queue.${over === undefined ? "" : ` It cannot go above #${over}: that ticket's project has fewer builds running, so builders take it first.`}`
}

/** `dobby goal <goal id> <id>...`: move tickets to another of their project's active goals (`dobby goals <app>` lists the ids). The board sync then moves each issue to that goal's milestone. */
export function goalText(db: DB, goal: number, ids: number[]): string {
  const g = db.prepare("SELECT id, project, title FROM goals WHERE id=? AND status='active'").get(goal) as { id: number; project: string; title: string } | undefined
  if (!g) return `goal ${goal} is not an active goal (dobby goals <app> lists them)`
  const set = db.prepare("UPDATE tickets SET goal=?, updated_at=? WHERE id=? AND project=?")
  const moved = ids.filter((id) => set.run(g.id, new Date().toISOString(), id, g.project).changes)
  const missed = ids.filter((id) => !moved.includes(id))
  return `${moved.length} ticket(s) moved to goal ${g.id}: ${short(g.title)}${missed.length ? `. Not ${g.project} tickets, left as they were: ${missed.map((i) => `#${i}`).join(", ")}` : ""}`
}

const hhmm = (iso: string | null) => (iso ? zoned(Date.parse(iso)).toISOString().slice(11, 16) : "–")
const kilo = (n: number | null) => (n == null ? "–" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
/** `  build   claude-opus-5-5  10:02–10:06  4m  out=12.3k  $0.412  ok`; a field the run never recorded reads `–`. */
function timelineLine(s: TimelineStep): string {
  const dur = s.ms == null ? "–" : s.ms < 60_000 ? `${Math.round(s.ms / 1000)}s` : `${Math.round(s.ms / 60_000)}m`
  return `  ${s.kind.padEnd(7)} ${s.model ?? "–"}  ${hhmm(s.start)}–${hhmm(s.at)}  ${dur}  out=${kilo(s.out)}  $${s.usd == null ? "–" : s.usd.toFixed(3)}  ${s.ok ? "ok" : `FAIL: ${s.reason ?? "–"}`}`
}

/** Every step the ticket's graph took, with tokens and cost. `short` = the header, the last steps and the run totals. */
export async function showText(db: DB, id: number, detail: "short" | "full" = "full"): Promise<string> {
  const t = getTicket(db, id)
  if (!t) return `no ticket #${id}`
  const tl = detail === "full" ? timeline(db, id) : []
  const bad = tl.findIndex((s) => !s.ok)
  const out = [
    `${showTop(t).join("\n")}\n\nDetails:\n#${t.id} [${statusWord(t)}] ${t.project}: ${t.title}\n  done when: ${t.done_when}\n${dependsLines(db, t)}  branch: ${t.branch ?? "-"}\n${modelLine(db, t)}  note: ${t.note ? (humanCause(t.note)?.what ?? t.note) : t.status === "ready" && capHold(db) ? `Waiting: cap (${capHold(db)})` : "-"}${bad >= 0 ? `  failed at step ${bad + 1} (${tl[bad].kind})` : ""}\n`,
  ]
  const pm = t.status === "shipped" ? t.note?.match(PR_RE) : null
  if (pm && lastReviewFailed(db, pm[1], Number(pm[2]))) out.push("  merged while last review failed (the newest finished review of this PR is a fail, nobody accepted it)\n")
  const cause = (db.prepare("SELECT caused_by c FROM tickets WHERE id=?").get(id) as { c: string | null } | undefined)?.c
  if (cause) out.push(`  caused by: ${cause} (the PR whose lines this fix changed)\n`)
  const edits = db.prepare("SELECT v FROM kv WHERE k=?").get(`edits:${id}`) as { v: string } | undefined
  for (const l of edits ? (JSON.parse(edits.v) as string[]) : []) out.push(`  ${l}`)
  const snap = await compileTicketGraph(db).getState(thread(id))
  const log = (snap.values.log as string[] | undefined) ?? []
  const keep = detail === "full" ? log : log.slice(-6)
  if (keep.length < log.length) out.push(`  (${log.length - keep.length} earlier steps; detail "full" or dobby://ticket/${id}/log has them)`)
  for (const l of keep) out.push(`  ${plainStep(l)}`)
  if (snap.next.length) out.push(`  → next: ${snap.next.join(", ")}`)
  const runs = db.prepare("SELECT cost_usd FROM runs WHERE ticket=?").all(id) as Record<string, unknown>[]
  if (detail === "full")
    for (const s of tl) {
      out.push(timelineLine(s))
      const o = plainStep((s.output || (s.ok ? "" : (s.reason ?? ""))).slice(0, 120))
      if (o) out.push(`          ${o}`)
    }
  else if (runs.length) out.push(`  ${runs.length} runs, ${weekPoints(runs.reduce((s, r) => s + Number(r.cost_usd ?? 0), 0)).toFixed(2)}% of the week (detail "full" lists each step with its dollars)`)
  return out.join("\n")
}

/** MCP `dobby_read` view "job": a running ticket's stage, last update, last step and share of its build cap used. Reads what `show` reads; no new tables. */
export async function jobText(db: DB, id: number): Promise<string> {
  const t = getTicket(db, id)
  if (!t) return `no ticket #${id}`
  if (t.status !== "running") return `#${id} is not running (it is ${t.status}).`
  const snap = await compileTicketGraph(db).getState(thread(id))
  const last = ((snap.values.log as string[] | undefined) ?? []).slice(-1)[0] ?? "no steps yet"
  return `#${id} running. Stage: ${snap.next[0] ?? "building"}. Last update: ${(db.prepare("SELECT updated_at u FROM tickets WHERE id=?").get(id) as { u: string }).u}. Last step: ${short(last)}. Builds used: ${Math.min(100, Math.round((100 * buildsUsed(db, id)) / ticketCap(db, id)))}% of ${ticketCap(db, id)}.`
}

/** `dobby receipt [days]`: the shipped-vs-spent line; `card` also writes the 1200x630 card at <data>/receipt.svg (the CLI does, a read tool does not). */
export function receiptText(db: DB, days: number, card = false): string {
  const r = receipt(db, days),
    file = `${DATA}/receipt.svg`
  if (!card) return receiptLine(r)
  ;(mkdirSync(DATA, { recursive: true }), writeFileSync(file, receiptSvg(r)))
  return `${receiptLine(r)}\n${file}`
}

/** "  (waits on 3 of 20)" for a queued ticket with unshipped dependencies, else "". */
const waitsTail = (db: DB, t: { id: number; status: string }) => {
  const w = t.status === "ready" ? waitsCount(db, t.id) : ""
  return w ? `  (${w})` : ""
}
/** `dobby list`: open tickets by stage; `all` = one line per ticket. */
export function listText(db: DB, all = false): string {
  if (!all) {
    const place = new Map([...readyQueue(db)].map((r, rank) => [r.t.id, { rank, why: r.blocked ? "" : r.why }])) // the order builders take ready tickets, and why one is passed over
    const rows = (
      db.prepare("SELECT id, status, project, title, note, updated_at FROM tickets WHERE status NOT IN ('shipped','declined','backlog') AND dup_of IS NULL").all() as Parameters<typeof listView>[0]
    ).map((r) => ({ ...r, waits: r.status === "ready" ? waitsCount(db, r.id) : "", ...place.get(r.id) }))
    const out = listView(rows, Date.now(), 10, capHold(db))
    return out === NOTHING_OPEN && pauseLine(db) ? `${out}\n${pauseLine(db)}` : out
  }
  return (
    (
      db.prepare("SELECT id, status, project, size, priority, title, note FROM tickets WHERE status NOT IN ('shipped','declined') ORDER BY priority DESC, id").all() as (Record<string, unknown> & {
        id: number
        status: string
        note: string | null
      })[]
    )
      .map((t) => `#${t.id} [${statusWord(t)}] ${t.project} ${t.size} p${t.priority}  ${t.title}${waitsTail(db, t)}`)
      .join("\n") || NOTHING_OPEN
  )
}

export const PAGE = 10
/** The MCP list: open tickets, 10 a page; the cursor is the offset. */
export function listPage(db: DB, cursor?: string, full = false): Out {
  if (cursor !== undefined && !/^\d{1,6}$/.test(cursor)) fail("That cursor is not one this server gave out.", "INVALID_CURSOR")
  const at = Number(cursor ?? 0)
  const total = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE status NOT IN ('shipped','declined') AND dup_of IS NULL").get() as { n: number }).n
  const needs = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE status IN ('failed','fixing','approval') AND dup_of IS NULL").get() as { n: number }).n
  // the owner's items first, then what is running, then the queue, then the backlog
  const rows = db
    .prepare(
      "SELECT id, status, project, size, priority, title, note FROM tickets WHERE status NOT IN ('shipped','declined') AND dup_of IS NULL ORDER BY CASE WHEN status IN ('failed','fixing','approval') THEN 0 WHEN status IN ('running') THEN 1 WHEN status='ready' THEN 2 ELSE 3 END, priority DESC, id LIMIT ? OFFSET ?",
    )
    .all(PAGE, at) as { id: number; status: string; project: string; size: string; priority: number; title: string; note: string | null }[]
  if (!rows.length) return { text: total ? `No tickets past ${at}; ${total} open in all.` : "No open tickets." }
  const next = at + rows.length < total ? String(at + rows.length) : undefined
  const group = (st: string) => (["failed", "fixing", "approval"].includes(st) ? "Needs you" : st === "running" ? "Building now" : st === "ready" ? "Queued" : "Backlog")
  const lines: string[] = []
  let last = ""
  for (const t of rows) {
    if (group(t.status) !== last) {
      last = group(t.status)
      lines.push(`${lines.length ? "\n" : ""}${last}:`)
    }
    lines.push(
      `- ${wordClip(short(t.title), 80)} (${t.project}, ticket ${t.id})${t.status === "fixing" ? " - waiting on a review fix" : ""}${waitsTail(db, t)}${full ? ` [size ${t.size}, p${t.priority}${t.note ? `; ${wordClip(plainStep(humanCause(t.note)?.what ?? t.note), 80)}` : ""}]` : ""}`,
    )
  }
  const lead = needs ? `${needs} of ${total} open tickets need you; the rest are building, queued or in the backlog.` : `${total} open tickets; none need you.`
  return {
    text: `${lead} Showing ${at + 1}-${at + rows.length}:\n${lines.join("\n")}${needs ? "\n\nNext: to see what each one needs, run dobby inbox" : ""}${next ? `\nMore: call again with cursor "${next}".` : ""}`,
    nextCursor: next,
  }
}

/** Case-insensitive match over the manual's page text: page and matching lines, at most 20. */
export function docsSearch(query: string, dir = MANUAL): string {
  const q = query.toLowerCase(),
    hits: string[] = []
  for (const p of pages(dir)) {
    for (const l of readFileSync(`${dir}${p.name}.md`, "utf8").split("\n")) if (l.toLowerCase().includes(q)) hits.push(`${p.name}: ${l.trim().slice(0, 200)}`)
    if (hits.length >= 20) break
  }
  return hits.length ? hits.slice(0, 20).join("\n") : `No page mentions "${query}".`
}

const BRANCH = /^[\w./-]+$/
/** `git diff <base>...<branch>` of the ticket's branch in its project's repo, clipped at 200 KB. */
export function ticketDiff(db: DB, id: number, d: Pick<Deps, "projects" | "git"> = real): string {
  const t = getTicket(db, id)
  if (!t) fail(`no ticket #${id}`, "NOT_FOUND")
  const p = d.projects()[t!.project],
    branch = t!.branch ?? `dobby/${id}`
  if (!p?.repo) return `No repo known for ${t!.project}.`
  if (!BRANCH.test(branch) || branch.startsWith("-") || !BRANCH.test(p.base) || p.base.startsWith("-")) return "That branch name is not one Dobby will diff."
  const out = d.git(["diff", `${baseRef((x, c) => d.git(x, c) || null, p.repo, p.base)}...${branch}`], p.repo) // origin/<base>: a stale local base overcounts
  const max = 200 * 1024
  return out.length > max ? `${out.slice(0, max)}\n\n[diff clipped at 200 KB; ${out.length - max} more characters on the branch]` : out || `No changes on ${branch} against ${p.base}.`
}

// ---- the owner's words and second chances (the dashboard's Answer, Hint, Retry, Take over, One more round) ------------------------

const LIVE = ["shipped", "declined"]
const openTicket = (db: DB, id: number) => {
  const t = getTicket(db, id)
  if (!t) fail(`no ticket #${id}`, "NOT_FOUND")
  if (LIVE.includes(t!.status)) fail(`#${id} is already ${t!.status}.`)
  return t!
}
const wordsOf = (text: string | undefined) => {
  const w = req(text, "text").slice(0, 2000)
  return w
}

/** Add the owner's words to the ticket's done rule, where the next build reads them. The edit also gives a failed ticket a new same-failure key. */
export function addOwnerWords(db: DB, id: number, kind: "answer" | "hint", text: string | undefined): void {
  const t = openTicket(db, id)
  clearBlocked(db, id) // new words: a block counts again from one
  db.prepare("UPDATE tickets SET done_when=?, updated_at=? WHERE id=?").run(`${t.done_when}${t.done_when ? "\n\n" : ""}Owner's ${kind}: ${wordsOf(text)}`, new Date().toISOString(), id)
}

/**
 * `dobby edit <id> --title <t> --done-when <d>`: replace a ticket's title and/or done rule (anything not shipped or declined). The graph reads the
 * ticket row at every step, so a running ticket's Tester judges against the new text at its next check. Each edit is kept in kv `edits:<id>` (shown by `dobby show`).
 */
export function editTicketText(db: DB, id: number, e: { title?: string; done_when?: string; after?: number | number[] | null }): string {
  const t = openTicket(db, id),
    title = e.title?.trim(),
    doneWhen = e.done_when?.trim()
  if (title === undefined && doneWhen === undefined && e.after === undefined) fail("Nothing to change: give a title (--title), a done-when (--done-when) or what it waits on (--after).")
  if (title !== undefined && (!title || title.length > 300)) fail("The title needs 1 to 300 characters.")
  if (doneWhen !== undefined && doneWhen.length > 2000) fail("Keep the done-when under 2000 characters.")
  const parents = e.after === undefined ? undefined : parentsOf(db, t.project, e.after)
  const depsNow = depsOf(db, id).join(",")
  const depsChanged = parents !== undefined && [...parents].sort((a, b) => a - b).join(",") !== depsNow
  const changed = [title !== undefined && title !== t.title && "title", doneWhen !== undefined && doneWhen !== t.done_when && "done-when"].filter(Boolean) as string[]
  if (!changed.length && !depsChanged) return `#${id} already reads that; nothing changed.`
  const at = new Date().toISOString()
  if (depsChanged) setParents(db, t, parents!) // checks for loops before anything is written
  db.prepare("UPDATE tickets SET title=?, done_when=?, updated_at=? WHERE id=?").run(title ?? t.title, doneWhen ?? t.done_when, at, id)
  const waits = depsChanged ? (parents!.length ? `waits on ${parents!.map((p) => `#${p}`).join(", ")} (${waitsCount(db, id) || "all shipped, so nothing holds it"})` : "waits on nothing now") : ""
  if (!changed.length) return `#${id} ${waits}.`
  if (changed.length) clearBlocked(db, id) // an edit is the way out of a repeated block
  if (changed.includes("done-when")) db.prepare("DELETE FROM kv WHERE k=?").run(`done-drafted:${id}`) // new text from a person: no longer "drafted by Dobby"
  const key = `edits:${id}`,
    old = db.prepare("SELECT v FROM kv WHERE k=?").get(key) as { v: string } | undefined
  const was = [changed.includes("title") && `title was "${clip(t.title, 200)}"`, changed.includes("done-when") && `done-when was "${clip(t.done_when, 200)}"`].filter(Boolean).join("; ")
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(
    key,
    JSON.stringify([...(old ? (JSON.parse(old.v) as string[]) : []), `${at.slice(0, 16).replace("T", " ")} edited ${changed.join(" and ")}: ${was}`]),
  )
  return `#${id} edited (${changed.join(" and ")})${t.status === "running" ? "; the Tester reads the new text at its next check" : ""}${waits ? `; ${waits}` : ""}.`
}

/** `dobby retry <id>`: a ticket stuck in fixing starts from scratch (its PR is closed); a failed one is queued again. */
export function retryText(db: DB, id: number, r: Run = run, projects: Record<string, Project> = loadProjects()): string {
  const was = getTicket(db, id)?.status
  reapDead(db) // a hard crash leaves a ticket "running" with no builder
  const t = openTicket(db, id)
  if (was === "running" && t.status === "ready") return `#${id} was cut off by a crash and is back in the queue; a builder picks it up within about a minute.`
  if (t.status === "fixing") return stuckTap(db, "retry", id)
  if (t.status === "failed" && t.branch) {
    // The owner may have closed the ticket's PR by hand: bring it back, or say why not. Never rebuild blind into a closed PR.
    const repo = projects[t.project]?.repo
    if (repo) {
      const flag = repoArgs(repo, (a, cwd) => r("git", a, cwd), projects[t.project]?.upstream)
      const v = r("gh", ["pr", "view", t.branch, ...flag, "--json", "state,url", "-q", '.state + " " + .url'], repo)
      const [state, url] = v.ok ? v.out.trim().split(" ") : []
      if (state === "MERGED") return `#${id}: its PR ${url} is already merged; nothing to retry.`
      if (state === "CLOSED") {
        const o = r("gh", ["pr", "reopen", url, ...flag], repo)
        if (!o.ok)
          return `#${id} not queued: its PR ${url} was closed and can't be reopened (${(o.out.trim() || "no reason given").slice(0, 120)}). Reopen it on GitHub yourself, or decline the ticket and add it again.`
        return `${queueText(db, id)}\nIts PR ${url} was closed; reopened it.`
      }
    }
  }
  if (t.status === "failed" || t.status === "backlog" || t.status === "waiting") return queueText(db, id)
  return `#${id} is ${t.status}; there is nothing to retry.`
}

/**
 * retry.mergeFirst: a failed ticket whose open PR was reviewed and passed on its current head is not rebuilt. MERGEABLE = the merge step only
 * (ownerLand: no prepare, build or verify, no new commits); behind or conflicting = the rebase path. Returns null when retry should go on as
 * before: the setting is off, no open PR of this ticket, or its head has no passing review.
 */
export async function retryMergeFirst(db: DB, id: number, d: Pick<Deps, "land" | "rebase" | "projects">, r: Run = run): Promise<string | null> {
  if (config().retry?.mergeFirst === false) return null
  const t = getTicket(db, id)
  if (!t || t.status !== "failed" || t.onto) return null
  const p = d.projects()[t.project]
  if (!p) return null
  const flag = repoArgs(p.repo, (a, cwd) => r("git", a, cwd), p.upstream)
  const url = t.note?.match(PR_RE)?.[0]
  const target = url ?? (t.branch && /^[\w./-]+$/.test(t.branch) && !t.branch.startsWith("-") ? t.branch : "")
  if (!target) return null
  const v = r("gh", ["pr", "view", target, ...(url ? [] : flag), "--json", "state,url,number,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,createdAt,isCrossRepository"], p.repo)
  if (!v.ok) return null
  let pr: {
    state: string
    url: string
    number: number
    mergeable?: string
    mergeStateStatus?: string
    headRefOid: string
    headRefName: string
    baseRefName: string
    createdAt?: string
    isCrossRepository?: boolean
  }
  try {
    pr = JSON.parse(v.out)
  } catch {
    return null
  }
  const slug = pr.url?.match(PR_RE)?.[1]
  const born = (db.prepare("SELECT created_at c FROM tickets WHERE id=?").get(id) as { c: string } | undefined)?.c ?? ""
  if (pr.state !== "OPEN" || !slug || pr.isCrossRepository || (!url && (pr.createdAt ?? "") < born)) return null // a branch lookup may find an older install's PR with the same name
  const passed = db.prepare("SELECT 1 FROM reviews WHERE repo=? AND pr=? AND sha=? AND verdict IN ('pass','accepted')").get(slug, pr.number, pr.headRefOid)
  if (!passed) return null
  const head = `${pr.url} (review passed on ${pr.headRefOid.slice(0, 7)})`
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "BEHIND") {
    if (!d.rebase) return null
    const mark = `rebase:${slug}#${pr.number}`
    db.prepare("DELETE FROM kv WHERE k IN (?, ?)").run(mark, `${mark}:${pr.headRefOid}`) // the owner asked again: this head may be tried again
    return `#${id}: ${head} is ${pr.mergeable === "CONFLICTING" ? "conflicting with" : "behind"} ${pr.baseRefName}, so it is rebased instead of rebuilt. ${await d.rebase(db, p, slug, { number: pr.number, headRefName: pr.headRefName, headRefOid: pr.headRefOid, baseRefName: pr.baseRefName })}`
  }
  if (pr.mergeable !== "MERGEABLE") return `#${id}: ${head}, but GitHub has not said yet whether it merges cleanly. Nothing rebuilt; retry in a minute.`
  const landed = await d.land(db, slug, pr.number)
  // Only a merge that really landed ends here. Red checks or an owner-only refusal leave the PR open with no live automerge key: then retry rebuilds, as before, instead of trying the same merge on every retry.
  const now = r("gh", ["pr", "view", String(pr.number), "-R", slug, "--json", "state", "-q", ".state"], p.repo)
  if (now.ok && now.out.trim() === "MERGED") return `#${id}: ${head} and mergeable, so only the merge step runs (retry.mergeFirst). ${landed}`
  // The sweep still owns this head (automerge key kept, not failed on this head: merges paused, slow CI, queue, another lander, strict review pending): it lands later, so no rebuild.
  const w = getWait(db, slug, pr.number)
  if (w && w.failed !== pr.headRefOid) return `#${id}: ${head} and mergeable; it is not merged yet and Dobby's merge sweep keeps trying it, so nothing is rebuilt. ${landed}`
  return null
}

/** `dobby retry <id>` as the CLI, MCP and the dashboard run it: merge-first, else retryText. */
export async function retryTicket(db: DB, id: number, d: Pick<Deps, "land" | "rebase" | "projects">, r: Run = run): Promise<string> {
  return (await retryMergeFirst(db, id, d, r)) ?? retryText(db, id, r, d.projects())
}

/** `dobby takeover <id>`: pause this one ticket and leave its branch to you. Resume it (`dobby resume ticket <id>`) to hand it back. */
export async function takeOverText(db: DB, id: number, d: Pick<Deps, "pause">): Promise<string> {
  const t = openTicket(db, id)
  await d.pause(db, `pause ticket ${id}`)
  setTicket(db, id, { note: `taken over by the owner${t.branch ? `; branch ${t.branch}` : ""}${t.note ? `\n${t.note}` : ""}` }) // the old note keeps its PR link
  askReason(db, { project: t.project, kind: "handfix", ref: id, title: t.title }) // lessons.enabled: one question, why
  return `Paused #${id}: ${short(t.title)}. It is yours now${t.branch ? ` (branch ${t.branch})` : ""}. \`dobby resume ticket ${id}\` hands it back.`
}

/**
 * `dobby budgetmore <id>` (➕ Give it 50% more on the over-budget card): this ticket's cap rises by half, once, and it goes back in the queue.
 * What it already spent still counts (no fresh budget), its build count starts over, and it resumes from its saved branch and handoff notes.
 */
export function budgetMoreText(db: DB, id: number): string {
  const t = openTicket(db, id)
  if (!isOverBudget(t)) return `#${id} is not waiting on its budget (it is ${statusWord(t)}).`
  if (budgetRaised(db, id)) return `#${id} already had 50% more once. Split the rest, take it over, or drop it.`
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`budget-more:${id}`)
  const spent = (db.prepare("SELECT v FROM kv WHERE k=?").get(`cost-base:${id}`) as { v: string } | undefined)?.v
  resetCounts(db, id) // a fresh build count and same-failure key...
  if (spent === undefined) db.prepare("DELETE FROM kv WHERE k=?").run(`cost-base:${id}`) // ...but the spend so far keeps counting against the raised cap
  else db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`cost-base:${id}`, spent)
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`owner-queued:${id}`)
  setTicket(db, id, { status: "ready", note: `more budget: resumes from ${t.branch ?? `dobby/${id}`}` })
  stageStart(db, id, "queued", { wait: true })
  return `Giving #${id} up to ${budgetState(db, t)?.cap ?? "more than its"}% and resuming from its saved branch…`
}

/** `dobby splitrest <id>` (✂️ Split the rest): an over-budget ticket's remaining work goes to the Engineering Manager to split, with the saved branch and notes. */
export function splitRestText(db: DB, id: number): string {
  const t = openTicket(db, id)
  if (!isOverBudget(t)) return `#${id} is not waiting on its budget (it is ${statusWord(t)}).`
  const size = withAction("split", t.project)[0]
  if (!size) return `#${id} can't be split: no size splits tickets (give one the action split in sizes). Take it over or drop it.`
  const notes = (db.prepare("SELECT v FROM kv WHERE k=?").get(`handoff:${id}`) as { v: string } | undefined)?.v ?? ""
  db.prepare("UPDATE tickets SET size=? WHERE id=?").run(size, id)
  noteEvent(db, "size_wrong") // usage stats: a size that had to change (local until the owner opts in)
  setTicket(db, id, {
    status: "backlog",
    prd: `OVER BUDGET: this ticket used its whole budget before it was done. Split what is left into smaller tickets that each fit their own budget; the work so far is on branch ${t.branch ?? `dobby/${id}`}.${notes ? `\nHandoff from the last run:\n${notes.slice(0, 1500)}` : ""}${t.prd ? `\n\nPRD:\n${t.prd}` : ""}`,
    note: "Engineering Manager: over budget; split the rest",
  })
  return `Sending the rest of #${id} to the Engineering Manager to split…`
}

/** `dobby allowround <id>`: give the ticket's PR one more automatic fix round past the two it gets. */
export async function allowRoundText(db: DB, id: number, d: Pick<Deps, "fix">): Promise<string> {
  const t = openTicket(db, id),
    m = t.note?.match(PR_RE)
  if (!m) return `#${id} has no pull request to fix.`
  const repo = m[1],
    pr = Number(m[2]),
    wait = getWait(db, repo, pr)
  const last = Math.max(settingsFor(repo).autoFixRounds - 1, 0) // one round left under review.autoFixRounds (rounds >= the cap is the stop)
  if (wait) db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(automergeKey(repo, pr), JSON.stringify({ ...wait, rounds: Math.min(wait.rounds ?? 1, last) }))
  else db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`autofix:${repo}#${pr}`, String(last))
  return d.fix(db, repo, pr, true) // the owner's explicit round: past the cap, even review.autoFixRounds 0
}

// ---- the owner's inbox ------------------------------------------------------------------------------------------------------

const prOf = (t: { note: string | null } | undefined) => t?.note?.match(PR_RE)
/** The plain question for a destructive op, and the buttons that already do it when the owner taps. */
export function decision(db: DB, op: string, a: Args, d: Pick<Deps, "projects"> = real): { sentence: string; buttons: Buttons; key: string } {
  const via = actions.find((x) => x.via && x.mcp.tool === "dobby_decide" && x.mcp.op === op) // a CLI command with no function of its own: the tap runs it as written
  if (via) {
    const line = viaLine(via, a),
      key = stashCmd(db, via, a)
    return { sentence: `Run ${line}? ${rowDesc(via.cli)}`.trim(), buttons: [{ text: `✅ Run dobby ${via.cli}`, data: `agentcmd ${key}` }], key: `mcp:${op}:${key}` }
  }
  if (op === "deploy") {
    const name = a.project ?? fail("deploy needs project (the project's name).")
    if (!d.projects()[name!]) fail(`No project called ${name}.`, "NOT_FOUND")
    return {
      sentence: `Deploy ${name} to production now? (A migration that changes data still waits for you.)`,
      buttons: [{ text: "🚀 Deploy", data: `deploynow ${name}` }],
      key: `mcp:deploy:${name}`,
    }
  }
  if (op === "confirm") {
    const name = a.project ?? fail("confirm needs project (the project's name).")
    if (!d.projects()[name!]) fail(`No project called ${name}.`, "NOT_FOUND")
    return {
      sentence: `Confirm ${name}'s goal and rules (projects/${name}.md)? Its tickets are built only after this.`,
      buttons: [{ text: "✅ Confirm", data: `confirm ${name}` }],
      key: `mcp:confirm:${name}`,
    }
  }
  const id = need(a.id),
    t = getTicket(db, id)
  if (!t) fail(`no ticket #${id}`, "NOT_FOUND")
  const what = `#${id} "${short(t!.title)}"`,
    pr = prOf(t)
  const open = pr ? [{ text: "🔗 Open PR", data: "", url: pr[0] }] : []
  switch (op) {
    case "approve":
      return {
        sentence: `Approve ${what}? Approving a ticket that waits at its gate ships it: its PR merges.`,
        buttons: [{ text: "✅ Approve", data: `approve ${id}` }, ...open],
        key: `mcp:approve:${id}`,
      }
    case "merge":
      return {
        sentence: `Merge ${pr ? `PR #${pr[2]} ` : ""}${what} into ${d.projects()[t!.project]?.base ?? "main"}?`,
        buttons: [{ text: "✅ Approve", data: `approve ${id}` }, ...open],
        key: `mcp:merge:${id}`,
      }
    case "retry":
      return {
        sentence: `Retry ${what}? ${t!.status === "fixing" ? "Its PR is closed and it starts again from scratch." : "It goes back in the queue."}`,
        buttons: [t!.status === "fixing" ? { text: "🔁 Retry", data: `stuckretry ${id}` } : { text: "🔁 Queue again", data: `queue ${id}` }, ...open],
        key: `mcp:retry:${id}`,
      }
    case "decline":
      return { sentence: `Decline ${what}? It is dropped.`, buttons: [{ text: "✖️ Decline", data: `decline ${id}` }], key: `mcp:decline:${id}` }
    case "cancel":
      return { sentence: `Cancel ${what}? Its build stops and its worktree, branch and PR are removed.`, buttons: [{ text: "✖️ Cancel it", data: `decline ${id}` }, ...open], key: `mcp:cancel:${id}` }
    default:
      return fail(`Unknown decision: ${op}`)
  }
}

// ---- the registry -----------------------------------------------------------------------------------------------------------

const req = (v: string | undefined, what: string) => v?.trim() || fail(`This needs ${what}.`)
const PAUSE_TARGET = /^(all|builders|reviews|merges|deploys|planning|planning project [\w-]+|coach|scout|notify|project [\w-]+|ticket #?\d+)$/i
const FOR = /^\d{1,3}[mhd]$/
/** "pause all for 2h" from the structured target and for; the same words the CLI takes. */
export function pauseWords(op: "pause" | "resume" | "status", target?: string, forHow?: string): string {
  if (op === "status") return "pause status"
  if (target !== undefined && !PAUSE_TARGET.test(target.trim()))
    fail(`Unknown pause target "${target}". Use all, builders, reviews, merges, deploys, planning, planning project <name>, coach, notify, project <name> or ticket <id>.`)
  if (forHow !== undefined && !FOR.test(forHow)) fail('"for" must look like 30m, 2h or 1d.')
  if (forHow && op === "resume") fail("Resume does not take a time.")
  return `${op} ${target?.trim() ?? ""}${forHow ? ` for ${forHow}` : ""}`.replace(/\s+/g, " ").trim()
}
/** Does this pause call kill running builds? `pause all` does, so it is asked first like a destructive tool. */
export const pausesAll = (op: string, target?: string) => op === "pause" && /^all$/i.test(target?.trim() ?? "")
/** Does this resume let held merges or deploys run (queued deploys go out in the same call)? Asked first, like a deploy. */
export const resumesHeld = (op: string, target?: string) => op === "resume" && /^(all|merges|deploys|project [\w-]+)$/i.test(target?.trim() ?? "")

/** A card in the owner's inbox; nothing was done yet. */
async function needsTap(d: Pick<Deps, "inbox">, card: string, buttons: Buttons, key: string): Promise<Out> {
  await d.inbox(card, buttons, key)
  return { text: "Sent to your inbox for a tap. Nothing was done yet.", pending: true }
}
/** An agent's answer or hint: kept in kv under a random key, shown on the card, and written into the ticket only by the owner's tap (`agentwords <key>`). */
async function agentWords(db: DB, d: Pick<Deps, "inbox">, id: number, kind: "answer" | "hint", words: string | undefined): Promise<Out> {
  const t = openTicket(db, id),
    w = wordsOf(words),
    key = randomBytes(6).toString("hex")
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`agentwords:${key}`, JSON.stringify({ id, kind, text: w }))
  return needsTap(
    d,
    `Needs you: ${kind} for ${ticketRef(t.title, t.project, id)}\nClaude suggested this through MCP: "${short(w)}"\nTap Add it to put it on the ticket. Until then nothing changes.`,
    [{ text: "✅ Add it", data: `agentwords ${key}` }],
    `mcp:${kind}:${id}:${key}`,
  )
}
/** The owner's tap on that card. */
export function applyAgentWords(db: DB, key: string): string {
  const row = db.prepare("SELECT v FROM kv WHERE k=?").get(`agentwords:${key}`) as { v: string } | undefined
  if (!row) return "That note was already added or is gone."
  db.prepare("DELETE FROM kv WHERE k=?").run(`agentwords:${key}`)
  const w = JSON.parse(row.v) as { id: number; kind: "answer" | "hint"; text: string }
  addOwnerWords(db, w.id, w.kind, w.text)
  return `Added the ${w.kind} to #${w.id}; the next build reads it.`
}

/** An agent's edit of a ticket: the new text waits in kv and the owner's tap (`agentedit <key>`) writes it, like an agent's hint. */
async function agentEdit(db: DB, d: Pick<Deps, "inbox">, id: number, e: { title?: string; done_when?: string }): Promise<Out> {
  const t = openTicket(db, id),
    key = randomBytes(6).toString("hex")
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`agentedit:${key}`, JSON.stringify({ id, ...e }))
  return needsTap(
    d,
    `Needs you: edit ${ticketRef(t.title, t.project, id)}\nClaude wrote over MCP:${e.title !== undefined ? `\ntitle: "${clip(e.title, 300)}"` : ""}${e.done_when !== undefined ? `\ndone when: "${clip(e.done_when, 600)}"` : ""}\nIt goes into the ticket only when you tap.`,
    [{ text: "✅ Apply edit", data: `agentedit ${key}` }],
    `mcp:edit:${id}:${key}`,
  )
}
/** The owner's tap on that card. */
export function applyAgentEdit(db: DB, key: string): string {
  const row = db.prepare("SELECT v FROM kv WHERE k=?").get(`agentedit:${key}`) as { v: string } | undefined
  if (!row) return "That edit was already applied or is gone."
  db.prepare("DELETE FROM kv WHERE k=?").run(`agentedit:${key}`)
  const { id, ...e } = JSON.parse(row.v) as { id: number; title?: string; done_when?: string }
  return editTicketText(db, id, e)
}

const A = (name: string, cli: string, tool: string, op: string, cls: Cls, run: Action["run"]): Action => ({ name, cli, mcp: { tool, op }, cls, run })
const text = (t: string): Out => ({ text: t })
const pausesRun: Action["run"] = async (db, a, d) => text(await d.pause(db, "pause status"))

// ---- CLI commands with no function of their own: MCP runs the CLI (argument array) ---------------------------------------------

/** What the call gives the command, in the CLI's own order: id, project, days, size, then the extra words. */
const viaArgv = (a: Args) => [a.id, a.project, a.days, a.size, ...(a.args ?? [])].filter((x) => x !== undefined && x !== "").map(String)
/** The whole command the tap runs: `dobby <cli>`, then every word on its own quoted line, never clipped, so what the owner approves is what runs. */
const VIA_CARD_MAX = 1800 // under the chat cards' own cut (Slack 2900, Telegram 4000), room left for the question around it
const viaLine = (act: Action, a: Args) => {
  const line = [`dobby ${act.cli}`, ...viaArgv(a).map((w) => `  ${JSON.stringify(w)}`)].join("\n")
  if (line.length > VIA_CARD_MAX) fail(`That command is ${line.length} characters, more than the ${VIA_CARD_MAX} the owner's card can show whole, so it is not sent. Use fewer or shorter words.`)
  return line
}
/** The help row's description of a command, for the owner's question. */
const rowDesc = (cli: string) => {
  const r = commandHelp(cli)
  return r.startsWith("No help for") ? "" : clip(r.split("\n")[0].split(/ {2,}/).slice(1).join(" "), 160)
}
/** Keep the command's words under a key the inbox button carries (same call, same key: no pile of rows). */
function stashCmd(db: DB, act: Action, a: Args): string {
  const argv = viaArgv(a),
    key = createHash("sha256")
      .update(JSON.stringify([act.name, argv]))
      .digest("hex")
      .slice(0, 12)
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`agentcmd:${key}`, JSON.stringify({ name: act.name, argv }))
  return key
}
async function runVia(act: Action, argv: string[], d: Pick<Deps, "cli">): Promise<Out> {
  const r = await d.cli([act.cli, ...argv], { background: act.via?.bg })
  if (!r.ok && (act.cls !== "read" || !r.out)) fail(r.out || `dobby ${act.cli} failed.`, "COMMAND_FAILED") // a read that exits 1 with its report (doctor) still answers
  return text(r.out || `dobby ${act.cli}: done`)
}
/** The owner's tap on an agent's command card: the words as stored, run through the CLI. */
export async function applyAgentCmd(db: DB, key: string, d: Pick<Deps, "cli"> = real): Promise<string> {
  const row = db.prepare("SELECT v FROM kv WHERE k=?").get(`agentcmd:${key}`) as { v: string } | undefined
  if (!row) return "That command was already run or is gone."
  db.prepare("DELETE FROM kv WHERE k=?").run(`agentcmd:${key}`)
  const { name, argv } = JSON.parse(row.v) as { name: string; argv: string[] }
  const act = actions.find((x) => x.name === name && x.via && x.cls !== "read")
  if (!act || !Array.isArray(argv) || argv.some((x) => typeof x !== "string")) return "That is not a command Dobby can run for you."
  return (await runVia(act, argv, d)).text
}
const viaRun =
  (act: Action): Action["run"] =>
  async (db, a, d) => {
    const argv = viaArgv(a)
    if (act.cls === "read") {
      if (act.via?.ok && !act.via.ok(argv)) fail(`\`${argv.join(" ")}\` changes things or is not a read: ${act.via.twin}.`)
      return runVia(act, argv, d)
    }
    // dobby_decide has asked the owner already (or sent its own card); the other tools never run a change an agent asked for until the owner taps
    if (a.agent && act.mcp.tool !== "dobby_decide") {
      const line = viaLine(act, a),
        key = stashCmd(db, act, a)
      await d.inbox(`Needs you: run ${line}\nClaude asked over MCP; it runs only when you tap.`, [{ text: `✅ Run dobby ${act.cli}`, data: `agentcmd ${key}` }], `mcp:${act.name}:${key}`)
      return { text: `Sent to your inbox for a tap: ${line} starts only when you tap.`, pending: true }
    }
    return runVia(act, argv, d)
  }
/** A read view or a change op that runs the command of the same name. `ok` and `twin` guard a read whose command also changes things. */
const V = (cli: string, tool: string, cls: Cls, via: Via = {}, o: { name?: string; also?: string[] } = {}): Action => {
  const name = o.name ?? cli,
    act: Action = { name, cli, mcp: { tool, op: name }, cls, via, also: o.also, yes: cls !== "read", run: () => text("") }
  return Object.assign(act, { run: viaRun(act) })
}
/** A command that only makes sense in a terminal: MCP answers with the reason, as a tool error. */
const T = (cli: string, reason: string, also?: string[]): Action => ({
  name: cli,
  cli,
  mcp: { tool: "dobby_read", op: cli },
  cls: "read",
  terminal: reason,
  also,
  run: () => fail(`\`dobby ${cli}\` runs only in a terminal: ${reason}. Run it there.`, "TERMINAL_ONLY"),
})
const VERSION = () => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version

export const actions: Action[] = [
  A("status", "status", "dobby_read", "status", "read", (db, a) => {
    if (a.project) {
      // one project: an unknown name lists the known ones (tickets seen so far plus project files)
      const known = [
        ...new Set([
          ...(db.prepare("SELECT DISTINCT project FROM tickets").all() as { project: string }[]).map((r) => r.project),
          ...(() => {
            try {
              return Object.keys(loadProjects())
            } catch {
              return []
            }
          })(),
        ]),
      ].sort()
      if (!known.includes(a.project)) fail(`No project "${a.project}". Known projects: ${known.join(", ") || "none yet"}.`, "NOT_FOUND")
    }
    const pr = a.project || undefined
    // ticket states, inbox and pauses: what a watcher waits for (`since`: see statusSince)
    const token = `s-${createHash("sha1")
      .update(
        JSON.stringify([
          db.prepare(`SELECT id, status FROM tickets${pr ? " WHERE project=?" : ""} ORDER BY id`).all(...(pr ? [pr] : [])),
          inboxState(db, Date.now()),
          pauseList(db, Date.now(), pr).map((x) => x.text),
        ]),
      )
      .digest("hex")
      .slice(0, 10)}`
    return text(statusSince(db, () => statusText(db, Date.now(), limitsNow(db), pr, a.detail === "full"), token, a.since || undefined, pr))
  }),
  A("inbox", "inbox", "dobby_read", "inbox", "read", (db, a) => text(inboxText(db, Date.now(), a.detail === "full"))),
  A("parked", "parked", "dobby_read", "parked", "read", (db) => text(parkedText(db))),
  A("limits", "limits", "dobby_read", "limits", "read", (db) => text(limitsText(limitsNow(db)))),
  A("list", "list", "dobby_read", "list", "read", (db, a) => listPage(db, a.cursor, a.detail === "full")),
  A("show", "show", "dobby_read", "show", "read", async (db, a) => text(await showText(db, need(a.id), a.detail ?? "short"))),
  A("job", "show", "dobby_read", "job", "read", async (db, a) => text(await jobText(db, need(a.id)))),
  A("cost", "cost", "dobby_read", "cost", "read", (db, a) => text(getTicket(db, need(a.id)) ? costText(db, a.id!) : `no ticket #${a.id}`)),
  A("scoreboard", "scoreboard", "dobby_read", "scoreboard", "read", (db, a) =>
    text(
      [
        scoreboardText(scoreboard(db, a.days || 7), `Last ${a.days || 7} days`),
        accuracyText(accuracy(db, Date.now(), settingsFor().ignoredAfterDays)),
        testGuardText(db, a.days || 7),
        mergedOnFailLine(db, a.days || 7),
      ]
        .filter(Boolean)
        .join("\n\n"),
    ),
  ),
  A("reviewers", "reviewers", "dobby_read", "reviewers", "read", (db, a) => text(reviewersText(db, a.days || 30, a.detail === "full" ? "full" : "short"))),
  A("gates", "gates", "dobby_read", "gates", "read", (db, a) => text(gatesText(db, a.days || 14, (p) => gatesFor(loadProjects()[p]?.gates), a.project || undefined))),
  A("guard-report", "guard-report", "dobby_read", "guard-report", "read", (db, a) => text(guardReportText(db, a.days || 7))),
  A("receipt", "receipt", "dobby_read", "receipt", "read", (db, a) => text(receiptText(db, a.days || 7))),
  A("pauses", "pause", "dobby_read", "pauses", "read", pausesRun),
  // Usage reports, no model call (src/usage-drain.ts, src/usage-overspend.ts): `dobby usage --drain` and `--overspend` print the same text.
  A("drain", "usage", "dobby_read", "drain", "read", async (db, a) => text(await drain(db, a.days || undefined))),
  A("overspend", "usage", "dobby_read", "overspend", "read", (db, a) => text(overspend(db, a.days || undefined))),
  // The owner's usage-stats report from the Worker (src/stats.ts). Needs DOBBY_STATS_REPORT_TOKEN in the environment of the process that runs it.
  A("stats-report", "stats", "dobby_read", "stats-report", "read", async (_db, a) => text(await reportText(a.days || 30))),
  A("docs-list", "docs", "dobby_docs", "list", "read", () => text(docsCommand().out)),
  A("docs-read", "docs", "dobby_docs", "read", "read", (_db, a) => {
    const r = docsCommand(req(a.topic, "topic (a page name)"))
    if (r.code) fail(`No docs page "${a.topic}". Pages:\n${r.out}`, "NOT_FOUND")
    return text(r.out)
  }),
  A("docs-search", "docs", "dobby_docs", "search", "read", (_db, a) => text(docsSearch(req(a.query, "query")))),
  A("add", "add", "dobby_ticket", "add", "write", async (db, a) => {
    const out = await addTicketText(
      db,
      { project: req(a.project, "project"), title: req(a.title, "title"), done_when: a.done_when, size: a.size, priority: a.priority, depends_on: a.depends_on },
      a.agent ? "mcp" : process.env.DOBBY_ROLE,
    )
    return text(a.agent ? `${out}\nFiled by an agent over MCP: it waits in the backlog until you queue it (dobby queue <id>, or the Queue button). It never starts on its own.` : out)
  }),
  A("queue", "queue", "dobby_ticket", "queue", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent && agentFiled(db, id)) {
      // an agent-filed ticket starts only on the owner's own queue
      await d.inbox(
        `Needs you: queue #${id} "${short(getTicket(db, id)?.title ?? "")}"\nClaude filed this ticket through MCP. It will not start until you tap Queue.`,
        [{ text: "▶️ Queue", data: `queue ${id}` }],
        `mcp:queue:${id}`,
      )
      return { text: "Sent to your inbox for a tap: an agent-filed ticket starts only when you queue it.", pending: true }
    }
    return text(queueText(db, id))
  }),
  // An agent never puts words into a ticket on its own: they wait in the owner's inbox (the words are shown) and go in only on the tap.
  A("answer", "answer", "dobby_ticket", "answer", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent) return agentWords(db, d, id, "answer", a.text)
    addOwnerWords(db, id, "answer", a.text)
    return text(`Recorded on #${id}. ${queueText(db, id)}`)
  }),
  A("hint", "hint", "dobby_ticket", "hint", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent) return agentWords(db, d, id, "hint", a.text)
    addOwnerWords(db, id, "hint", a.text)
    return text(`Recorded on #${id}; the next build reads it.`)
  }),
  A("edit", "edit", "dobby_ticket", "edit", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent && a.depends_on !== undefined) fail("An agent cannot change what a ticket waits on; the owner runs dobby edit <id> --after <ids|none>.")
    return a.agent ? agentEdit(db, d, id, { title: a.title, done_when: a.done_when }) : text(editTicketText(db, id, { title: a.title, done_when: a.done_when, after: a.depends_on }))
  }),
  // Bring a parked item back: its wait starts again (updated_at), so it shows in the inbox until it has waited inbox.staleDays once more. Nothing else changes.
  A("unpark", "unpark", "dobby_ticket", "unpark", "write", (db, a) => {
    const t = openTicket(db, need(a.id))
    db.prepare("UPDATE tickets SET updated_at=? WHERE id=?").run(new Date().toISOString(), t.id)
    return text("Brought back to your inbox")
  }),
  A("take-over", "takeover", "dobby_ticket", "take-over", "write", async (db, a, d) => text(await takeOverText(db, need(a.id), d))),
  // the over-budget card: more budget spends more of the owner's week, so an agent only asks; splitting spends nothing yet
  A("budget-more", "budgetmore", "dobby_ticket", "budget-more", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent)
      return needsTap(
        d,
        `Needs you: 50% more budget for #${id} "${short(openTicket(db, id).title)}"\nClaude asked for this through MCP. The ticket picks up again only when you tap Give it 50% more.`,
        [{ text: "➕ Give it 50% more", data: `budgetmore ${id}` }],
        `mcp:budgetmore:${id}`,
      )
    return text(budgetMoreText(db, id))
  }),
  A("split-rest", "splitrest", "dobby_ticket", "split-rest", "write", (db, a) => text(splitRestText(db, need(a.id)))),
  A("allow-round", "allowround", "dobby_ticket", "allow-round", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent)
      return needsTap(
        d,
        `Needs you: one more fix round on #${id} "${short(openTicket(db, id).title)}"\nClaude asked over MCP; a fix build starts only when you tap.`,
        [{ text: "🛠 One more round", data: `allowround ${id}` }],
        `mcp:allowround:${id}`,
      )
    return text(await allowRoundText(db, id, d))
  }),
  // A review finding's three taps. Apply files a fix ticket on the PR's branch (nothing is pushed or merged); dismiss and rule only store a learning for the repo.
  A("apply-finding", "applyfinding", "dobby_ticket", "apply-finding", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent)
      return needsTap(
        d,
        `Needs you: apply review finding #${id}\nClaude asked over MCP; a fix ticket on the PR's branch starts only when you tap.`,
        [{ text: "🛠 Apply it", data: `applyfinding ${id}` }],
        `mcp:applyfinding:${id}`,
      )
    return text(await d.applyFinding(db, id))
  }),
  A("dismiss-finding", "dismissfinding", "dobby_ticket", "dismiss-finding", "write", async (db, a, d) => {
    // a dismissal proposes a repo rule: the card's one tap saves it
    const id = need(a.id),
      t = dismissFinding(db, id),
      f = findingById(db, id)
    if (f?.state === "dismissed" && t.startsWith("Dismissed"))
      await d.inbox(`🟡 Dismissed ${f.path}:${f.line} in ${f.repo}. Save a rule for the repo?\n"${proposeRule(f.problem)}"`, [{ text: "✅ Save rule", data: `findingrule ${id}` }], `findingrule:${id}`)
    return text(t)
  }),
  A("rule-from-finding", "findingrule", "dobby_ticket", "rule-from-finding", "write", (db, a) => text(ruleFromFinding(db, need(a.id), a.text))),
  A("unqueue", "unqueue", "dobby_ticket", "unqueue", "write", (db, a) => text(unqueueText(db, need(a.id)))),
  A("done", "done", "dobby_ticket", "done", "write", async (db, a) =>
    text(
      a.agent && !a.text
        ? fail("An agent marks a ticket done only with the merged PR that holds its work (text: the PR link or owner/repo#n); otherwise ask the owner to run dobby done.")
        : await doneText(db, need(a.id), a.text),
    ),
  ), // a merged PR is checked evidence; without one only the owner decides
  A("reorder", "reorder", "dobby_ticket", "reorder", "write", (db, a) => text(reorderText(db, need(a.id), a.before))),
  A("goal", "goal", "dobby_ticket", "goal", "write", (db, a) => text(goalText(db, a.goal ?? 0, [need(a.id)]))),
  // An idea becomes a ticket only on the owner's word: over MCP it goes to the owner's inbox, like queueing an agent-filed ticket.
  A("idea-ticket", "ideaticket", "dobby_ticket", "make-ticket", "write", async (db, a, d) => {
    const id = need(a.id)
    if (a.agent) {
      await d.inbox(`Needs you: make idea #${id} a ticket\nClaude asked over MCP; it starts only when you say so.`, [{ text: "✅ Make it a ticket", data: `buildidea ${id}` }], `mcp:idea:${id}`)
      return { text: "Sent to your inbox for a tap: an idea becomes a ticket only on your word.", pending: true }
    }
    return text(ideaToTicket(db, id))
  }),
  A("idea-drop", "ideadrop", "dobby_ticket", "dismiss-idea", "write", (db, a) => {
    const id = need(a.id)
    return text(db.prepare("SELECT 1 FROM ideas WHERE id=?").get(id) ? dropIdea(db, id, ["new", "proposed"]) : `no idea #${id}`)
  }),
  // `dobby feedback`: the MCP server asks the owner before anything posts (src/mcp.ts); a call that gets here only drafts.
  A("feedback", "feedback", "dobby_ticket", "feedback", "write", async (db, a) => {
    const F = await import("./feedback.ts")
    if (!F.settings().enabled) return text("Feedback is off (feedback.enabled). Nothing sent.")
    if (!a.text?.trim()) fail("feedback needs text: the user's own words.")
    return text(`${F.draftText(await F.buildDraft(db, a.args?.includes("--bug") ? "bug" : "idea", a.text!))}\n\nNothing sent.`)
  }),
  A("pause", "pause", "dobby_pause", "pause", "write", async (db, a, d) => text((await d.pause(db, pauseWords("pause", a.target, a.for))) ?? "")),
  A("resume", "resume", "dobby_pause", "resume", "write", async (db, a, d) => text((await d.pause(db, pauseWords("resume", a.target))) ?? "")),
  A("pause-status", "pause", "dobby_pause", "status", "read", pausesRun),
  // `dobby config set <key> <value>`: one setting in the private config file, checked against the config schema. An agent over MCP may change pacing-type settings only.
  A("config-set", "config", "dobby_pause", "config-set", "write", (_db, a) => {
    try {
      return text(configSetText({ key: a.key ?? "", value: a.value, unset: a.unset }, { agent: a.agent }))
    } catch (e) {
      if (e instanceof ConfigError) fail(e.message)
      throw e
    }
  }),
  A("approve", "approve", "dobby_decide", "approve", "destructive", async (db, a, d) => text(await d.answer(db, need(a.id), "approve"))),
  A("decline", "decline", "dobby_decide", "decline", "destructive", async (db, a, d) => text(await d.answer(db, need(a.id), "decline"))),
  A("cancel", "cancel", "dobby_decide", "cancel", "destructive", (db, a, d) => text(d.cancel(db, need(a.id)))),
  A("retry", "retry", "dobby_decide", "retry", "destructive", async (db, a, d) => text(await retryTicket(db, need(a.id), d))),
  // An owner merge of a waiting PR: a ticket at its gate is approved (the ship step merges it); otherwise its PR is landed by ownerLand, with every refusal that has.
  A("merge", "merge", "dobby_decide", "merge", "destructive", async (db, a, d) => {
    const id = need(a.id),
      t = getTicket(db, id)
    if (!t) return text(`no ticket #${id}`)
    if ((await compileTicketGraph(db).getState(thread(id))).next.includes("gate")) return text(await d.answer(db, id, "approve"))
    const pr = prOf(t)
    return text(pr ? await d.land(db, pr[1], Number(pr[2])) : `#${id} has no pull request to merge (status ${t.status}).`)
  }),
  // The Deploy tap, tapped by the owner: a migration that changes data is never run from here (that takes the owner's Migrate & deploy tap).
  A("deploy", "deploy", "dobby_decide", "deploy", "destructive", async (db, a, d) => text(await d.deploy(db, req(a.project, "project")))),
  // The owner confirms a newly joined project's goal and rules (dobby init <project> left it `confirmed: false`); its tickets are built only after this.
  A("confirm", "confirm", "dobby_decide", "confirm", "destructive", (_db, a) => text(confirmProject(req(a.project, "project")))),

  // ---- the rest of the CLI, so every command has an MCP form (tests/commands.test.ts fails when one has none) ----
  // In the terminal only: the reason comes back as a tool error.
  T("listen", "it keeps running and holds the chat connection"),
  T("start", "it runs until you press Ctrl-C"),
  T("dashboard", "it starts a web server that keeps running"),
  T("mcp", "it is this MCP server"),
  T("init", "it asks you questions one by one; use init --yes", ["setup"]),
  T("secrets", "it asks for the value hidden, so it is never in a tool call"),
  T("telemetry-serve", "it runs a receiver that stays up until you stop it"),
  T("do", "it is the listener's runner for button taps"),
  // Reads: the CLI's own words, run as a child. A command that also changes things refuses those words here and has a change op beside it.
  A("help", "help", "dobby_read", "help", "read", (_db, a) => text(helpText(a.args?.includes("--all") ?? false))),
  A("version", "--version", "dobby_read", "version", "read", () => text(VERSION())),
  V("policy", "dobby_read", "read"),
  V("safety", "dobby_read", "read"),
  V("trace", "dobby_read", "read", { ok: (a) => !a.some((x) => x.startsWith("-")), twin: "--follow streams until the ticket ends; use dobby trace in a terminal" }),
  V("graph", "dobby_read", "read"),
  V("usage", "dobby_read", "read"),
  V("ideas", "dobby_read", "read"),
  V("capacity", "dobby_read", "read"),
  V("brief", "dobby_read", "read"),
  V("sizes", "dobby_read", "read"),
  V("providers", "dobby_read", "read"),
  V("update", "dobby_read", "read", {
    ok: (a) => a.length === 0 || (a.length === 1 && a[0] === "defaults"),
    twin: "the owner says yes in a terminal (dobby update yes, dobby update defaults accept)",
  }),
  V("doctor", "dobby_read", "read"),
  V("verify-board", "dobby_read", "read"),
  V("config", "dobby_read", "read", { ok: (a) => a.length === 0 || (a.length === 1 && ["show", "check", "path"].includes(a[0])), twin: "use dobby_pause op config-set" }),
  V("goals", "dobby_read", "read", { ok: (a) => a.length === 0 || (a.length === 1 && !["import", "relink"].includes(a[0])), twin: "use dobby_decide op goals-import" }),
  V("rules", "dobby_read", "read", { ok: (a) => a.length === 1, twin: "use dobby_decide op rules-rm" }),
  V("role", "dobby_read", "read", { ok: (a) => ["show", "list"].includes(a[0]) && a.length <= 2, twin: "use dobby_decide op role-set" }),
  V("tools", "dobby_read", "read", { ok: (a) => a.length === 0, twin: "use dobby_pause op tools-set" }),
  V("api", "dobby_read", "read", { ok: (a) => a.length === 0 || (a.length === 1 && a[0] === "status"), twin: "use dobby_pause op api-set" }),
  V("experiment", "dobby_read", "read", { ok: (a) => a.length === 0 || (a.length === 1 && a[0] === "list") || (a[0] === "report" && a.length <= 2), twin: "use dobby_decide op experiment-set" }),
  // Ticket edits.
  V("depend", "dobby_ticket", "write"),
  V("size", "dobby_ticket", "write"),
  V("idea", "dobby_ticket", "write"),
  V("touch", "dobby_ticket", "write"),
  V("ask", "dobby_ticket", "write"),
  // Settings and background upkeep.
  V("api", "dobby_pause", "write", {}, { name: "api-set" }),
  V("tools", "dobby_pause", "write", {}, { name: "tools-set" }),
  V("stats", "dobby_pause", "write", {}, { name: "stats-set" }),
  V("usage-sample", "dobby_pause", "write"),
  V("usage-log", "dobby_pause", "write"),
  V("health", "dobby_pause", "write"),
  V("graphify", "dobby_pause", "write", { bg: true }),
  // Anything that builds, spends the plan, posts, installs or changes the owner's setup: the owner agrees first.
  V("run", "dobby_decide", "destructive", { bg: true }),
  V("tick", "dobby_decide", "destructive", { bg: true }),
  V("coach", "dobby_decide", "destructive", { bg: true }, { also: ["scout"] }),
  V("pm", "dobby_decide", "destructive", { bg: true }, { also: ["strategize"] }),
  V("lead", "dobby_decide", "destructive", { bg: true }),
  V("cos", "dobby_decide", "destructive", { bg: true }),
  V("onboard", "dobby_decide", "destructive", { bg: true }),
  V("dedupe", "dobby_decide", "destructive", { bg: true }),
  V("company", "dobby_decide", "destructive", { bg: true }),
  V("featuremap", "dobby_decide", "destructive"),
  V("eval", "dobby_decide", "destructive", { bg: true }),
  V("eval-review", "dobby_decide", "destructive", { bg: true }),
  V("verify-skill", "dobby_decide", "destructive"),
  V("review", "dobby_decide", "destructive", { bg: true }),
  V("review-scan", "dobby_decide", "destructive", { bg: true }),
  V("review-instant", "dobby_decide", "destructive", { bg: true }),
  V("jobs", "dobby_decide", "destructive"),
  V("service", "dobby_decide", "destructive"),
  V("uninstall", "dobby_decide", "destructive"),
  V("migrate", "dobby_decide", "destructive"),
  V("discord", "dobby_decide", "destructive"),
  V("slack", "dobby_decide", "destructive"),
  V("telegram", "dobby_decide", "destructive"),
  V("timelapse", "dobby_decide", "destructive", { bg: true }),
  V("experiment", "dobby_decide", "destructive", {}, { name: "experiment-set" }),
  V("role", "dobby_decide", "destructive", {}, { name: "role-set" }),
  V("goals", "dobby_decide", "destructive", {}, { name: "goals-import" }),
  V("rules", "dobby_decide", "destructive", {}, { name: "rules-rm" }),
]

/** Does this command need the owner's yes: yes in their client, or a tap on an inbox card? The CLI itself is the owner, so this is the MCP side only. */
const TAPS = new Set(["queue", "answer", "hint", "edit", "budget-more", "allow-round", "apply-finding", "idea-ticket", "feedback", "pause", "resume"])
export const needsYes = (a: Action) => a.yes ?? (a.cls === "destructive" || TAPS.has(a.name))
/** One row per CLI command, in the order of `dobby help --all`: where MCP reaches it and whether it needs the owner's yes. docs/manual/mcp.md prints this. */
export function commandTable(): { cli: string; also: string[]; mcp: string; yes: boolean }[] {
  const by = new Map<string, Action[]>()
  for (const a of actions) by.set(a.cli, [...(by.get(a.cli) ?? []), a])
  const at = (cli: string) => {
    const i = HELP.findIndex((l) => rowHeads(l).includes(cli))
    return i < 0 ? HELP.length : i
  }
  return [...by]
    .sort((x, y) => at(x[0]) - at(y[0]))
    .map(([cli, as]) => {
      const t = as.find((x) => x.terminal)
      const mcp = t
        ? `Terminal only: ${t.terminal}`
        : [...new Set(as.map((x) => x.mcp.tool))]
            .map(
              (tool) =>
                `\`${tool}\` ${tool === "dobby_read" ? "view" : "op"} ${as
                  .filter((x) => x.mcp.tool === tool)
                  .map((x) => `\`${x.mcp.op}\``)
                  .join(", ")}`,
            )
            .join("; ")
      return { cli, also: [...new Set(as.flatMap((x) => x.also ?? []))], mcp, yes: as.some(needsYes) }
    })
}

export const real: Deps = {
  answer: answerTicket,
  cancel: (db, id) => cancelTicket(db, id),
  land: (db, repo, pr) => ownerLand(db, reviewDeps, repo, pr, true), // the owner's own Merge: the every-merge floor is theirs to waive
  rebase: (db, p, slug, x) => rebaseOne(db, reviewDeps, p, slug, x),
  deploy: (db, project) => deployProject(db, project, { tapped: true }),
  pause: async (db, t) => (await pauseText(db, t)) ?? "Not a pause command.",
  fix: (db, repo, pr, force) => fixCommand(db, reviewDeps, repo, pr, undefined, undefined, force),
  applyFinding: (db, id) => applyFinding(db, id, reviewDeps),
  inbox: (t, buttons, key, o) => notify(t, fetch, buttons, { kind: "approval", key }, o?.plain ? asIs : undefined),
  projects: loadProjects,
  git: (args, cwd) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "",
  cli: async (args, o) => {
    if (o?.background) {
      // a build or a review can run for an hour: start it, say where its output goes, do not hold the call
      mkdirSync(DATA, { recursive: true })
      const log = `${DATA}/mcp-jobs.log`,
        fd = openSync(log, "a")
      try {
        spawn(`${ROOT}bin/dobby`, args, { detached: true, stdio: ["ignore", fd, fd] }).unref()
      } finally {
        closeSync(fd)
      }
      return { ok: true, out: `Started dobby ${args.join(" ")} in the background. Its output goes to ${log}; dobby_read view status shows what it changed.` }
    }
    const r = await runAsync(`${ROOT}bin/dobby`, args, { all: true, timeoutMs: 120_000 })
    return { ok: r.ok, out: r.timedOut ? `${r.out.trim()}\n[stopped after 2 minutes]`.trim() : r.out.trim() }
  },
}

const USED: Record<string, string> = { "config-set": "config_set", deploy: "deploy_tap", receipt: "week_report", scoreboard: "week_report" }

/** Run one action by name; `redact` over the text (a ticket note or a log line may hold a token). */
export async function runAction(db: DB, name: string, a: Args = {}, d: Deps = real): Promise<Out> {
  const act = actions.find((x) => x.name === name) ?? fail(`unknown action ${name}`)
  const o = await act.run(db, a, d)
  if (name === "retry" && !REFUSED.test(o.text.trim())) noteRetry(db, Number(a.id)) // a count and a ticket number kept locally, for the usage stats' retry fields
  noteUse(db, USED[name]) // a local note for the usage stats' feature list; it leaves the machine only if the owner turned usage stats on
  return { ...o, text: redact(o.text) }
}
