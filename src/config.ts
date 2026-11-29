// One config for everything owner-specific (projects/foreman.md, goal 2: configurable, not personal).
// Layers, later wins: built-in defaults (= the owner's values, so nothing changes for them) < dobby.config.json at the repo
// root (checked in, generic; may only TIGHTEN safety keys, like policy.json) < the private file (anything goes):
// DOBBY_CONFIG, else ~/.config/dobby/config.json on macOS/Linux, %APPDATA%\dobby\config.json on Windows.
// Paths keep their "~" (expand with expand()) so every default reads exactly like the literal it replaced.
// Under `node --test` the private file is read only when DOBBY_CONFIG names one (tests never see the owner's file).
import { fileURLToPath } from "node:url"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { z } from "zod"
import { EVERY_MERGE, PRESETS } from "./presets.ts"
import { providersConfigSchema } from "./providers/config.ts"
import { reviewConfigSchema } from "./reviewer/settings.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const overlay = new AsyncLocalStorage<Config>() // the config of one ticket's runs while an experiment arm is applied
const SIZE_NAME = /^[A-Za-z0-9_-]{1,12}$/
/** Claude plans, smallest first (pacing.plan). */
const PLANS = ["pro", "max5x", "max20x", "ultra"] as const
// API-$ per 1% of the week, by plan: Max 20x measured at ~$26 (Oct 2026); Pro is 1/20 of it and Max 5x 1/4. Ultra has no published ratio, so it is
// read as Max 20x until measured: a lower $-per-% makes every % estimate err high, never low.
const PLAN_USD_PER_WEEK_PCT: Record<(typeof PLANS)[number], number> = { pro: 1.3, max5x: 6.5, max20x: 26, ultra: 26 }
/** API-$ per 1% of the week before Dobby has measured it: ticketBudget.usdPerWeekPoint when set, else the plan's (pacing.plan, default pro, the smallest). */
export const planUsdPerWeekPct = (c: Pick<Config, "pacing" | "ticketBudget"> = config()) => c.ticketBudget?.usdPerWeekPoint ?? PLAN_USD_PER_WEEK_PCT[c.pacing?.plan ?? "pro"]
const gateMode = z.enum(["off", "observe", "enforce"])
/** `gates.*` (src/gates.ts holds the defaults). Each gate: off = not run, observe = run and record "would have blocked", never block; enforce = block. */
export const gatesSchema = z.object({
  rerunNewTests: z.boolean(), // a failing test the PR adds gets the idle re-run too and can be excused as flaky (false = never; true = the old behaviour)
  rerunOldTests: z.number().int().min(0).max(3), // idle re-runs of a failing test that already exists before it counts as broken (0 = none)
  allowSkipFix: z.boolean(), // the broken-on-base fix ticket may say "or are skipped" (true = the old text)
  flakeTicketAfter: z.number().int().min(0), // a fix ticket once the same old test was excused as flaky this many times (0 = never)
  verifiedStamp: z.enum(["off", "pr", "pr+commit"]), // the "Verified-by:" line in the PR body (pr) and the merge commit too (pr+commit)
  testGuard: gateMode, // weakened test lines go to the reviewer (needs review.testGuard)
  testGuardBuild: gateMode, // the same weakened-test lines, checked on the builder's diff once verify passes; observe records, enforce sends it back to the builder once
  checkEdits: gateMode, // out-of-scope edits the Tester names are reverted without a rebuild
  coverage: gateMode, // a coverage finding is posted and can block (needs review.coverage)
  proof: gateMode, // findings need a proving test (review.proof mark or drop = enforce); observe records findings posted without one
  doneWhen: gateMode, // a done-when requirement the ticket check marks missed fails the review (needs review.ticketCheck)
  app: gateMode, // the app does not start or answer after the tests pass (needs appStart); observe records it, enforce sends it back to the builder
  flows: gateMode, // a click-through flow in flowsDir fails with the app running (needs appStart); observe records it, enforce sends it back to the builder
  externalCheck: gateMode, // the project's own check command (externalCheck) fails after the tests pass (needs externalCheck); observe records it, enforce sends it back to the builder
  verify: gateMode, // a build that skipped the verify skill (builderVerify on, a skill in the repo) or ended with Verify: fail; observe records it, enforce sends it back to the builder (after escapeAfterBlocks blocks a Gate-escape line passes it, stamped excused)
  traceMisses: gateMode, // a bug ticket that points at a reviewed PR (review.traceMisses on = enforce); observe records it with no card
  requireCheck: gateMode, // GitHub holds merges for Dobby's review (review.requireCheck on = enforce); observe records a repo without that rule once a day
  needsPerson: gateMode, // before a first build: a ticket that needs a person or a missing tool (triage.needsPerson sets it for every project; a project's gates_needsPerson line wins); enforce sends it to you as a question
  promoteAfterRuns: z.number().int().min(1), // observed runs before the standup suggests promoting a gate to enforce
  promoteMaxFalseRate: z.number().min(0).max(100), // the highest false-alarm % at which it suggests that
  autoPromote: z.boolean(), // reserved: promotion is only suggested, never done on its own
  escapeAfterBlocks: z.number().int().min(1), // blocks of one gate on one ticket or PR after which a one-line reason lets the next try pass
  escapeGates: z.array(z.string()), // gates the escape hatch applies to
  sameBlockLimit: z.number().int().min(1), // the same gate blocking the same PR with the same reason this many times stops the fix rounds and asks the owner once (allow once or keep blocking)
  testRenameSimilarity: z.number().min(0).max(1), // testGuard: a removed test whose body is at least this share present elsewhere in the diff counts as renamed or moved, not deleted
})
/** The starting size list, shipped as a file (sizes.defaults.json) so no size is named in code. */
const defaultSizes = () => (JSON.parse(readFileSync(`${ROOT}sizes.defaults.json`, "utf8")) as { sizes: Config["sizes"] }).sizes
/** A new install's ticket budgets, in % of the week, by size tier (sizes[].budget): small 1, medium 3, large 8. An existing install's sizes are never touched. */
const STARTING_BUDGETS = { small: 1, medium: 3, large: 8 } as const
/** The starting sizes with a budget on each that has none: what setup writes for a new install, so the ticket budget is on from the start. */
export const startingSizes = () => defaultSizes().map((s) => ({ ...s, budget: s.budget ?? STARTING_BUDGETS[s.tier] }))
/** A new install's weekly cap (pacing.weekCap): half the week, the rest stays the user's. */
export const STARTING_WEEK_CAP = 95

/** One arm of an experiment (src/experiments.ts): what a ticket assigned to it changes. */
const armSchema = z.object({
  name: z.string().regex(/^[\w.-]{1,40}$/, "letters, digits, . _ - only"),
  set: z.record(z.string(), z.unknown()).optional(), // config key (dot path) -> value, applied to this ticket's runs only
  roles: z.record(z.string(), z.string()).optional(), // role name (builder, checker...) -> path of a role file used instead of the role's own
  prompt: z.record(z.string(), z.array(z.object({ find: z.string().min(1), replace: z.string() }))).optional(), // role name -> exact text in the role's prompt and what replaces it (a section swap)
})
/** `experiments[]`: an A/B test of a setting or a prompt over tickets. See experimentSchema's use below for what each field does. */
export const experimentSchema = z.object({
  name: z.string().regex(/^[\w-]{1,40}$/, "letters, digits, _ - only"),
  arms: z.array(armSchema).min(2).refine((a) => new Set(a.map((x) => x.name)).size === a.length, { message: "arm names must differ" }),
  scope: z.object({
    projects: z.array(z.string()), // only tickets of these projects
    sizes: z.array(z.string()), // only tickets of these sizes
    kinds: z.array(z.enum(["ticket", "fix"])), // ticket = ordinary work, fix = a fix pushed onto an open PR
    roles: z.array(z.string()), // `set` overrides reach only runs of these kinds (build, check, design, review...); role-file swaps name their own role
    percent: z.number().min(0).max(100), // share of the tickets in scope that take part (the rest run unchanged)
  }).partial().optional(),
  allowProtected: z.boolean().optional(), // lets `set` touch protected keys (sandbox, safety, secrets, merge rules); ignored in the checked-in dobby.config.json
  stopped: z.boolean().optional(), // no new assignments, and its tickets run unchanged
  stopMargin: z.number().min(0).max(100).optional(), // this experiment's own expStopMargin
  stopAfter: z.number().int().min(1).optional(), // this experiment's own expStopAfter
  ticketsPerArm: z.number().int().min(1).optional(), // once every running arm has this many tickets the experiment takes no new tickets and the owner gets its report (unset = no limit)
  // Extra numbers for `dobby experiment report`, per ticket: `sql` = one read-only SELECT with :ticket (the ticket id) returning one number; `command` = an argument list (no shell)
  // run with DOBBY_TICKET, DOBBY_EXPERIMENT and DOBBY_ARM set, printing one number. Either one, not both. `timeoutSec` stops a command (default 30). A command from a checked-in file is ignored.
  metrics: z.array(z.object({
    name: z.string().regex(/^[\w .%$()-]{1,40}$/, "letters, digits, space and . % $ ( ) _ - only"),
    sql: z.string().min(1).optional(),
    command: z.array(z.string()).min(1).optional(),
    timeoutSec: z.number().min(1).max(600).optional(),
  }).refine((m) => (m.sql === undefined) !== (m.command === undefined), { message: "give either sql or command" })).optional(),
  headline: z.string().optional(), // the built-in metric the dashboard card and the Monday summary line show (a name from `dobby experiment report`; default "cost")
  confidence: z.union([z.literal(0.8), z.literal(0.9), z.literal(0.95), z.literal(0.99)]).optional(), // the error range in `dobby experiment report`: 0.95 (default) = a range the true difference sits in 95 times out of 100
})
export type Experiment = z.infer<typeof experimentSchema>

const App = z.object({ label: z.string(), ideas: z.boolean() })
export const Schema = z.object({
  // timezone: the clock Dobby reads times and daily hours in; an IANA name like Asia/Kolkata (the default is this Mac's own).
  timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true } catch { return false } }, { message: "unknown time zone", params: { allowed: "IANA time zone like Asia/Kolkata" } }),
  timezoneLabel: z.string(), // shown after clock times ("14:03 IST")
  quietHours: z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(0).max(23) }), // notifications go out silent
  eveningPostHour: z.number().int().min(0).max(23), // the daily usage post in #system-status
  github: z.object({
    owner: z.string(), // the person whose @dobby PR chat is answered ("" = nobody)
    accounts: z.array(z.string()), // users/orgs whose repos get reviewed
    mergeMethod: z.enum(["squash", "merge", "rebase"]).optional(), // how Dobby merges a PR (default squash)
    deleteBranch: z.boolean().optional(), // delete the PR branch after Dobby merges it (default true)
    issueLabel: z.string().optional(), // an open issue with this label (usually dobby) becomes a ticket on the project whose repo it is in, once. Unset = off. Whoever put the label on decides the rules: the owner files a normal ticket; anyone else files an agent-filed one, which waits in the backlog until the owner queues it.
    mirrorPublic: z.boolean().optional(), // mirror tickets as issues on public repos too (default false: the backlog stays private until you say)
  }),
  // board.issues false: new tickets are not filed as GitHub issues (existing ones still sync status and close). `dobby add --no-issue` does it per ticket.
  board: z.object({ issues: z.boolean() }).partial().optional(),
  clientNames: z.array(z.string()), // real clients: tickets naming them are never agent work (policy rule client-name)
  clientProjects: z.array(z.string()), // the projects those client rules apply to
  clientWords: z.array(z.string()), // words that mean client work in those projects' tickets and file paths, besides "client" (a wedding studio: couple, rsvp, invite). Default none.
  publicWords: z.array(z.string()).optional(), // words the leak checks treat as public even though they are in your private words (an open-source project you also run with Dobby, your npm scope). Default none.
  frontDeskDenyMcp: z.array(z.string()), // MCP servers the front desk may never call (the owner's money, health or shopping apps)
  // other launchd jobs the hourly health check watches: label prefixes, and long-running ones (no pid = died)
  watchJobs: z.object({ prefixes: z.array(z.string()), daemons: z.array(z.string()) }).partial().optional(),
  paths: z.object({
    projects: z.string(), // where project clones live
    projectRoots: z.array(z.string()).optional(), // more folders that hold project clones; setup looks in these too (each must be inside your home folder)
    data: z.string(), // Dobby's data dir (DOBBY_DIR still wins)
    worktrees: z.string().optional(), // where ticket worktrees live; default /var/tmp/dobby-<user>/wt, outside the home folder so tools in a sandboxed step never walk into hidden credential files in ~
    memory: z.string(), // the owner's Claude Code memory folder (dobby company)
    usageCli: z.string(), // the claude-code-usage-limits reader; "" = the copy bundled in node_modules
    dashboardDist: z.string(), // the built dashboard app (DOBBY_DASHBOARD_DIST still wins)
    agentRules: z.string().optional(), // your own rules file, appended to every agent's rules after Dobby's (src/tools.ts)
  }),
  // Agent tooling (src/tools.ts, `dobby tools`). A tool's rules reach agents only when it is on AND found on this machine.
  // Absent = graphify, rtk, caveman, ponytail on (free); jev on only when safety.classifier is "jev" (paid: opt in).
  tools: z.object({ graphify: z.boolean(), rtk: z.boolean(), caveman: z.boolean(), ponytail: z.boolean(), jev: z.boolean() }).partial().optional(),
  // Where Dobby talks to you and which messages it sends there (Discord, Slack and Telegram alike). A new install gets five kinds of message: Needs you, Shipped, the morning brief, stuck tickets inside the brief, and one pinned live board. Every other kind below is off unless set to true; `dobby migrate` writes the owner's choices from before.
  chat: z.object({
    platform: z.enum(["discord", "slack", "telegram"]), // where Dobby talks to you; absent = "discord". "slack" and "telegram" are beta (docs/manual/slack.md, telegram.md); the channel layout still comes from discord.*
    ticketThreads: z.boolean(), // One thread per ticket with the Engineer's and Tester's notes (default false).
    statusLine: z.boolean(), // The status line at the top of each ticket thread, like "Testing: running 3 flows" (default false).
    commentary: z.boolean(), // Engineering Manager and Program Manager notes in a project's ticket channel (default false).
    fixRounds: z.boolean(), // Review fix rounds posted in the original ticket's thread (default false).
    deployedPost: z.boolean(), // A separate Deployed post; false = the Shipped post gets "Live ✓" added instead (default false).
    morningCards: z.boolean(), // One Approve/Decline card per waiting pull request after the morning brief (default false).
    eveningDigest: z.boolean(), // The evening "Shipped today" post (default false).
    usagePost: z.boolean(), // The daily usage and cost post (default false).
    selfFixNotes: z.boolean(), // Notes when Dobby fixed a problem on its own (default false).
    stuckPings: z.boolean(), // A stuck ticket with nothing to tap pings you; false = it shows in the morning brief (default false).
    board: z.enum(["live", "status", "off"]), // The pinned board in the daily channel: live = plain words (default), status = the detailed status text, off = none.
    briefMaxLines: z.number().int().min(0).max(500), // Most lines in the posted morning brief; the rest is on the dashboard (default 15; 0 = no limit).
  }).partial().optional(),
  discord: z.object({
    hq: z.array(z.string()), // channels in the HQ category
    apps: z.record(z.string(), App), // one category per app: <app>-tickets, <app>-releases, <app>-ideas when ideas
    extraChannels: z.record(z.string(), z.array(z.string())), // more channels in an app's category
    listener: z.enum(["chat-sdk", "legacy"]).optional(), // how the listener job reads Discord: "legacy" (default, the hand-written gateway) or "chat-sdk" (opt-in until a live test passes)
    selfHeal: z.boolean().optional(), // every project Dobby runs gets its channels: one missing from discord.apps is added and set up at start and by the health check (default true)
    editRetries: z.number().int().min(0).max(50).optional(), // a status edit that failed (network blip) is kept and retried on the next ticks, this many times (default 5; 0 = dropped as before)
    timeoutSec: z.number().int().min(1).max(300).optional(), // how long one Discord call may take before it is given up as a timeout (default 15)
    postRetries: z.number().int().min(0).max(50).optional(), // a post that failed to connect (or got a 5xx) is kept and sent again on the next ticks, this many times (default 3; 0 = outbox.log only, as before)
    // where Dobby posts
    routes: z.object({
      fixRounds: z.enum(["thread", "status"]), // review fix-round, fixes-pushed and waiting notices: thread = the ticket's thread as Engineer (default); status = #system-status
      usage: z.enum(["daily", "status"]), // the daily usage and cost report: daily = #daily-update as Chief of Staff (default); status = #system-status
    }).partial().optional(),
  }),
  // Model providers and routing (src/providers, docs/manual/providers.md). Absent = unused: Dobby calls claude exactly as before.
  // strip, not strict: an unknown key here warns and is ignored like everywhere else, instead of discarding the whole file.
  providers: providersConfigSchema.strip().optional(),
  // The PR reviewer (src/reviewer, docs/manual/reviews.md): overrides of its DEFAULTS (everything on, safety limits kept). Absent = the defaults.
  // provider: who gates merges (src/reviewer-external.ts, docs/manual/external-reviewer.md); absent = "local", Dobby's own reviewer.
  review: reviewConfigSchema.extend(z.object({
    provider: z.enum(["local", "external", "both"]),
    external: z.enum(["coderabbit", "greptile", "copilot"]), externalCheck: z.string(), externalBots: z.array(z.string()),
    externalFix: z.boolean(), externalFixCap: z.number().int().min(0).max(10), externalTimeoutMin: z.number().int().min(1),
    // app: review as your own GitHub App (docs/reviewer.md, `dobby review app`): reviews that approve or request changes, and a "Dobby Review" check
    // instead of the "Claude Review" status. privateKeyPath = the app's .pem file (never the key itself); installationId is looked up from the repo when unset;
    // keepStatus = also post the old "Claude Review" commit status (default false).
    // appId and privateKeyPath may both be left out: `dobby review app create` keeps the id and key in the secrets file (REVIEW_APP_ID, REVIEW_APP_KEY_B64).
    app: z.object({ appId: z.union([z.string(), z.number()]).transform(String).optional(), installationId: z.union([z.string(), z.number()]).transform(String).optional(), privateKeyPath: z.string().optional(), keepStatus: z.boolean().optional() }),
  }).partial().shape).optional(),
  // Token savings (src/savings.ts). Every key is absent by default = Dobby behaves as before; the private config turns each on.
  // ticketBudget: most one ticket may spend, by size, in percent-of-the-week points (usdPerWeekPoint dollars = 1 point; default: your own measured readings, else your plan's, pacing.plan). Over it, the ticket goes to the owner.
  // Per-size budgets now live on each size (`sizes[].budget`); a ticketBudget entry keyed by size name is still read as a fallback.
  ticketBudget: z.record(z.string(), z.number().positive()).optional(), // usdPerWeekPoint, plus <size name>: week-% (old form of sizes[].budget)
  // sizes: every ticket size and what it does (src/sizes.ts), smallest first. Starting list: sizes.defaults.json (dobby init copies it into your config). Replaced as a whole when set. Each size has: name; action (build = builders take it as is, split = planning splits it first, ask = held for you); model (the Builder model, e.g. sonnet, opus, or auto: Jev picks per ticket, see build.jevModel); budget (most one ticket may spend, in percent of the week); builds (most builds across retries); estimatePct and describe. Set with `dobby config set sizes '<json list>'` or on the dashboard settings page. A project's dobby.md can change one size for that project with a line like `size_XL: action=build model=opus budget=8 builds=2`.
  sizes: z.array(z.object({
    name: z.string().regex(SIZE_NAME, "1-12 letters, digits, - or _"),
    action: z.enum(["build", "split", "ask"]),
    tier: z.enum(["small", "medium", "large"]),
    estimatePct: z.number().positive(),
    builds: z.number().int().min(1),
    budget: z.number().positive().optional(),
    model: z.string().min(1).optional(),
    describe: z.string().max(200).optional(),
  })).min(1).refine((xs) => new Set(xs.map((x) => x.name)).size === xs.length, "size names must be unique"),
  // pacing.fallbackBuildsPerDay: builds per day while the Claude usage cannot be read (default 3), counted over a rolling pacing.fallbackWindowHours
  // (default 5) and scaled to it (at least 1). pacing.fallbackWorkers: builders at once while blind, unreadable or estimated, on a plan (default 1).
  // pacing.fallbackFailCooldownMin: a build that fails while blind holds new blind starts this long (default 30, 0 = off).
  // pacing.staleMinutes: a usage snapshot older than this is stale (default 30): Dobby asks for a fresh one, and if that fails builders run blind and you hear once what to do.
  // pacing.weekCap: most of your weekly plan Dobby may use, in percent; the rest is always yours (default 95; setup asks, and a cap you already set is kept).
  // Whatever is set, nothing starts at or above 100% of the 5-hour or weekly window, so Claude's extra usage is never spent.
  // pacing.fiveCap: a flat 5-hour cap in percent instead of the pace cap (unset = paced, the default). 100 = build until Claude's limit; the week still stops at weekCap.
  // pacing.nearResetMax: the highest the 5-hour cap rises when the window is about to reset with room left (default 90; 100 = the old behaviour).
  // pacing.weekPerBuild: weekly % one running build is counted as until it finishes (default 0.5). pacing.fivePerBuild: 5-hour % one running build is
  // counted as (default weekPerBuild divided by the measured weekly % per 5-hour %, about 5). Running builds count against both caps, so parallel builders cannot all start just under a cap; 0 = not counted.
  // pacing.unconfirmed: no live usage reading (unreadable or stale). stop (default) = nothing new starts until a reading comes back; fallback = the old
  // behaviour (an estimate from the last reading, or fallbackBuildsPerDay blind builds).
  // pacing.evenPace: with no 5-hour window, keep the week at most one day ahead of an even spend toward weekCap (default true). false = build until weekCap.
  // pacing.idleUntilQueued: a fresh install spends nothing (no Engineering Manager, Product Manager, planning or Scout runs) until you queue a ticket (default true).
  // pacing.plan: your Claude plan (pro, max5x, max20x, ultra), used for cost-per-% numbers until Dobby has measured your own (default: pro, the smallest, so estimates err high).
  // pacing.stale: what a stale usage reading (the reader's login expired) means. estimate (default) = the last good reading plus the spend since it,
  // raised by pacing.staleMarginPct (default 25), for up to pacing.staleMaxHours (default 168) after that reading; cap = fallbackBuildsPerDay at once.
  // pacing.limitCooldown: a run that says Claude's limit is reached holds builds and reviews until the reset it names (default true).
  // pacing.planDailyUsd / pacing.planWeeklyUsd: plan mode only, an optional dollar cap on top of the plan windows: no run starts while the cost of the last 24 hours / 7 days (runs.cost_usd, what the same tokens cost at API prices) is at or over it. Unset = no cap (default).
  pacing: z.object({ fallbackBuildsPerDay: z.number().int().min(0), weekCap: z.number().int().min(10).max(100), stale: z.enum(["estimate", "cap"]), staleMarginPct: z.number().min(0).max(500), staleMaxHours: z.number().min(1).max(720), limitCooldown: z.boolean(), fallbackWindowHours: z.number().min(1).max(168), fallbackWorkers: z.number().int().min(1).max(32), fallbackFailCooldownMin: z.number().min(0).max(1440), staleMinutes: z.number().min(1).max(1440), planDailyUsd: z.number().positive(), planWeeklyUsd: z.number().positive(), nearResetMax: z.number().int().min(20).max(100), fiveCap: z.number().int().min(10).max(100), weekPerBuild: z.number().min(0).max(20), fivePerBuild: z.number().min(0).max(100), unconfirmed: z.enum(["stop", "fallback"]), idleUntilQueued: z.boolean(), evenPace: z.boolean(), plan: z.enum(PLANS) }).partial().optional(),
  // runErrors: the same run error this many times in a row (repeat, default 5) = one message to you, and that kind of run stops until the config changes or cooldownMin passes (default 360).
  runErrors: z.object({ repeat: z.number().int().min(2), cooldownMin: z.number().int().min(1) }).partial().optional(),
  // usageSource: where the plan's 5-hour, weekly and per-model percentages come from. account (default) = api.anthropic.com/api/oauth/usage with Claude Code's stored login, exact and with reset times; after 3 failed reads in a row it uses the plugin reader and says so once. plugin = the claude-usage-limits plugin only.
  usageSource: z.enum(["account", "plugin"]).optional(),
  // usageAlerts: one message in the moment when a ticket's cost passes costMultiple (default 3) times the median of shipped tickets of its size (needs minTickets shipped of that size, default 5),
  // or buildFails (default 5) builds fail in a row. Off until enabled is true. contextWasteTokens (default 200000): the usage report counts a run whose biggest prompt passed this as waste.
  usageAlerts: z.object({ enabled: z.boolean(), costMultiple: z.number().min(1.1), minTickets: z.number().int().min(1), buildFails: z.number().int().min(2), contextWasteTokens: z.number().int().min(10_000) }).partial().optional(),
  // eval: `dobby eval` replays this many of the newest shipped tickets (n, default 20; --n overrides) with these builder models (default: the builder role's model; --model overrides).
  eval: z.object({ n: z.number().int().min(1), models: z.array(z.string().min(1)) }).partial().optional(),
  // evalReview: `dobby eval-review` (manual only) scores the PR reviewer on answer-key cases from a JSON file (default <data>/eval-review/cases.json): the first `cases` bug cases and `controls` clean controls, each reviewed `runs` times. testPercent of the cases are held out as test, the rest are tune. A finding counts for a key line within `slack` lines.
  evalReview: z.object({
    cases: z.number().int().min(1).max(200), // Bug cases reviewed per run (default 20).
    controls: z.number().int().min(0).max(200), // Clean controls reviewed per run (default 10).
    runs: z.number().int().min(1).max(5), // Reviews per case, to see how stable the verdict is (default 2).
    testPercent: z.number().int().min(0).max(100), // Share of cases held out as test (default 50).
    slack: z.number().int().min(0).max(50), // Lines either side of a key line that still count as a hit (default 3).
  }).partial().optional(),
  // check.skipWhen: off (default) = the checker always runs. docs-tests = a small ticket whose whole diff touches only docs or tests (review.quickPaths) skips the checker run; the reason is logged on the ticket.
  check: z.object({
    skipWhen: z.enum(["off", "docs-tests"]), // When the checker run is skipped.
  }).partial().optional(),
  // verifyBoard: enabled adds one line to Monday's brief ("This week"): shipped work reverted or declined, and reviewer false alarms on clean PRs of the same size, over the last `days` days (default 30). No AI, no tokens. Default off. `dobby verify-board` prints it any time.
  verifyBoard: z.object({
    enabled: z.boolean(), // Whether Monday's brief carries the verification line.
    days: z.number().int().min(1).max(365), // How many days it looks back.
  }).partial().optional(),
  // usageReport: the numbers behind `dobby usage --drain` and `--overspend` (the same text as dobby_read views drain and overspend). No model call. days = how far back they look (default 7). overspendFactor = a shipped ticket is listed when it cost more than this many times the average shipped ticket of its size (default 2). maxRounds = tickets with more review rounds than this are listed (default 4). shortRunTurns = a run of at most this many turns counts as short in the setup-cost list (default 5). limit = rows per list (default 10). writeTools = tool names that make a Claude Code session turn count as "wrote something" (default Write, Edit, MultiEdit, NotebookEdit, SendMessage, PushNotification, Agent, dobby_ticket, dobby_decide, dobby_pause). writeCommands = regular expressions matched against a Bash command for the same (default git commit or push, gh pr, the dobby commands that change something). review: once a week one Sonnet run reads both reports and sends you each item with its cost, why and one proposed fix (a ticket draft, a config change or an experiment); nothing is filed or changed until you tap. Default off.
  usageReport: z.object({
    days: z.number().int().min(1).max(30), // Days back (usage rows are kept 30 days).
    overspendFactor: z.number().min(1).max(100), // Times the size's average cost that makes a shipped ticket an overspend.
    maxRounds: z.number().int().min(0).max(50), // Review rounds a ticket may have before it is listed.
    shortRunTurns: z.number().int().min(1).max(100), // Most turns a run has to count as short.
    limit: z.number().int().min(1).max(100), // Rows per list.
    writeTools: z.array(z.string()), // Tool names that count as writing something.
    writeCommands: z.array(z.string()), // Bash command patterns (regular expressions) that count as writing something.
    review: z.object({
      enabled: z.boolean(), // Whether the weekly review runs (default false).
      day: z.number().int().min(0).max(6), // Day of the week, 0 = Sunday (default 1, Monday), configured timezone.
      hour: z.number().int().min(0).max(23), // Hour it may start (default 9).
      capUsd: z.number().positive(), // Most the review run may cost, in API dollars (default 1).
    }).partial().optional(),
  }).partial().optional(),
  // inbox.staleDays: an item in your inbox (a stuck ticket or a question) that has waited longer than this many days leaves the inbox for the Parked list (dashboard Home, `dobby parked`); Monday's brief says how many are parked. One tap (`dobby unpark <id>`) brings it back. Nothing is declined or deleted. Default 14.
  inbox: z.object({
    staleDays: z.number().int().min(1).max(365), // Days an item may wait before it is parked.
  }).partial().optional(),
  // triage.needsPerson: before a ticket's first build, a cheap check (words first; Jev on the title and done rule when the project's jev is on, falling back to "build") finds tickets that need a person (an answer, a device, an account) or a tool that is not installed. off = no check. observe = record what it would have done in the gate log (dobby gates). enforce = the ticket goes to you as a question and no build is spent. Default observe.
  // triage.ownerSteps (default on): before a ticket's first build, parts of its done rule that no build here can produce (a real device, an APK or store build, a playtest, a deploy, an outside account) move to an "Owner steps after merge" list. The Builder still sees them; the Tester judges only the rest, so those parts no longer fail every build and park the ticket on you. off = the done rule is used as written.
  triage: z.object({
    needsPerson: z.enum(["off", "observe", "enforce"]), // The mode of the needs-a-person check.
    ownerSteps: z.enum(["off", "on"]), // Before the first build, move done-rule parts no build here can produce (real device, APK, playtest, deploy) to owner steps after merge; the Tester judges the rest (default on).
  }).partial().optional(),
  // notify.digest: each message to you is scored urgent or digest (src/notify.ts). Urgent goes out at once; digest messages wait and go out together as one message every notify.everyHours (default 4). Default off = every message goes out at once.
  notify: z.object({
    digest: z.boolean(), // Whether non-urgent messages are batched into one digest message.
    everyHours: z.number().int().min(1).max(24), // Hours between digest messages (default 4).
  }).partial().optional(),
  // mcp.apps: `dobby mcp` (local stdio) adds a status card to dobby_read view status and an inbox card to view inbox, drawn inside Claude by clients that support MCP Apps. Default off: the tools return plain text only.
  // mcp.maxToolInputElements: the most array items and object keys (nested ones counted too) one MCP tool call may carry. A bigger call is refused with a tool error before anything runs. Default 200.
  mcp: z.object({
    apps: z.boolean(), // Whether dobby mcp shows the status and inbox cards inside Claude.
    maxToolInputElements: z.number().int().min(1).max(10000), // The most array items and object keys one MCP tool call may carry (default 200).
  }).partial().optional(),
  // standup.voice: once a day Dobby records a spoken summary of about 60 seconds (what shipped, what is stuck, what needs you) and posts the audio to your chat (Discord or Telegram). It needs a speech tool on this machine: `say` on macOS, `espeak-ng` elsewhere. Default off.
  standup: z.object({
    voice: z.boolean(), // Whether the daily spoken standup is made and posted.
    hour: z.number().int().min(0).max(23), // The hour it goes out, in your time zone (default 19).
  }).partial().optional(),
  // watch: after a deploy, a project that names a health_url, an `errors:` source (`sentry:<org>/<project>` with SENTRY_AUTH_TOKEN in the secrets file, or a log command that prints one error per line for the last DOBBY_WATCH_MINUTES minutes) or `smoke:` scripts (read-only, paths inside the repo, comma separated) in its project file is checked: errors before and after, the health URL, each smoke script. Two hard failures open a revert PR and tell you; one is only logged. Without any of those lines the project is not watched (`dobby doctor` says so). onCall: also outside deploys, a production error spike or a failing health check files a fix ticket and tells you (default off; a project overrides it with `on_call: on`).
  watch: z.object({
    settleSeconds: z.number().int().min(0), // Seconds to wait after a deploy before the after-check (default 120).
    errorRise: z.number().min(1), // After a deploy, errors per 10 minutes at this many times the count before it (default 3) count as one hard failure.
    minErrors: z.number().int().min(1), // Fewer errors per 10 minutes than this never count as a rise (default 5).
    look: z.boolean(), // An AI look at the page the deploy changed; it only warns, never reverts (default false; a project overrides it with `watch_look: on`).
    onCall: z.boolean(), // On-call outside deploys: an error spike or failing health check files a fix ticket and tells you (default false).
    spikeFactor: z.number().min(1), // On-call: errors in 10 minutes at this many times the usual count are a spike (default 3).
    spikeMin: z.number().int().min(1), // On-call: fewer errors in 10 minutes than this are never a spike (default 10).
  }).partial().optional(),
  // blockedTitles: a ticket whose title says "BLOCKED until ..." waits until you queue it yourself, like an unshipped depends_on (default true; depends_on is always respected).
  blockedTitles: z.boolean().optional(),
  // blockedRouting: a builder's BLOCKED answer is sorted first (Jev decides): a missing package goes back to the builder, a wrong project or other work to the backlog, files outside the repo to one card naming them. Off = every BLOCKED answer goes to the owner (default true).
  blockedRouting: z.boolean().optional(),
  // selfProject: the project Dobby files its own tickets under (a crash fix, a Scout retro idea). Default "dobby". A name with no project file: nothing is filed, the crash or idea is logged and told to you instead.
  selfProject: z.string().regex(/^[\w-]+$/).optional(),
  // coach: Coach's daily run, at `coach.hour`: it reads the last 24 hours of failed builds and the last 7 days of Code Reviewer findings, finds one mistake that keeps coming back and proposes one rule or fix for the teammate that made it, as a pull request you approve. `scout.*` keys still work as aliases. enabled true = runs on its own each night; false = never (`dobby coach` still works); unset: off on a new install, on where Coach (or the old Scout) has already run; hour = when its 7-hour window opens, configured timezone (default 23). skills = also look for new skills on the web once a week (default off), on `skillsDay` at `skillsHour`. minRepeats = how often a mistake must repeat before Coach acts (default 3) within `windowDays` days of reviewer findings (default 7); if nothing repeats that often it posts nothing.
  coach: z.object({
    enabled: z.boolean(), // Whether Coach runs on its own each day.
    hour: z.number().int().min(0).max(23), // The hour its 7-hour window opens, in your time zone.
    skills: z.boolean(), // Whether Coach also searches the web for new skills for one teammate once a week (default off). It proposes a pull request like any other change.
    skillsDay: z.number().int().min(0).max(6), // The day of the week the skill search runs, 0 = Sunday (default 0).
    skillsHour: z.number().int().min(0).max(23), // The hour of that day it may start, in your time zone (default 3).
    minRepeats: z.number().int().min(2).max(20), // How many times a mistake must repeat before Coach proposes a fix (default 3).
    windowDays: z.number().int().min(1).max(30), // How many days of Code Reviewer findings Coach counts repeats over (default 7).
    skillSources: z.array(z.string().regex(/^[\w.-]+\/([\w.-]+|\*)$/)), // GitHub sources a skill may come from: owner/repo, or owner/* for everything of one owner. Default none: Coach installs no skill.
    retroStatus: z.enum(["backlog", "ready"]), // Where a retro idea's ticket starts: backlog (default, you or the Lead queue it) or ready (built at once).
    merge: z.enum(["ask", "auto"]), // A skill or rule change waits for your tap (ask, default). auto = strict review and an injection check, then it merges. Unset: the project file's scout_merge line, else ask.
  }).partial().optional(),
  // lessons: learn from declines, hand fixes and failures (default off). enabled = a decline (ticket or idea) or a hand fix asks you ONE reason (one tap, or your words); the nightly Coach groups repeated reasons, repeated failed-ticket causes and repeated review findings of one project into a proposed rule you approve with one tap; approved rules go into that project's builder prompt; declined ideas and tickets are not suggested again. minRepeats = how often a cause must repeat before it is proposed (default 3) within windowDays days (default 30). No model calls.
  lessons: z.object({
    enabled: z.boolean(), // Whether any of this runs (default false).
    minRepeats: z.number().int().min(2).max(20), // How many times a reason or failure cause must repeat before a rule is proposed (default 3).
    windowDays: z.number().int().min(1).max(365), // How many days back repeats are counted (default 30).
  }).partial().optional(),
  // models: the model each role runs, by role name (the file names in roles/: builder, lead, product-manager, area-pm, coach, ...). Overrides the `model:` line of the role file; a size's own model still wins for builds. Unset = each role file's model (default).
  models: z.record(z.string().regex(/^[\w-]+$/), z.string().min(1)).optional(),
  // efforts: the reasoning effort each role runs at, by role name (low, medium, high, xhigh or max). Overrides the `effort:` line of the role file. Unset = each role file's effort (default).
  efforts: z.record(z.string().regex(/^[\w-]+$/), z.enum(["low", "medium", "high", "xhigh", "max"])).optional(),
  // graphifyQueryBudget: the token budget agents are told to give `graphify query` (--budget; default 4000). Smaller = shorter graph answers. Needs graphify on (`tools.graphify`). graphify 0.9.112 and later also read query_budget and query_depth from a project's .graphifyrc when --budget is not given.
  graphifyQueryBudget: z.number().int().min(200).max(20_000).optional(),
  // jevMergeFloor: the confidence Jev needs before its small/big answer on a middle-size merge counts (0.5-1, default 0.95). Below it the merge counts as big (strict Opus review). Other Jev questions keep 0.95. Experiment: `dobby experiment jev-floor` (0.95 vs 0.85).
  jevMergeFloor: z.number().min(0.5).max(1).optional(),
  // pm: when the Product Manager runs. hour = the hour of the day, in your time zone, from which each project's PM runs once a day (default 6).
  pm: z.object({
    hour: z.number().int().min(0).max(23), // The hour from which the PM's daily run is due, in your time zone.
  }).partial().optional(),
  // lead.onboardPromote: what happens to the first backlog of a newly onboarded project. ask (default) = `dobby init <project>` shows the tickets the Lead would queue (up to 3) and asks; with --yes, no terminal or a scheduled start nothing is queued until you run `dobby queue <id>`. auto = the Lead queues them as before. none = never at onboarding.
  // lead.everyMin: minutes a project's Lead waits before running again (default 10).
  lead: z.object({
    everyMin: z.number().int().min(1).max(1440), // Minutes between Lead runs for a project (default 10).
    onboardPromote: z.enum(["ask", "auto", "none"]), // What happens to the first tickets of a new project. ask: you choose which to queue. auto: the Lead queues them. none: nothing is queued.
  }).partial().optional(),
  // onboard: what onboarding a project reads. depth: light (default) = the README, the docs and the file tree, or a graphify map when one exists; full = every document, skill and agent file, as before. maxTurns: the most agent turns one onboarding run may take (default 20 with depth light, none with full; 0 = no cap); a run that hits it is retried once without the cap. Measured before light: 38 turns and $0.94 per repo on average.
  onboard: z.object({
    depth: z.enum(["light", "full"]), // What the onboarder reads. light: README, docs and the file tree (or a graphify map). full: everything, as before.
    maxTurns: z.number().int().min(0).max(200), // Most turns one onboarding run takes (default 20 with depth light, none with full; 0 = no cap).
  }).partial().optional(),
  // stats: opt-in crash reports and usage stats (src/stats.ts, docs/manual/stats.md). Both are off until you say yes; no answer is off. DO_NOT_TRACK, DOBBY_STATS=off and CI force them off.
  // stats.crashes: send the error class, the place in Dobby's own code and the command when Dobby fails (never the message). stats.usage: send how far setup got and daily counts (what you can see with `dobby stats show`). stats.endpoint: where they go (default: the owner's collector, dobby-stats.nimitharia1.workers.dev); empty string = nothing is sent.
  stats: z.object({ crashes: z.boolean(), usage: z.boolean(), endpoint: z.string() }).partial().optional(),
  // feedback: `dobby feedback` drafts a scrubbed GitHub issue from what the user says and posts it only on their yes (docs/manual/feedback.md). feedback.repo: where it goes (default dapplelight/dobby). feedback.ideas: issues (default) or discussions for ideas. feedback.enabled: false turns the command off (default true).
  feedback: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name"), ideas: z.enum(["issues", "discussions"]), enabled: z.boolean() }).partial().optional(),
  // privacy.pushGate (default true): every git push to a PUBLIC repo is checked first: the added lines, commit messages and branch name, for your private words, home folders, personal emails and secret shapes. A hit stops the push and the ticket goes stuck with file:line and the kind of hit. Pushes to private repos are never checked. false = public pushes go unchecked.
  privacy: z.object({
    pushGate: z.boolean(), // Check every push to a public repo for private words and secrets, and stop it on a hit (default true). Private repos are never checked.
  }).partial().optional(),
  // retryLimit: builds one ticket may use before it goes to the owner instead of being rebuilt.
  retryLimit: z.number().int().min(1).optional(),
  // retry.mergeFirst (default true): `dobby retry <id>` (CLI, MCP, dashboard) looks at the failed ticket's open PR first. Review passed on its current head and GitHub says MERGEABLE: only the merge step runs (no prepare, build, verify or new commits). Behind or conflicting: the rebase / conflict path instead of a rebuild. No PR, or a head not reviewed yet: retries as before. false = always retries as before.
  retry: z.object({ mergeFirst: z.boolean() }).partial().optional(),
  // builders: how many build at once. max (default 4), maxQuietHours in quiet hours (default 6); minFreePct: no new builder while free memory is under it (default 25). maxLoadPerCore (default 2.5) and maxSwapGb (default 4): no new builder while the 1-minute CPU load per core or the swap in use is over it, day and night; max and maxQuietHours stay as ceilings. progressDays: for this many days after a project is onboarded, status, the dashboard queue and the chat show its place in line, like "3 queued for authlib, building 1 of 3, next in ~20 min" (default 7; 0 = never).
  // builders.rescanSeconds (default 30): while a tick runs it looks this often for ready tickets and starts another builder for each one waiting, up to the cap above, through the same budget, memory and disk checks. Builders that find nothing ready exit and are not replaced.
  // builders.waitOnOverlap (default true): a ready ticket whose expected files (paths named in its title, done-when or design) overlap a running ticket of the same project waits until that one finishes, so two builders never edit the same files. false = start them in parallel as before. A project's dobby.md can turn it off with `overlap_wait: off`.
  // builders.waitOnBranch (default true): a ready ticket whose PR branch (its `onto`, or its own branch) is the one a running ticket of the same project works on waits, so two runs never push diverged histories to one branch. false = start them in parallel.
  // builders.wipCommitMinutes (default 10, 0 = off): while a builder runs, Dobby commits its work in progress to the ticket branch this often (and when the build step ends), as `dobby: work in progress` commits that are squashed into one before the PR. A run cut short (machine off, process killed, crash) is then resumed from the saved branch: the next build gets a note with the diff stat and the last messages of the run, instead of redoing the work.
  builders: z.object({ max: z.number().int().min(1).max(32), maxQuietHours: z.number().int().min(1).max(32), minFreePct: z.number().min(0).max(90), maxLoadPerCore: z.number().min(0.1).max(64), maxSwapGb: z.number().min(0).max(1024), progressDays: z.number().int().min(0).max(365), rescanSeconds: z.number().min(0.01).max(3600), waitOnOverlap: z.boolean(), waitOnBranch: z.boolean(), wipCommitMinutes: z.number().min(0).max(1440) }).partial().optional(),
  // split.maxParts (default 3): a new ticket whose done-when has more numbered parts ("(1) ... (2) ..." or lines starting "1.") than this is split at intake into chained medium tickets of at most this many parts each (each waits for the one before it to ship). 0 = never split. A project's dobby.md can set its own with `split_max_parts: 4`.
  split: z.object({ maxParts: z.number().int().min(0).max(50) }).partial().optional(),
  // sizing.fallback (default "default"): when Jev is unsure and nobody gave a size, "default" = the default size (today); "signals" = size from the ticket's words (src/sizing.ts): done-rule length, numbered items, files named, past cost of similar titles. The ticket records how its size was chosen (sizeBy: jev | signals | given | default). mediumAt (default 1) and largeAt (default 4): the signal points where the medium and the large size start. Experiment: `dobby experiment size-signals` (default vs signals, 20 tickets per arm).
  sizing: z.object({ fallback: z.enum(["default", "signals"]), mediumAt: z.number().int().min(1).max(20), largeAt: z.number().int().min(2).max(20) }).partial().optional(),
  // goals.assign (default "match"): how a new ticket gets its goal. match = from its words (Jev's choice over the active goal titles, then Haiku; neither = No goal, never the top goal). top = every ticket without a goal gets the top goal (the old way, also in the goal sync). A follow-up that builds on a PR always takes its parent ticket's goal.
  goals: z.object({ assign: z.enum(["top", "match"]) }).partial().optional(),
  // autoUpdate: on (default) | ask | off. on: once a day the tick installs a newer dobby-ai from npm while no builder runs. ask: it posts a note that a new version is out and installs only after you say yes (`dobby update yes`). off: it only announces the update in status. true and false still work (true = on, false = off). After an update, a setting you have not set whose default changed keeps its old value until you say yes (`dobby update defaults accept`); the choice is kept in Dobby's own database, never in this file.
  autoUpdate: z.union([z.boolean(), z.enum(["on", "ask", "off"])]).optional(),
  // transcriptRetentionDays: the daily cleanup deletes Claude Code's transcript folders (~/.claude/projects) for Dobby's own worktrees once they are this many days old (default 14; 0 = keep all). Folders of other projects are never touched, nor those of a running or open ticket.
  transcriptRetentionDays: z.number().int().min(0).optional(),
  // tmpRetentionHours: the hourly housekeeping deletes Dobby-named entries (see tmpPrefixes) in the sandbox temp dirs once they are this many hours old (default 6; 0 = keep all). Entries of a running build are never touched, nor anything not named like Dobby's.
  tmpRetentionHours: z.number().min(0).optional(),
  // backups.keep: once a day Dobby copies its database to <data>/backups/dobby-YYYY-MM-DD.db and keeps only the newest this many (default 2; 0 = no backups).
  backups: z.object({ keep: z.number().int().min(0) }).partial().optional(),
  // sandboxTmpDir: the folder (or list of folders) housekeeping cleans; the first is where sandboxed commands put their TMPDIR (default /tmp/claude and /tmp/claude-<uid>, Claude Code's own sandbox temp; on Windows a claude folder in the OS temp dir).
  sandboxTmpDir: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  // tmpPrefixes: housekeeping only deletes entries whose name starts with one of these (default dobby-, yarn-, foreman-, builder-tc-, skip-hooks-: what Dobby, its installers and its tests create).
  tmpPrefixes: z.array(z.string().min(1)).optional(),
  // tmpWarnEntries: status shows how many entries the sandbox temp dir holds once it has more than this (default 5000).
  tmpWarnEntries: z.number().int().min(0).optional(),
  // needsYouCleanMinutes: how often (default 60) the tick closes failed tickets whose PR merged or closed and folds identical failed tickets into the newest. 0 = off.
  needsYouCleanMinutes: z.number().int().min(0).optional(),
  // shipMergedPrs: a failed or approval ticket whose PR is merged on GitHub is marked shipped and its dependents start. Default true; false = off.
  shipMergedPrs: z.boolean().optional(),
  // shipMergedMinutes: how often (default 5) shipMergedPrs asks GitHub about those PRs. 0 = never asks (same as shipMergedPrs false).
  shipMergedMinutes: z.number().int().min(0).optional(),
  // builderContextCeiling: tokens of context at which a builder run is ended and continued in a fresh run with a short handoff; the handoff (done, next, files mid-change) is also written to an uncommitted PROGRESS.md in the worktree, which the next attempt reads. 0 = no Dobby ceiling: Claude Code's own auto-compaction handles a long build (the same as unset).
  builderContextCeiling: z.number().int().refine((n) => n === 0 || n >= 20_000, { message: "0 or at least 20000" }).optional(),
  // ceilingSplitAfter: with builderContextCeiling set, a ticket whose builder runs hit the ceiling this many times in one build (the first run and its continuations) stops building and goes to the Engineering Manager to split, with the PROGRESS.md handoff attached (default 0 = keep continuing, up to 2 fresh runs, as today). Needs a size whose action is split; without one the ticket goes to the owner with the handoff.
  ceilingSplitAfter: z.number().int().min(0).optional(),
  // dedupeReads: a builder's Read of a file and range it already read in the same session, with the file unchanged (mtime and size), is answered "unchanged since your read at turn N; use that copy" instead of sending the text again. A changed file or a new range reads normally. Dedupe hits are logged per run in the ticket's trace. Default false = every Read goes through, as today. Turn it on for an experiment arm, then dobby experiment promote.
  dedupeReads: z.boolean().optional(),
  // handoffAtContext (default off; experiments test 120000): tokens of context over which a builder run ends cleanly at a step boundary (after a commit, nothing uncommitted) when the next step's files, as the builder wrote them to PROGRESS.md (`NEXT:` and `FILES:` lines), overlap little with the files this run already read (handoffMaxOverlap). A fresh run then continues from PROGRESS.md and git log. Small context or high overlap: the run keeps going. builderContextCeiling stays the emergency stop.
  handoffAtContext: z.number().int().min(20_000).optional(),
  // handoffMaxOverlap (default 0.3): the share of the next step's files already read at or under which a run over handoffAtContext hands off (0 = only when none were read, 1 = always).
  handoffMaxOverlap: z.number().min(0).max(1).optional(),
  // handoffMaxRuns (default 6): fresh runs a build may start after handoffs (not counted as builds, separate from the ceiling's two continuations).
  handoffMaxRuns: z.number().int().min(0).max(50).optional(),
  // splitBeforeBuild: L | off (default off). L = a ticket of a large-tier size that builders would take as is (L in the default size list) goes to the Engineering Manager to split into medium tickets before any build; it needs a size whose action is split, else it builds as usual. Each ticket is sent once.
  splitBeforeBuild: z.enum(["L", "off"]).optional(),
  // guardMode: how the Bash guard hook checks a run's commands. "allowlist" = each must match the role's command list; "denylist" = only the deny rules (push, deploy, network, secrets, paths outside the worktree). Unset = denylist when the run is inside the OS sandbox, allowlist otherwise.
  guardMode: z.enum(["allowlist", "denylist"]).optional(),
  // guard.readers: worktree | off (default worktree). worktree = every role with a shell may run read-only cat, head, tail, wc and grep on paths inside its own worktree, even when its command list lacks them (no xargs, no pipe into a runner); off = only what the role's command list names.
  guard: z.object({ readers: z.enum(["off", "worktree"]) }).partial().optional(),
  // shipPreflight: before a builder starts, check gh auth, the remote, push access and the verify command; a failure blocks the ticket with the reason. On by default; false = off.
  shipPreflight: z.boolean().optional(),
  // sameFailure: a failure with the same cause as the last build's goes to the owner instead of another build.
  sameFailure: z.boolean().optional(),
  // qaBrowser: on by default: on a UI ticket the Tester may take a pinned-Playwright screenshot through Dobby's checked wrapper `bin/qa-shot.mjs` (headless; localhost or in-worktree file URLs only; output only `/tmp/check-NAME.png`; no other Playwright option) and nothing else in Bash. `false` = the Tester stays read-only.
  qaBrowser: z.boolean().optional(),
  // qaWidths: the viewport widths the Tester checks (1 to 4 values; default [390, 1280]); it names its screenshots in its verdict.
  qaWidths: z.array(z.number().int().min(200).max(4000)).min(1).max(4).optional(),
  // qaPath: the page the Tester screenshots when Dobby starts the app for it (appStart set, UI ticket, qaBrowser on); appended to appUrl. A `qaPath: /x` line in the ticket's done-when wins. Default "/".
  qaPath: z.string().startsWith("/").optional(),
  // qaShotBase: a web address where the Tester's screenshots can be fetched by file name; when set, the PR Proof table shows each shot as an image from there (Dobby does not host images). Unset = the table lists file names only.
  qaShotBase: z.string().url().optional(),
  // harnessInstall: when a build changes a dependency manifest, Dobby runs the project's install step itself (with network) before verify.
  harnessInstall: z.boolean().optional(),
  // build.sandboxSteps: off (default) = Dobby's own install and verify steps follow DOBBY_BUILDER_SANDBOX as before (OS sandbox where the machine has one).
  // on = they always run under the builders' OS sandbox (writes only in the worktree, package caches and scratch; no reads of Dobby's data or credential files;
  // network only to package registries and installDomains during install, none during verify; no credentials in the environment); a machine without a working sandbox fails the step with the reason instead of running it open.
  // build.installPhases: two (default) = a sandboxed install always runs in two phases: 1) outside the sandbox, scripts off, credentials scrubbed (the packages are only unpacked, no package code runs;
  // npm, pnpm, yarn v1 and berry; uv with wheels only; pip stays one sandboxed install, it cannot be stopped from building local and editable requirements), 2) inside the sandbox, only the lifecycle and build scripts (npm/pnpm rebuild, yarn install --frozen-lockfile). The sandbox blocks some paths
  // for writing (.idea, .vscode ...) that packages ship: unpacking outside it means no package path matters. A phase-2 write the sandbox blocks stops the install with the package and path named; it is never retried outside.
  // An install command with no no-scripts mode (a chained or custom command) stays one sandboxed install. one = every install is a single sandboxed run, as before.
  // build.unsandboxedExtract (old name, auto | off) is read as installPhases two | one when installPhases is unset; a config that still has it gets a warning.
  // build.minFreeGb: no new build is claimed while the volume holding the worktrees has less free disk than this (default 3; 0 = never hold). One notice when the hold starts.
  // build.stepTmp: step (default) = every install and verify step gets its own short TMPDIR (dobby-s-XXXXXX under sandboxTmpDir, so the sandbox socket path stays under the 104-byte macOS limit), deleted when the step ends (passed or failed), so what tests and installers leave behind (yarn-*, mkdtemp dirs) never piles up. shared = steps use the machine's temp dir, as before.
  // build.stepHome: scratch (default) = a sandboxed step runs with HOME set to an empty scratch folder once the login shell has read your profile (package caches and toolchains keep their real paths), so a tool that reads a credential dotfile the sandbox hides (~/.npmrc, ~/.netrc, ~/.pypirc) finds it absent instead of failing with EPERM. real = HOME stays the owner's.
  build: z.object({
    // On: Jev picks Sonnet or Opus for each ticket whose size model is auto. Off: those tickets use the fallback model and Jev is not asked. A project's dobby.md can set jev_model: on or off.
    jevModel: z.enum(["off", "on"]),
    // The models Jev may pick between for a size whose model is auto, weakest first (default sonnet, opus). A ticket that failed a build or review on one moves up one step for its next build.
    autoModels: z.array(z.string().min(1)).min(1),
    // The confidence Jev needs before its model pick counts (0.5-1, default 0.8); below it, or on an error, the ticket uses the fallback model.
    jevModelFloor: z.number().min(0.5).max(1),
    // The model an auto size uses when Jev is off, unsure or fails (default sonnet).
    autoFallback: z.string().min(1),
    sandboxSteps: z.enum(["off", "on"]), installPhases: z.enum(["two", "one"]), stepHome: z.enum(["scratch", "real"]), stepTmp: z.enum(["step", "shared"]), unsandboxedExtract: z.enum(["auto", "off"]), minFreeGb: z.number().min(0) }).partial().optional(),
  // setupFailures: false (default) = every failure fails its ticket, as before. enabled: true = a failure that is the machine's or the repo's setup, not the ticket's (GitHub rejects the token for a repo (HTTP 401), a repo with no Dobby project, a merge refused by the repo's branch rules, GitHub never started a CI job (billing or capacity), the API credit balance too low, bun "failed to copy trust settings of system certificate") puts the ticket in "waiting" (not failed), sends one 🩺 setup card per cause with the fix, and puts the ticket back in the queue by itself once the cause clears; a hand retry then never needs a cleared "failed the same way" mark. It also holds new builds under diskMinGb free (default 15) after cleaning Dobby's own worktrees and temp folders. certRetries (default 2): a bun certificate error retries this many times quietly before it gets a card. retryMinutes (default 60): a cause Dobby cannot test for is tried again this long after the last try.
  setupFailures: z.object({ enabled: z.boolean(), diskMinGb: z.number().min(0), certRetries: z.number().int().min(0), retryMinutes: z.number().min(1) }).partial().optional(),
  // builder.allowSubagents: false (default) = the Builder cannot start subagents (Agent, Task tools): a build that fans out into subagents and then fails repeats the whole fan-out on the retry. true = allowed, as before.
  builder: z.object({ allowSubagents: z.boolean() }).partial().optional(),
  // verify.rebaseFirst: true (default) = before a ticket's verify (and the Tester), Dobby fetches the base branch and rebases the ticket branch onto it (a mechanical rebase; a branch with merge commits, or a rebase that stops on a conflict, is merged instead, and a real conflict takes the conflict path), so a verify command or test setting changed on base after the branch was made (a new script, a raised timeout) applies to every running ticket. A verify that fails because a script is missing on a branch behind base catches up and runs once more. false = verify runs on the branch as it is. A project overrides it with `verify_rebase_first: false` in its dobby.md. A ticket that builds on an open PR (a fix ticket) is merged, never rebased: its branch is already pushed.
  // verify.timeoutRetries: how many times a verify that hit its time limit runs again before it counts as failed (default 1; 0 = fail at once). A slow or loaded machine is not the change's fault.
  verify: z.object({ rebaseFirst: z.boolean(), timeoutRetries: z.number().int().min(0).max(3) }).partial().optional(),
  // worktrees.shareDeps: Reuse the main checkout's node_modules in new worktrees when the lockfile matches; a full install runs only when it differs. clone (default) = a copy-on-write clone, off = every worktree does its own full install. A project overrides it with `share_deps: off` in its dobby.md.
  worktrees: z.object({ shareDeps: z.enum(["clone", "off"]) }).partial().optional(),
  // the run trace of each ticket (`dobby trace <id>`, the dashboard ticket page)
  trace: z.object({
    // false (default) = prompts, responses and tool inputs are never logged (the OTEL_LOG_* switches stay off); true = Claude Code logs prompts and tool inputs to Dobby's local receiver and the ticket trace shows them. Local only unless trace.export is set too.
    content: z.boolean(),
    // an OTLP/HTTP traces endpoint (Langfuse: https://cloud.langfuse.com/api/public/otel/v1/traces, or any OTel collector); each finished ticket's trace is sent there. Unset (default) = nothing is sent. The Authorization header comes from DOBBY_TRACE_AUTH in the secrets file. Prompts go only when trace.content is on.
    export: z.string().url(),
  }).partial().optional(),
  // dashboard.testProjects: projects that are test projects (default none); the dashboard's list toolbar hides them unless "Show hidden" is on. hideTestProjects (default true): false = list them like any project. hidePausedProjects (default true): false = list paused projects too. defaultSort: needs (default) = rows that need you first, new = newest first. next (default false): false = serve today's dashboard; true = serve the new dashboard (for now a placeholder page with a link back to the old one, /?dashboard=old). Takes effect on reload.
  dashboard: z.object({ testProjects: z.array(z.string()), hideTestProjects: z.boolean(), hidePausedProjects: z.boolean(), defaultSort: z.enum(["needs", "new"]), next: z.boolean() }).partial().optional(),
  // installDomains: hosts an install may reach from inside the sandbox, besides the public package registries (a private registry).
  installDomains: z.array(z.string()).optional(),
  // verifyCoverage: false = onboarding and `dobby doctor` stop comparing a project's verify line with its CI workflow steps and deploy command (default true).
  verifyCoverage: z.boolean().optional(),
  // freshRetries: a retry or fix build starts a fresh run (Tester notes + work so far in the prompt) instead of resuming the old, large session.
  freshRetries: z.boolean().optional(),
  // flakeRerunCmd: command that runs one test file alone to tell a flake from a broken test on base ({file} = the test file), e.g. "bun test {file}". Unset: the whole verify runs again.
  flakeRerunCmd: z.string().optional(),
  // gates: build and review gates, each off (not run) | observe (run, record "would have blocked" with the reason, never block) | enforce (block). A project overrides any key with a `gates_<key>: value` line in its dobby.md (lists comma-separated).
  gates: gatesSchema.partial().optional(),
  // appStart: the command that starts the app for a real run after the tests pass (empty or unset = off, the default; the app check and the flows never run). Dobby starts it in the build's worktree, waits for appUrl, runs the checks and stops it. The app and the flows run outside the OS sandbox (they must reach each other over localhost), with no Claude login in their environment and HOME pointing at an empty scratch folder; with build.sandboxSteps on they are not run at all (one chat line says so). Playwright's failure screenshots go to a folder outside the worktree, never into the PR. A project overrides any key below with a line of the same name in its dobby.md (appEnv: one `appEnv_NAME: value` line per variable).
  appStart: z.string().optional(),
  // appUrl: the address Dobby waits for after appStart and gives the flows as DOBBY_APP_URL and PLAYWRIGHT_BASE_URL; localhost only (default http://localhost:3000).
  appUrl: z.string().regex(/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/\S*)?$/, "a localhost address like http://localhost:3000").optional(),
  // appWaitSeconds: how long Dobby waits for appUrl to answer before the app counts as not started (default 60).
  appWaitSeconds: z.number().int().min(1).max(600).optional(),
  // appEnv: environment variables the app and the flows run with, on top of a credential-free base. Values are never shown on the Settings page.
  appEnv: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
  // flowsDir: the folder of Playwright click-through flows (*.spec.ts, *.test.ts) in the repo, run as code with the app up (default e2e/flows). A missing folder = no flows.
  flowsDir: z.string().optional(),
  // flowTimeoutSeconds: the longest one flow may run before it fails (default 30).
  flowTimeoutSeconds: z.number().int().min(1).max(600).optional(),
  // flowsOnlyTouched: true (default) = run only the flows the change touches (a changed flow file, or a flow that names a changed file); false = every flow.
  flowsOnlyTouched: z.boolean().optional(),
  // askBuilderForFlow: when a builder is told to add or update a click-through flow with its change (needs appStart). ui-tickets (default) = on a ticket about the interface; all = every ticket; off = never.
  askBuilderForFlow: z.enum(["off", "ui-tickets", "all"]).optional(),
  // sendScreenshotToBuilder: false (default) = the builder gets the trimmed failure text only; true = it also gets the path of the failure screenshot to look at.
  sendScreenshotToBuilder: z.boolean().optional(),
  // externalCheck: the project's own check command (unset or empty = off, the default). Dobby runs it in the worktree after the tests pass, in the builder sandbox (no network, no Claude login): exit 0 = pass, any other exit = fail. gates.externalCheck (observe by default) records a fail, or with enforce sends it back to the builder; a command that cannot start (not found) is recorded as unavailable and never blocks. The Verified-by stamp gets external=pass|fail|excused(reason)|unavailable. A project sets its own with an `externalCheck: <command>` line in its dobby.md.
  externalCheck: z.string().optional(),
  // externalCheckReport: where the check may write a JSON report, relative to the worktree (default .visual/report.json). Shape: { "findings": [{ "text": "...", "image": "path/inside/the/repo.png" }] } (a finding may also be a plain string; image is optional). The Code Reviewer gets the findings (200 characters each) and up to 5 images with the PR, never the PR body. A missing, stale or unreadable report is skipped; image paths outside the worktree are dropped. A project overrides it with an `externalCheckReport:` line in its dobby.md.
  externalCheckReport: z.string().optional(),
  // externalCheckTimeoutSeconds: the longest the check may run before it fails (default 120).
  externalCheckTimeoutSeconds: z.number().int().min(1).max(3600).optional(),
  // cacheTtl: how long Claude keeps a run's prompt cached. 5m (default) = 5 minutes, the cheaper cache write; default = Claude Code's own choice (1 hour on a plan, which costs 1.6x as much to write). Answers are the same either way. A project's `cache_ttl` line in its dobby.md wins.
  cacheTtl: z.enum(["5m", "default"]).optional(),
  // promptLayout: cached (default) = the parts of a build's prompt that are the same every run (role, rules, checklist) go into the system prompt, so Claude caches them; the message carries only this ticket's parts (ticket, done-when, UI spec, tester notes, handoff). inline = everything in one message, as before. A project overrides it with `promptLayout: inline` in its dobby.md.
  promptLayout: z.enum(["cached", "inline"]).optional(),
  // builderSkills: off (default) = builds get no skills list, which saves about 2k tokens a run. on = builds see the repo's skills list again. A project turns it on with `builderSkills: on` in its dobby.md.
  builderSkills: z.enum(["off", "on"]).optional(),
  // builderChecklist: false (default) = the builder's prompt is as before. true = it also carries the repo's REVIEW.md rules (read from the base branch, like the reviewer's) and the past-miss checks that the diff so far or the ticket's words trigger (only when `review.traceMisses` is on, the same switch the reviewer uses), so it meets them before the reviewer reads the diff. A check is only counted as fired by a review, not by a build. A project turns it on with `builderChecklist: true` in its dobby.md.
  builderChecklist: z.boolean().optional(),
  // selfCheck: false (default) = none. true = before the PR opens, the builder makes one short pass over its own diff for edge cases, error handling and missing tests, fixes what it finds and commits (one extra turn in the same session, on a ticket's first build only; not on fix rounds or conflict fixes). Its run is logged with the reason `self-check` and does not count against the retry limit. With `builderChecklist` on, the checklist is repeated in that turn. A project turns it on with `selfCheck: true` in its dobby.md.
  selfCheck: z.boolean().optional(),
  // fixRoundScope: full (default) = a review fix round gets the whole PR's log and file list, as before. findings = it gets only the findings and the files they name, and is told not to touch the rest; the re-review reads only the new commits and always lists the still-open findings (even with `review.carryOpenFindings` off), so it checks the fixed findings and the new diff. What blocks (high, medium) does not change. A project turns it on with `fixRoundScope: findings` in its dobby.md.
  fixRoundScope: z.enum(["full", "findings"]).optional(),
  // builderVerify: off (default) | on. On = before it finishes, the builder follows the repo's .claude/skills/verify/SKILL.md: it starts the app, uses the changed feature in a real browser (a Playwright MCP server, headless) or, for a backend, calls the running service, checks the done-when, fixes what fails and reports what it checked (the Verified-by stamp gets verify=pass|fail|skipped|none). Needs no appStart; the existing app and flows gates stay as they are. gates.verify (observe by default) records, or with enforce sends back, a build that did not report a passing verify; the verify run is traced step by step (`dobby trace`). The app and the browser run on the host, the app with no Claude login and an empty HOME; with build.sandboxSteps on, or on Linux where the builder's sandbox has a private localhost, it is skipped with one chat line. A project turns it on with `builderVerify: on` in its dobby.md. See docs/manual/verify-skill.md.
  builderVerify: z.enum(["off", "on"]).optional(),
  // verifySkillTicketAfter: 3 (default) = after this many verify runs of one project that failed because the verify skill itself is wrong (cause=skill in the run trace), one "Fix the verify skill" ticket cites the traces (0 = never). A project overrides it with `verifySkillTicketAfter: 5` in its dobby.md.
  verifySkillTicketAfter: z.number().int().min(0).optional(),
  // verifyStressRuns: 5 (default) = once a month, with the miss-check prune, Dobby runs a project's verify skill on its base branch this many times and files a ticket when the results differ (flaky) or a run is slower than verifyMaxSeconds; the cost is logged (0 = never). Only for projects with builderVerify on. A project overrides it with `verifyStressRuns: 3` in its dobby.md.
  verifyStressRuns: z.number().int().min(0).optional(),
  // verifyMaxSeconds: 300 (default) = a verify run (the builder's, or a stress run) slower than this counts as too slow. Per project: `verifyMaxSeconds: 600` in its dobby.md.
  verifyMaxSeconds: z.number().int().min(1).optional(),
  // verifySkillBootstrap: auto (default) | ask | off. A project with builderVerify on and no .claude/skills/verify/SKILL.md: auto = Dobby files one "Write the verify skill" ticket for it (once); the builder reads the repo, writes the skill, and proves it on main (the app starts and one path passes), through the normal review and merge. ask = Dobby asks you once and files the ticket when you run `dobby verify-skill <project>`. off = never. A repo that already has a verify skill is left alone in every mode. A project overrides it with `verifySkillBootstrap: ask` in its dobby.md. See docs/manual/verify-skill.md.
  verifySkillBootstrap: z.enum(["auto", "ask", "off"]).optional(),
  // reviewResumeOnMaxTurns: true (default) = a review that hits review.maxTurns (error_max_turns) is resumed from its own session with "give your final answer now" instead of read again from scratch (17 reruns in 14 days); false = the old rerun without the cap. A resume that fails falls back to the rerun.
  reviewResumeOnMaxTurns: z.boolean().optional(),
  // buildSkipHooks: [] (default) = builders load the project's .claude/settings.json hooks as before. Strings here name project hooks a builder does not run: a hook whose command contains one of them (e.g. "graphify hook-guard") is not run by that build. The build still loads the project's settings, CLAUDE.md, skills and agents as before; only for the run, its worktree's .claude/settings.json is a copy without those hooks (marked skip-worktree so commits never include the copy, and put back when the run ends). A project overrides it with `build_skip_hooks: graphify hook-guard` (comma list) in its dobby.md.
  buildSkipHooks: z.array(z.string()).optional(),
  // recoverOutput: a builder whose output cannot be read is recovered from its session transcript instead of counting as a wasted build.
  recoverOutput: z.boolean().optional(),
  // deployOnFailure: what a failed deploy does. notify (default) = the Retry card only; ticket = also a top-priority fix ticket;
  // fix = that ticket is built at once (`dobby run <id>`), one message, and the fix's merge deploys again. One open fix per project.
  deployOnFailure: z.enum(["notify", "ticket", "fix"]).optional(),
  // deployFrom: checkout (default) = the project's deploy_dir, pulled; worktree = a fresh worktree of origin/<base> from the
  // project's repo for each deploy (its .env* files copied in), removed afterwards, so no separate release checkout is needed.
  deployFrom: z.enum(["checkout", "worktree"]).optional(),
  // mergeChecks: which PR checks gate a merge. required (default) = the repo's required
  // checks only (every check but Dobby's review when it requires none); all = every check; none = merge on Dobby's own local tests and review, no wait for GitHub checks. DOBBY_CHECKS=all|required overrides.
  mergeChecks: z.enum(["all", "required", "none"]).optional(),
  merge: z.object({
    conflictRounds: z.number().int().min(1).max(20), // how many conflict-fix tickets one PR gets (one per new base) before it goes to the owner (default 3)
    rebase: z.boolean(), // right before a merge, fetch the base and rebase the PR head when it is behind (default true). Dobby PRs of one repo merge one at a time either way.
    retries: z.number().int().min(0).max(10), // how often a merge that GitHub refused for a passing reason ("Base branch was modified", "not mergeable" while mergeable is UNKNOWN, a 5xx) is tried again, with a growing wait (default 3)
    reviewNewHead: z.boolean(), // after a rebase that changed more than the base's own commits (git range-diff differs, or a conflict was resolved), the new head must pass a review before it merges; a clean rebase with an empty range-diff merges as before (default true)
    verifyMainAfter: z.boolean(), // after each merge Dobby runs the project's verify once on the new base branch (one at a time per repo). Red: it names the PR that broke it (compared with the last green merge) and files one fix ticket that links it (default true)
  }).partial().optional(),
  // reviewCap: the 5-hour % review-scan may use, when looser than the builders' pace cap (reviews unblock merges). Unset = the
  // builders' cap, as before. The week stays under pacing.weekCap either way.
  reviewCap: z.number().min(1).max(100).optional(),
  // reviewPace: cap (default) = when the week runs a day ahead of an even pace, only new builds wait; reviews keep running up to
  // pacing.weekCap, so finished PRs still get reviewed and merged. pace = reviews stop with the builders, as before.
  reviewPace: z.enum(["cap", "pace"]).optional(),
  // billing: plan (default) = a Claude Pro/Max sign-in, paced by its 5-hour and weekly windows. apiKey = no plan: every run,
  // builders included, pays by the token through DOBBY_API_KEY, capped at dailyUsd per 24 hours and weeklyUsd per 7 days (the plan limits pacing.weekCap and the 5-hour pace do not apply; over the cap, `dobby limits` says Paused).
  // workspaceId: the Console workspace id (wrkspc_...), for an organisation-level key not scoped to a workspace; sent as the anthropic-workspace-id header. Not a secret.
  billing: z.object({ mode: z.enum(["plan", "apiKey"]), dailyUsd: z.number().positive().default(20), weeklyUsd: z.number().positive().optional(), workspaceId: z.string().trim().min(1).optional(), planUsd: z.number().positive().optional(), planSince: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional() }).optional(),
  // api: the plan's API credits (DOBBY_API_KEY, text-only calls). creditRenewDay = the day of the month the credits renew and the unused ones expire
  // (1-31, default 1; a shorter month uses its last day). lastDays = in this many final days of the credit month every eligible call uses the credits (default 5).
  // With no fresh usage reading (unreadable or stale), eligible calls also use the credits: a stale pace reading would leave them to expire.
  // claudeKinds: claude() run kinds (review, check, lead, build, ...) whose Claude Code runs bill the credits (default none), first in the list
  // gets the most, paced so monthlyCredit (default 100) lasts to the renewal; a refusal moves the run to the plan and pauses the credits.
  // reviewDepth: all (default) = every review kind in claudeKinds may use the credits; deep = only reviews the depth gate picks as deep
  // (risky paths, big diffs, a second reviewer) do, quick and standard reviews stay on the plan.
  // creditPace: how fast the credits are spent. even (default) = spread evenly over the credit month; week = also past that even share
  // whenever the weekly plan limit is ahead of pace; free = no monthly pace, the credits go first until used up.
  api: z.object({ creditRenewDay: z.number().int().min(1).max(31), lastDays: z.number().int().min(0).max(31), monthlyCredit: z.number().min(0), claudeKinds: z.array(z.string().min(1)), reviewDepth: z.enum(["all", "deep"]), creditPace: z.enum(["even", "week", "free"]) }).partial().optional(),
  // costComment: false = no cost comment on Dobby PRs (default on). billing.planUsd = what the owner pays for the plan; only the receipt card reads it. billing.planSince (ISO date or time) = when the plan last changed size: $-per-point readings logged before it are left out, since each point of a bigger plan costs more dollars.
  costComment: z.boolean().optional(),
  // backgroundJobs: false = the owner chose no background jobs (dobby init --no-jobs, or declined them); dobby doctor shows the jobs row as skipped by choice with the dobby start hint, not a failure. Default on.
  backgroundJobs: z.boolean().optional(),
  // Definition of done (src/done.ts). A project overrides each with a line in its dobby.md: done_when_required, done_when_model, too_vague_action, proof_on_pr, proof_in_notification, feature_map_to_tester, check_output_max.
  // doneWhenRequired: what a ticket with no done-when line gets when a builder takes it. off = nothing, as before; draft (default) = the model named by doneWhenModel writes one, it is saved and marked "drafted by Dobby" (no approval wait); block = the ticket is not queued, and a builder that takes it stops, until it has one.
  doneWhenRequired: z.enum(["off", "draft", "block"]).optional(),
  // doneWhenModel: the model that drafts a done-when (default haiku). It sees the ticket title and the project rules, nothing else.
  doneWhenModel: z.string().min(1).optional(),
  // tooVagueAction: when the drafted done-when is too vague (or the model does not answer). needs-you (default) = the ticket waits in #needs-you for a done-when line, or for you to queue it again to start anyway; start-anyway = the build starts with no done-when line.
  tooVagueAction: z.enum(["needs-you", "start-anyway"]).optional(),
  // proofOnPr: a "Proof" section in the PR body: the Tester's screenshots, one column per width, and one line per flow. true by default; false = no section.
  proofOnPr: z.boolean().optional(),
  // proofInNotification: one "Proof: n screenshots" line in the merged message when the ticket has proof. true by default; false = no line.
  proofInNotification: z.boolean().optional(),
  // featureMapToTester: most lines of the project's feature map (projects/<name>.features.md) given to the Tester, only those matching the pages the change touches (default 20; 0 = none).
  featureMapToTester: z.number().int().min(0).max(100).optional(),
  // checkOutputMax: most characters of a failed check's output a builder reads on a retry (default 4000). Checks run as plain code; only this trimmed tail reaches a model.
  checkOutputMax: z.number().int().min(500).max(50_000).optional(),
  // Safety (src/safety.ts, README "Safety"). preset: strict (every sensitive category waits for the owner) | balanced | autonomous.
  // rules: per-category override of the preset: auto (normal review, then merge) | review (strict Opus review) | owner (needs-you card, no fix, no merge) | never (agents do not touch it).
  // classifier: model (default) | jev | none. jev = the TypeSafe classifier (@typesafe-ai/sdk), optional: needs JEV_API_KEY in the environment, else the model is used.
  // none = words only. unsure: what a classifier that cannot decide means: ask (send the owner a card) | allow (go on, at most a strict review).
  safety: z.object({
    preset: z.enum(["strict", "balanced", "autonomous"]),
    rules: z.partialRecord(z.enum(["migrations.schema", "migrations.data", "payments", "auth", "secrets", "deploys", "config", "client-sites", "releases"]), z.enum(["auto", "review", "owner", "never"])),
    classifier: z.enum(["jev", "model", "none"]),
    unsure: z.enum(["ask", "allow"]),
    // everyMerge: the floor for every merge, including changes in no category: auto | review (strict review) | owner (draft PR, the
    // owner merges). Unset = the preset's (strict: owner, else auto). deploy: after a merge, ask (a Deploy tap; also when unset) | auto (deploy at once, only when you set it).
    everyMerge: z.enum(["auto", "review", "owner"]).optional(),
    deploy: z.enum(["auto", "ask"]).optional(),
  }),
  // experiments: A/B tests over tickets (`dobby experiment add|list|stop`). Each has a name, 2 or more arms and an optional scope.
  // An arm overrides any config keys (`set`, dot paths), swaps a role file (`roles`) or replaces text in a role's prompt (`prompt`).
  // scope (all optional): projects, sizes, kinds, roles, percent. A ticket in scope gets one arm, by a stable hash of its ticket id, kept balanced (arm counts never differ by more than 1)
  // and fixed for the ticket's life, retries included. The arm's changes apply to that ticket's runs only, and the run row (runs.experiment) says which arm it was.
  // Protected keys (sandbox, safety, secrets, merge rules) are refused unless the experiment sets allowProtected. A ticket joins one arm of each fitting experiment whose scope.roles do not overlap the others' (no scope.roles = every role), else the first fitting one in the list; a run uses the arm whose roles include its role.
  // `dobby experiment report <name>` compares the arms per ticket: cost, turns, ceiling hits, first-review pass, review rounds, shipped, reverted, time to merge, plus the experiment's own `metrics`
  // (each a read-only SQL with :ticket, or a command as an argument list; commands are ignored in a checked-in file) and `confidence` (0.8, 0.9, 0.95 default or 0.99) for the error range.
  // Each running experiment also shows on the dashboard's Home page (arms, tickets per arm) and, on Mondays, as one line in the summary; both use one built-in metric, `headline` (default "cost"), as each later arm's difference from the first arm. Guide: `dobby docs experiments`.
  // `ticketsPerArm` ends an experiment's intake: once every arm has that many tickets, new tickets run unchanged, and when all of them are finished you get the report (never a promotion). `dobby experiment first` adds the first seven experiments, 40 tickets per arm each.
  experiments: z.array(experimentSchema).optional(),
  // expStopMargin: the experiment safety stop (default 10 points). An arm other than the first (the control) whose first-review pass rate or shipped rate is this many points or more below the control's, or whose reverted rate is that far above it, stops. A stopped arm gets no new tickets, its tickets run the first arm from then on, and the owner is told. An experiment can set its own `stopMargin`. Nothing is promoted by this: `dobby experiment promote <name> <arm>` is the owner's call.
  expStopMargin: z.number().min(0).max(100).optional(),
  // expStopAfter: tickets the arm and the control each need with that metric before the safety stop can fire (default 20). An experiment can set its own `stopAfter`.
  expStopAfter: z.number().int().min(1).optional(),
  // watchExperiment: `dobby experiment watch <name> --keys <k,...> --metrics <m,...>` follows one config change before and after, with no arms. days = how long it runs when --days is left out (2-90, default 7; the baseline is the same number of days before the start). threshold = a metric is flagged "worse" in the report when it moved the wrong way by more than this many percent of its before value (default 10). Nothing changes your config until you run `dobby experiment rollback <name>`.
  watchExperiment: z.object({ days: z.number().int().min(2).max(90), threshold: z.number().min(0).max(1000) }).partial().optional(),
  // What `dobby migrate` found in the setup it migrated (a record; nothing reads it). Secret key NAMES only. launchdJobs is the file names of the com.dobby.* and com.foreman.* launch agents that were in ~/Library/LaunchAgents when it ran; Dobby does not install, remove or read them from here (`dobby jobs` does that).
  migrated: z.object({ at: z.string(), projects: z.array(z.string()), secretKeys: z.array(z.string()), discord: z.record(z.string(), z.string()), launchdJobs: z.array(z.string()) }).partial().optional(),
})
export type Config = z.infer<typeof Schema>

/** autoUpdate as one of three words: unset and true = on, false = off. */
export const autoUpdateMode = (c: Pick<Config, "autoUpdate"> = config()): "on" | "ask" | "off" => (c.autoUpdate === false || c.autoUpdate === "off" ? "off" : c.autoUpdate === "ask" ? "ask" : "on")

/** Keys a checked-in repo config may only add to, never replace (same rule as policy.json). */
const SAFETY = ["clientNames", "clientProjects", "clientWords", "frontDeskDenyMcp"] as const

const ACT = { auto: 0, review: 1, owner: 2, never: 3 } as const
const PRESET_ORDER = ["autonomous", "balanced", "strict"] as const
/** A checked-in repo file may only make safety stricter: a looser preset or rule, or another classifier, keeps the layer below's value. */
function tightenSafety(prev: Config["safety"], next: Config["safety"]): Config["safety"] {
  const eff = (s: Config["safety"]) => ({ ...PRESETS[s.preset], ...s.rules })
  const [a, b] = [eff(prev), eff(next)]
  const rules: Config["safety"]["rules"] = { ...prev.rules }
  for (const c of Object.keys(b) as (keyof typeof b)[]) if (ACT[b[c]] > ACT[a[c]]) rules[c] = b[c]
  const preset = PRESET_ORDER.indexOf(next.preset) > PRESET_ORDER.indexOf(prev.preset) ? next.preset : prev.preset
  const floor = (s: Config["safety"]) => s.everyMerge ?? EVERY_MERGE[s.preset]
  const everyMerge = ACT[floor(next)] > ACT[floor(prev)] ? floor(next) : prev.everyMerge
  const deploy = prev.deploy === "ask" || next.deploy === "ask" ? "ask" : prev.deploy
  return { preset, rules, classifier: prev.classifier, unsure: prev.unsure === "ask" || next.unsure === "ask" ? "ask" : "allow", ...(everyMerge ? { everyMerge } : {}), ...(deploy ? { deploy } : {}) }
}

/** The folder of per-install files (projects/, company.md, secrets.env, roles): where DOBBY_CONFIG lives when it is set, so a second install with its own DOBBY_CONFIG shares nothing with the first. */
export const configDir = (home = homedir(), platform = process.platform, env = process.env) =>
  env.DOBBY_CONFIG ? dirname(env.DOBBY_CONFIG) : platform === "win32" ? `${env.APPDATA ?? `${home}\\AppData\\Roaming`}\\dobby` : `${home}/.config/dobby`
export const dataDir = (home = homedir(), platform = process.platform, env = process.env) =>
  platform === "win32" ? `${env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\dobby` : "~/.local/share/dobby"
export const privatePath = (env = process.env) => env.DOBBY_CONFIG || `${configDir(undefined, undefined, env)}/config.json`
/** The private file loadConfig reads: under `node --test` the owner fixture unless DOBBY_CONFIG names one (tests never see the owner's file). */
export const privateConfigPath = (env = process.env) => (env.NODE_TEST_CONTEXT && !env.DOBBY_CONFIG ? `${ROOT}tests/fixtures/owner-config.json` : privatePath(env))
export const repoPath = () => `${ROOT}dobby.config.json`
/**
 * Each user's project drafts, onboarding notes and knowledge maps (not in the code folder: an npx install has no writable checkout).
 * Tests read only this repo's projects/ unless DOBBY_PROJECTS is set.
 */
export const projectsDir = (env = process.env) => env.DOBBY_PROJECTS || (env.NODE_TEST_CONTEXT ? `${ROOT}tests/fixtures/projects` : `${configDir(undefined, undefined, env)}/projects`) // tests: made-up projects
/** Where drafts are read: the user's folder first, then this repo's projects/ (drafts from before the move). */
/** projects/<name>.md is a project file; <name>.knowledge.md, <name>.onboard.md and <name>.features.md are notes. A name may hold dots (example.com). */
export const isProjectDraft = (f: string) => /^\w[\w-]*(\.\w[\w-]*)*\.md$/.test(f) && !/\.(knowledge|onboard|features)\.md$/.test(f)
export const draftDirs = () => [projectsDir(), `${ROOT}projects`].filter((d) => d && existsSync(d))
/** An isolated install (own DOBBY_CONFIG) with no project files, while the default config folder has some: builds before 0.1.x wrote drafts there. The default folder's projects/ path, else "". Read only. */
export const strayDrafts = (env = process.env, home = homedir(), platform = process.platform) => {
  if (!env.DOBBY_CONFIG) return ""
  const has = (d: string) => existsSync(d) && readdirSync(d).some(isProjectDraft)
  const own = `${configDir(home, platform, env)}/projects`, def = `${configDir(home, platform, {})}/projects`
  return own !== def && !has(own) && has(def) ? def : ""
}
export const expand = (p: string) => p.replace(/^~/, homedir())

/** The Mac's own time zone, and its short name ("GMT+5:30", "PDT"). */
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
export const zoneLabel = (tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).formatToParts(0).find((p) => p.type === "timeZoneName")?.value ?? tz

/** Neutral starting values for a new user: the Mac's time zone, nobody's names. Each user's own values live in their private config. */
export function defaults(home = homedir(), platform = process.platform, tz = localZone()): Config {
  return {
    timezone: tz,
    timezoneLabel: zoneLabel(tz),
    quietHours: { start: 23, end: 8 },
    eveningPostHour: 21,
    github: { owner: "", accounts: [] },
    clientNames: [],
    clientProjects: [],
    clientWords: [],
    frontDeskDenyMcp: [],
    safety: { preset: "balanced", rules: {}, classifier: "model", unsure: "ask" },
    sizes: defaultSizes(),
    paths: {
      projects: "~/projects",
      data: dataDir(home, platform),
      memory: `~/.claude/projects/${home.replace(/[/.]/g, "-")}/memory`,
      usageCli: "", // "" = the bundled claude-usage-limits; set a path to use your own copy
      dashboardDist: "", // none: the single-file dashboard
    },
    discord: {
      hq: ["needs-you", "daily-update", "system-status", "assistant"],
      apps: {},
      extraChannels: {},
    },
  }
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
const merge = (a: unknown, b: unknown): unknown =>
  isObj(a) && isObj(b) ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, k in b ? merge(a[k], b[k]) : a[k]])) : b === undefined ? a : b

/**
 * "unknown key <path> (ignored)" lines for dotted paths in `x` the schema does not know (records accept any key). Only review.repos["a/b"] has its values checked:
 * other records (discord.apps, providers) warned about nothing before and still do not.
 */
function unknownKeys(x: unknown, s: z.ZodTypeAny, at = ""): string[] {
  while (s instanceof z.ZodOptional || s instanceof z.ZodDefault || s instanceof z.ZodPrefault) s = s.def.innerType as z.ZodTypeAny
  if (s instanceof z.ZodRecord && isObj(x) && at.startsWith("review.")) { const v = s.valueType as z.ZodTypeAny; return Object.keys(x).flatMap((k) => unknownKeys(x[k], v, `${at}${k}.`)) }
  if (!(s instanceof z.ZodObject) || !isObj(x)) return []
  const shape = s.shape as Record<string, z.ZodTypeAny>
  return Object.keys(x).flatMap((k) => (k in shape ? unknownKeys(x[k], shape[k], `${at}${k}.`) : [`unknown key ${at}${k} (ignored)${didYouMean(k, Object.keys(shape), at)}`]))
}

/** Edit distance (insert, delete, change one letter). */
const dist = (a: string, b: string) => {
  let row = [...Array(b.length + 1).keys()]
  for (let i = 1; i <= a.length; i++) row = row.reduce<number[]>((n, _, j) => (n.push(j ? Math.min(n[j - 1] + 1, row[j] + 1, row[j - 1] + +(a[i - 1] !== b[j - 1])) : i), n), [])
  return row[b.length]
}
/** "; did you mean <key>?" when a known key at the same level is within 2 edits (case ignored). */
export const didYouMean = (k: string, known: string[], at: string) => {
  const best = known.map((n) => [n, dist(k.toLowerCase(), n.toLowerCase())] as const).sort((x, y) => x[1] - y[1])[0]
  return best && best[1] <= 2 ? `; did you mean ${at}${best[0]}?` : ""
}

const valueAt = (x: unknown, path: (string | number)[]): unknown => path.reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string | number, unknown>)[k] : undefined), x)
/** One zod issue as "<key.path>: got <value>; allowed: <values>", the key path starting at the top-level key. */
export function describeIssue(i: z.ZodIssue, key: string, value: unknown): string {
  const path = [key, ...i.path.map(String)].join("."), got = JSON.stringify(valueAt(value, i.path as (string | number)[])) ?? "nothing"
  const [problem, allowed] =
    i.code === "invalid_value" ? [`got ${got}`, i.values.join(", ")]
    : i.code === "too_big" ? [`got ${got}`, `at most ${i.maximum}`]
    : i.code === "too_small" ? [`got ${got}`, `at least ${i.minimum}`]
    : i.code === "invalid_type" ? [`got ${got}`, i.expected === "boolean" ? "true or false" : i.expected === "integer" ? "a whole number" : i.expected]
    : i.code === "custom" ? [`got ${got}`, (i.params as { allowed?: string } | undefined)?.allowed]
    : [i.message, undefined]
  return `${path}: ${problem}${allowed ? `; allowed: ${allowed}` : ""}`
}

/**
 * Old defaults kept after an update (src/defaults-note.ts keeps them in Dobby's database; db.ts open() hands them over): dotted key -> the value the
 * previous version used. They sit under the config files, so a setting the owner set always wins, and nothing is written to the owner's file.
 */
let pins: Record<string, unknown> = {}
export function setDefaultPins(p: Record<string, unknown>) {
  if (JSON.stringify(p) === JSON.stringify(pins)) return
  pins = p
  if (!pinned) cached = undefined
}
/** db.ts open() registers a reader of the kept values: baseConfig's one-second check calls it, so a long-running process sees `dobby update defaults accept` made from another terminal. */
let readPinsFrom: (() => Record<string, unknown> | undefined) | undefined
export const setPinReader = (f: () => Record<string, unknown> | undefined) => { readPinsFrom = f }
function applyPins(cfg: Config): Config {
  for (const [key, v] of Object.entries(pins)) {
    const path = key.split("."), next = merge(cfg, path.reduceRight<unknown>((acc, k) => ({ [k]: acc }), v)) as Config
    if (Schema.shape[path[0] as keyof Config]?.safeParse(next[path[0] as keyof Config]).success) cfg = next // a value the schema no longer accepts is dropped
  }
  return cfg
}

type Load = { config: Config; warnings: string[]; sources: string[] }
/** Merge defaults < repo file < private file. A file that does not parse or validate is skipped with a warning (the layers below stay in force). */
export function loadConfig(o: { repo?: string; private?: string | null; home?: string; platform?: NodeJS.Platform } = {}): Load {
  const env = process.env
  // tests run on the owner's values (tests/fixtures/owner-config.json) unless one points DOBBY_CONFIG elsewhere
  const priv = o.private !== undefined ? o.private : privateConfigPath(env)
  let cfg = applyPins(defaults(o.home, o.platform))
  const warnings: string[] = [], sources = ["defaults"]
  for (const [path, tighten] of [[o.repo ?? repoPath(), true], [priv, false]] as const) {
    if (!path || !existsSync(path)) continue
    try {
      const raw = JSON.parse(readFileSync(path, "utf8"))
      if (!isObj(raw)) throw new Error("expected a JSON object")
      if (isObj(raw.scout)) { raw.coach = { ...raw.scout, ...(isObj(raw.coach) ? raw.coach : {}) }; delete raw.scout } // the old name of Coach's keys: scout.* still works as an alias
      for (const w of unknownKeys(raw, Schema)) warnings.push(`${path}: ${w}`)
      const old = isObj(raw.build) ? raw.build.unsandboxedExtract : undefined
      if (old !== undefined) warnings.push(`${path}: build.unsandboxedExtract is now build.installPhases (auto = two, off = one): rename it`)
      const next = merge(cfg, raw) as Config
      // A bad value drops only its own top-level key (the layer below keeps it), not the whole file.
      for (const k of Object.keys(Schema.shape) as (keyof Config)[]) {
        const v = k in raw && Schema.shape[k].safeParse(next[k])
        if (!v || v.success) continue
        warnings.push(...v.error.issues.map((i) => `${path}: ${describeIssue(i, k, next[k])}`))
        ;(next as Record<string, unknown>)[k] = cfg[k]
      }
      if (tighten) for (const k of SAFETY) next[k] = [...new Set([...cfg[k], ...((raw[k] as string[] | undefined) ?? [])])]
      if (tighten) next.safety = tightenSafety(cfg.safety, next.safety)
      if (tighten && next.experiments) next.experiments = next.experiments.map((e) => ({ ...e, allowProtected: false, metrics: e.metrics?.filter((m) => !m.command) })) // a checked-in file may not unlock protected keys or run commands
      if (tighten && cfg.guard?.readers === "off" && next.guard?.readers === "worktree") next.guard = { ...next.guard, readers: "off" } // a checked-in file may not loosen the readers
      if (tighten && next.guardMode === "denylist") next.guardMode = cfg.guardMode // a checked-in file may only tighten the guard, like the safety keys
      const r = Schema.safeParse(next)
      if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
      cfg = r.data
      sources.push(path)
    } catch (e) {
      warnings.push(`${path} ignored: ${(e as Error).message}`)
    }
  }
  if (cfg.clientProjects.length && !cfg.clientWords.length) warnings.push("clientProjects is set but clientWords is empty: file paths and tickets named couple, rsvp or invite no longer count as client work (run dobby migrate to keep them, or set clientWords)")
  return { config: cfg, warnings, sources }
}

/** Print warnings only when they differ from the last printed set (a hash in `file`), so a job that ticks every minute says it once. */
export function warnOnce(warnings: string[], file: string, print: (s: string) => void = console.error) {
  const hash = warnings.length ? createHash("sha1").update(warnings.join("\n")).digest("hex") : ""
  try {
    if ((existsSync(file) ? readFileSync(file, "utf8") : "") === hash) return
    if (hash) mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, hash)
    else rmSync(file)
  } catch {} // no writable data dir: print every time rather than stay silent
  for (const w of warnings) print(`config: ${w}`)
}

let cached: Config | undefined
let pinned = false // setConfig(c): a test's own config, never reloaded
let stamp = "", checkedAt = 0
const stampOf = () => [repoPath(), privateConfigPath(process.env)].map((f) => { try { return statSync(f).mtimeMs } catch { return 0 } }).join(":")
/**
 * The merged config. Loaded once, then reloaded when a config file changes (checked at most once a second): a long-running process
 * (the dashboard, the tick loop) must see `dobby config set` from another terminal, not the value it started with.
 * Warnings go to stderr, once per change.
 */
export function config(): Config {
  return overlay.getStore() ?? baseConfig()
}
/** Run `fn` with `c` as the config for everything it starts (an experiment arm applied: src/experiments.ts). */
export const withConfig = <T>(c: Config, fn: () => T): T => overlay.run(c, fn)
/** The merged config without any experiment arm: what every ticket outside an experiment sees. */
export function baseConfig(): Config {
  if (cached && !pinned && Date.now() - checkedAt > 1000) { checkedAt = Date.now(); const p = readPinsFrom?.(); if (p) setDefaultPins(p); if (stampOf() !== stamp) cached = undefined }
  if (cached) return cached
  stamp = stampOf(); checkedAt = Date.now()
  const l = loadConfig()
  if (!process.env.NODE_TEST_CONTEXT) warnOnce(l.warnings, `${process.env.DOBBY_DIR ?? expand(l.config.paths.data)}/config-warnings.sha`)
  return (cached = l.config)
}
/** Tests: use this config (undefined = load again on next use). */
export const setConfig = (c?: Config) => { cached = c; pinned = !!c }

// ---- time in the configured zone ---------------------------------------------------
const fmts = new Map<string, Intl.DateTimeFormat>()
/** Milliseconds the configured zone is ahead of UTC at `ms` (Asia/Kolkata: 19_800_000, always). */
export function tzOffset(ms = Date.now(), tz = config().timezone) {
  const f = fmts.get(tz) ?? fmts.set(tz, new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })).get(tz)!
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, Number(x.value)]))
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}
/** A Date whose getUTC* fields read the configured zone's wall clock. */
export const zoned = (ms = Date.now()) => new Date(ms + tzOffset(ms))
/** "2026-10-27 21:04:07 +05:30": wall clock in the configured zone with its offset, for log lines (status shows the same zone). */
export function logStamp(ms = Date.now()) {
  const o = tzOffset(ms), a = Math.abs(o) / 60_000
  return `${zoned(ms).toISOString().slice(0, 19).replace("T", " ")} ${o < 0 ? "-" : "+"}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`
}
export const zonedDay = (ms = Date.now()) => zoned(ms).toISOString().slice(0, 10)
/** Start of an N-day window: midnight (configured zone) of the oldest of the N days ending today, so "7 days" means the same 7 calendar days as the per-day bars. */
export const windowStart = (days: number, now = Date.now()) => { const s = now - (days - 1) * 86_400_000; return s - (zoned(s).getTime() % 86_400_000) }
/** Quiet hours (default 23:00-08:00): still sent at once, but silent. */
export const quietAt = (hour: number, q = config().quietHours) => (q.start > q.end ? hour >= q.start || hour < q.end : hour >= q.start && hour < q.end)

// ---- chat messages (config chat.*) ------------------------------------------------
type ChatCfg = Required<NonNullable<Config["chat"]>>
/** A new install's chat: the five defaults are on, every optional kind of message is off. */
export const CHAT_DEFAULTS: Omit<ChatCfg, "platform"> = { ticketThreads: false, statusLine: false, commentary: false, fixRounds: false, deployedPost: false, morningCards: false, eveningDigest: false, usagePost: false, selfFixNotes: false, stuckPings: false, board: "live", briefMaxLines: 15 }
/** What `dobby migrate` writes for a setup from before chat.*: every message it sent stays (the detailed status board, no brief limit). */
export const CHAT_LEGACY: Omit<ChatCfg, "platform"> = { ticketThreads: true, statusLine: true, commentary: true, fixRounds: true, deployedPost: true, morningCards: true, eveningDigest: true, usagePost: true, selfFixNotes: true, stuckPings: true, board: "status", briefMaxLines: 0 }
/** One chat.* setting, its default when unset. */
export const chatSetting = <K extends keyof typeof CHAT_DEFAULTS>(k: K, c: Pick<Config, "chat"> = config()): (typeof CHAT_DEFAULTS)[K] => (c.chat?.[k] ?? CHAT_DEFAULTS[k]) as (typeof CHAT_DEFAULTS)[K]

/** `gh pr merge` flags from config.github: squash and delete the branch unless the owner set otherwise. */
export function mergeFlags(c: Pick<Config, "github"> = config()): string[] {
  return [`--${c.github.mergeMethod ?? "squash"}`, ...(c.github.deleteBranch === false ? [] : ["--delete-branch"])]
}

/** billing.planSince as epoch ms (0 = unset or unreadable): usage readings before it came from the old plan size. */
export const planSinceMs = (c: Pick<Config, "billing"> = config()) => Date.parse(c.billing?.planSince ?? "") || 0
