// Setup as a plan: `dobby setup --plan` prints what setup finds and would ask as JSON; `dobby setup --apply plan.json` writes it.
// The MCP tool dobby_setup calls these same two functions. The work itself is setup-steps.ts (the terminal and browser setup use it too):
// this file only shapes it as data. Values the user already set are kept, project files that exist are kept, so apply is safe to run twice.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Check } from "./checks.ts"
import { privatePath, type Config } from "./config.ts"
import type { DB } from "./db.ts"
import type { Detected } from "./detect.ts"
import { setPause } from "./pause.ts"
import { CATEGORIES, EVERY_MERGE, PRESET_NAMES, PRESETS } from "./presets.ts"
import { unsafeReason } from "./setup-help.ts"
import {
  blockingChecks,
  checkMachine,
  checkRepoPath,
  defaultRoots,
  loginOf,
  repoName,
  saveRepos,
  saveSettings,
  scanRepos,
  skippedLines,
  LEARN_QUESTION,
  STARTING_WEEK_CAP,
  WEEK_CAP_QUESTION,
} from "./setup-steps.ts"

/**
 * How setup treats each top-level config key. ask = one of setup's few questions; guess = setup fills it from this machine (time zone,
 * GitHub login, folders); default = the shipped value is right for most people; advanced = tuning, change only with a reason.
 * tests/setup-plan.test.ts fails when a key of the config schema has no tier here.
 */
export type Tier = "ask" | "guess" | "default" | "advanced"
const tier = (t: Tier, keys: string) =>
  keys
    .split(/\s+/)
    .filter(Boolean)
    .map((k) => [k, t] as const)
export const TIERS = Object.fromEntries([
  ...tier("ask", "chat pacing safety"),
  ...tier("guess", "timezone timezoneLabel github paths sizes billing builders appStart"),
  ...tier(
    "default",
    `quietHours eveningPostHour board clientNames clientProjects clientWords publicWords tools discord providers review ticketBudget notify mcp stats
    autoUpdate dashboard installDomains gates appUrl qaBrowser merge deployFrom backgroundJobs costComment goals inbox standup models efforts`,
  ),
  ...tier(
    "advanced",
    `frontDeskDenyMcp watchJobs runErrors usageSource usageAlerts eval evalReview verifyBoard triage watch blockedTitles blockedRouting selfProject
    coach lessons graphifyQueryBudget jevMergeFloor pm lead privacy retryLimit retry split sizing transcriptRetentionDays tmpRetentionHours sandboxTmpDir
    tmpPrefixes tmpWarnEntries needsYouCleanMinutes shipMergedPrs shipMergedMinutes builderContextCeiling ceilingSplitAfter dedupeReads handoffAtContext handoffMaxOverlap
    handoffMaxRuns splitBeforeBuild guardMode guard shipPreflight sameFailure qaWidths qaPath qaShotBase harnessInstall build setupFailures
    builder worktrees trace verifyCoverage freshRetries flakeRerunCmd appWaitSeconds appEnv flowsDir flowTimeoutSeconds flowsOnlyTouched externalCheck externalCheckReport externalCheckTimeoutSeconds backups
    askBuilderForFlow sendScreenshotToBuilder cacheTtl promptLayout builderSkills builderChecklist selfCheck fixRoundScope builderVerify
    verifySkillTicketAfter verifyStressRuns verifyMaxSeconds verifySkillBootstrap reviewResumeOnMaxTurns buildSkipHooks recoverOutput
    deployOnFailure mergeChecks reviewCap reviewPace api doneWhenRequired doneWhenModel tooVagueAction proofOnPr proofInNotification
    featureMapToTester checkOutputMax experiments expStopMargin expStopAfter watchExperiment migrated onboard usageReport check verify backups feedback`,
  ),
]) as Record<keyof Config, Tier>

type Sure = "high" | "medium" | "low"
type Guess<T> = { value: T; sure: Sure }
export type PlanRepo = {
  name: string
  dir: string
  remote: string
  base: string
  pm: string
  install: Guess<string>
  test: Guess<string | null>
  deploy: Guess<string | null>
  /** Written to the project file only when `use` is true: appStart turns on the app check, migrations turns on migrations at deploy. */
  appStart: Guess<string | null> & { use: boolean }
  migrations: Guess<string | null> & { use: boolean }
  packages: Guess<string[]>
}
export type Question =
  | { key: "repos"; ask: string; options: string[]; answer: string[] }
  | { key: "work"; ask: string; answer: Record<string, string> }
  | { key: "safety"; ask: string; options: { value: string; doAlone: string[]; waitsForYou: string[] }[]; answer: string }
  | { key: "weekCap"; ask: string; min: number; max: number; answer: number }
  | { key: "learn"; ask: string; answer: boolean }
  | { key: "chat"; ask: string; options: string[]; answer: string }
export type Plan = { version: 1; checks: Check[]; repos: PlanRepo[]; skipped: string[]; questions: Question[] }

const json = (f: string) => {
  try {
    return JSON.parse(readFileSync(f, "utf8"))
  } catch {
    return null
  }
}
const MIGRATION_DIRS = ["migrations", "db/migrations", "supabase/migrations", "prisma/migrations", "drizzle", "db/migrate"]
const JS = new Set(["npm", "pnpm", "yarn", "bun"])

/** What detection found for one repo, with how sure each guess is: high = read from a file that says so, medium = a convention, low = nothing found. */
export function guesses(d: Detected): Omit<PlanRepo, "name" | "dir" | "remote" | "base" | "pm"> {
  const pkg = JS.has(d.pm) ? json(join(d.dir, "package.json")) : null
  const s = (pkg?.scripts ?? {}) as Record<string, string>
  const run = (n: string) => (d.pm === "npm" ? `npm run ${n}` : `${d.pm} run ${n}`)
  const start = s.dev ? run("dev") : s.start ? run("start") : null
  const mig = MIGRATION_DIRS.find((m) => existsSync(join(d.dir, m)))
  const sql = (m: string) => {
    try {
      return readdirSync(join(d.dir, m), { recursive: true }).some((f) => String(f).endsWith(".sql"))
    } catch {
      return false
    }
  }
  // monorepo packages: package.json workspaces or pnpm-workspace.yaml; "dir/*" patterns are expanded one level to folders with a package.json
  const ws: string[] = [pkg?.workspaces ?? []]
    .flat()
    .concat(pkg?.workspaces?.packages ?? [])
    .filter((x: unknown) => typeof x === "string")
  if (existsSync(join(d.dir, "pnpm-workspace.yaml"))) ws.push(...[...readFileSync(join(d.dir, "pnpm-workspace.yaml"), "utf8").matchAll(/^\s*-\s*["']?([^"'\s#]+)/gm)].map((m) => m[1]))
  const packages = ws
    .flatMap((w) =>
      w.endsWith("/*")
        ? (() => {
            try {
              return readdirSync(join(d.dir, w.slice(0, -2))).map((n) => `${w.slice(0, -2)}/${n}`)
            } catch {
              return []
            }
          })()
        : [w],
    )
    .filter((p) => !p.startsWith("!") && existsSync(join(d.dir, p, "package.json")))
  return {
    install: { value: d.install, sure: d.pm === "none" ? "low" : "high" },
    test: { value: d.test, sure: !d.test ? "low" : pkg ? (s.test ? "high" : "medium") : ["cargo", "go", "maven", "gradle", "mix"].includes(d.pm) ? "high" : "medium" },
    deploy: { value: d.deploy, sure: d.deploy ? "high" : "low" },
    appStart: { value: start, sure: start ? "medium" : "low", use: false },
    migrations: { value: mig ?? null, sure: !mig ? "low" : sql(mig) ? "high" : "medium", use: false },
    packages: { value: packages, sure: packages.length ? "high" : "medium" },
  }
}

/** One preset as two lists: what Dobby merges on its own (a strict review first where it says so) and what waits for your tap. */
export function presetLists(p: (typeof PRESET_NAMES)[number]) {
  const doAlone: string[] = [],
    waitsForYou: string[] = []
  ;(EVERY_MERGE[p] === "owner" ? waitsForYou : doAlone).push("ordinary changes")
  for (const c of CATEGORIES) {
    const a = PRESETS[p][c]
    if (a === "auto") doAlone.push(c)
    else if (a === "review") doAlone.push(`${c} (after a strict review)`)
    else waitsForYou.push(a === "never" ? `${c} (never merged)` : c)
  }
  return { value: p, doAlone, waitsForYou }
}

const privateCfg = (file: string): Record<string, any> => {
  const j = existsSync(file) ? json(file) : null
  return j && typeof j === "object" ? j : {}
}

/** The plan: machine checks, the repos found with their guessed commands, and setup's questions with the recommended answers filled in. Writes nothing. */
export async function makePlan(o: { projects?: string[]; cwd?: string; checks?: Check[]; detectOne?: (dir: string) => Detected; file?: string } = {}): Promise<Plan> {
  const checks = (o.checks ?? (await checkMachine())).filter((r) => r.name !== "config")
  const { repos, skipped } = scanRepos(o.projects?.length ? o.projects : defaultRoots(), o.detectOne, { cwd: o.cwd ?? process.cwd() })
  const have = privateCfg(o.file ?? privatePath())
  const rows: PlanRepo[] = repos.map((d) => ({ name: repoName(d), dir: d.dir, remote: d.remote!, base: d.base, pm: d.pm, ...guesses(d) }))
  return {
    version: 1,
    checks,
    repos: rows,
    skipped: skippedLines(skipped),
    questions: [
      { key: "repos", ask: "Which repos should Dobby work on?", options: rows.map((r) => r.name), answer: rows.filter((r) => r.test.value).map((r) => r.name) },
      { key: "work", ask: "What should Dobby work on in each repo? One line per repo name; leave a repo out to let onboarding read its docs.", answer: {} },
      { key: "safety", ask: "How much may Dobby merge on its own?", options: PRESET_NAMES.map(presetLists), answer: have.safety?.preset ?? "balanced" },
      { key: "weekCap", ask: WEEK_CAP_QUESTION, min: 10, max: 100, answer: have.pacing?.weekCap ?? STARTING_WEEK_CAP },
      { key: "learn", ask: LEARN_QUESTION, answer: true },
      { key: "chat", ask: "Where should Dobby ask you things?", options: ["terminal", "discord", "slack", "telegram"], answer: have.chat?.platform ?? "terminal" },
    ],
  }
}

const CHAT_NEXT: Record<string, string> = {
  discord: "Discord: dobby secrets set DISCORD_BOT_TOKEN, then dobby discord invite and dobby add discord",
  slack: "Slack: dobby secrets set SLACK_BOT_TOKEN and SLACK_APP_TOKEN, then dobby add slack",
  telegram: "Telegram: dobby secrets set TELEGRAM_BOT_TOKEN, then dobby add telegram",
}

/**
 * Writes a plan: project files for the chosen repos (a file that exists is kept), then the settings (a value already set is kept).
 * Every repo folder is checked again (inside home, git, a GitHub remote) and every command passes the same safety check as one typed in setup,
 * because a plan file is edited by hand or by an agent. Chat tokens are never in a plan: the lines returned say which `dobby secrets set` to run.
 */
export async function applyPlan(
  plan: unknown,
  o: { root: string; db?: DB; checks?: () => Promise<Check[]>; home?: string; detectOne?: (dir: string) => Detected; file?: string },
): Promise<{ ok: boolean; lines: string[] }> {
  const p = plan as Plan
  if (!p || p.version !== 1 || !Array.isArray(p.repos) || !Array.isArray(p.questions)) return { ok: false, lines: ["Not a setup plan (version 1). Make one with: dobby setup --plan"] }
  const ans = Object.fromEntries(p.questions.map((q) => [q?.key, q?.answer])) as { repos?: string[]; work?: Record<string, unknown>; safety?: string; weekCap?: number; learn?: boolean; chat?: string }
  const preset = ans.safety ?? "balanced",
    weekCap = ans.weekCap ?? STARTING_WEEK_CAP,
    chat = ans.chat ?? "terminal",
    learn = ans.learn ?? true
  const picked = ans.repos ?? [],
    work = ans.work ?? {}
  if (!(PRESET_NAMES as readonly string[]).includes(preset)) return { ok: false, lines: [`safety must be one of ${PRESET_NAMES.join(", ")}`] }
  if (!Number.isInteger(weekCap) || weekCap < 10 || weekCap > 100) return { ok: false, lines: ["weekCap must be a whole number from 10 to 100"] }
  if (typeof learn !== "boolean") return { ok: false, lines: ["learn must be true or false"] }
  if (!Array.isArray(picked) || picked.some((x) => typeof x !== "string")) return { ok: false, lines: ["repos must be a list of repo names"] }
  // like dobby init: a machine that cannot finish (no GitHub sign-in, no login to save as the owner) writes nothing
  const rows = await (o.checks ?? checkMachine)(),
    blocking = blockingChecks(rows),
    login = loginOf(rows)
  if (blocking.length || !login)
    return { ok: false, lines: [...blocking.map((r) => `${r.name}: ${r.fix}`), ...(login ? [] : ["GitHub login not found: sign in with gh auth login, then apply again."]), "Nothing was written."] }
  const lines: string[] = [],
    ready: Detected[] = [],
    more = new Map<string, { extra: Record<string, string>; goals?: string }>()
  for (const r of p.repos.filter((r) => picked.includes(r?.name))) {
    const c = checkRepoPath(r.dir, { home: o.home, detectOne: o.detectOne })
    if (!c.ok) {
      lines.push(`Skipped ${r.name}: ${c.reason}`)
      continue
    }
    const d = { ...c.d },
      extra: Record<string, string> = {}
    const cmd = (field: string, v: unknown) => {
      // a command from the plan, used only when it passes the safety check
      if (typeof v !== "string") return null
      const why = unsafeReason(v, d.dir)
      if (why) lines.push(`${r.name}: the ${field} command from the plan is not used. ${why}`)
      return why ? null : v.trim()
    }
    d.install = cmd("install", r.install?.value) ?? d.install
    if (r.test?.value === null) d.test = null
    else d.test = cmd("test", r.test?.value) ?? d.test
    if (r.deploy?.value === null) d.deploy = null
    else d.deploy = cmd("deploy", r.deploy?.value) ?? d.deploy
    if (r.appStart?.use) {
      const v = cmd("appStart", r.appStart.value)
      if (v) extra.appStart = v
    }
    if (r.migrations?.use && typeof r.migrations.value === "string") {
      if (/^[\w.-]+(\/[\w.-]+)*$/.test(r.migrations.value) && !r.migrations.value.split("/").includes("..")) extra.migrations = r.migrations.value
      else lines.push(`${r.name}: migrations must be a folder inside the repo; not used.`)
    }
    const w = work[r.name],
      goals = typeof w === "string" ? w.replace(/\s+/g, " ").trim().slice(0, 300) : ""
    more.set(d.dir, { extra, ...(goals ? { goals } : {}) })
    ready.push(d)
  }
  if (!ready.length) return { ok: false, lines: [...lines, "No repo to set up: put at least one repo name in the repos answer."] }
  const wrote: string[] = []
  saveRepos(
    ready,
    o.root,
    (d) => !d.test,
    () => false,
    (d) => more.get(d.dir) ?? {},
    wrote,
  )
  const kept = ready.map(repoName).filter((n) => !wrote.includes(n))
  lines.push(`Projects: ${wrote.length ? `wrote ${wrote.join(", ")}` : "nothing new"}${kept.length ? `; kept the existing files of ${kept.join(", ")}` : ""}`)
  const s = saveSettings({ preset: preset as never, auto: "off", deploy: "ask", weekCap, learn }, { login, remotes: ready.map((d) => d.remote!) }, o.file ?? privatePath())
  lines.push(`Settings saved${s.kept ? " (values you already set are kept)" : ""}: ${o.file ?? privatePath()}`)
  if (o.db && !s.kept) setPause(o.db, { kind: "merges" }, true, "setup") // a first setup, like dobby init: the first merge waits for the owner
  if (o.db && !s.kept) lines.push("Merges are paused until you run: dobby resume merges")
  if (CHAT_NEXT[chat]) lines.push(`Next for chat: ${CHAT_NEXT[chat]}`)
  return { ok: true, lines }
}
