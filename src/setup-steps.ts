// The steps of `dobby init` as plain functions: no prompts, no printing. The terminal (setup.ts) and the browser (dashboard-setup.ts) call the same ones.
// Nothing here takes a command, flag or path from a person: commands come from detection (detect.ts), the fixed tool list (tools.ts) and installJobs.
import { smallest } from "./sizes.ts"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, resolve, sep } from "node:path"
import { basics, type Check } from "./checks.ts"
import { config, configDir, startingSizes, STARTING_WEEK_CAP, isProjectDraft, localZone, privatePath, projectsDir, zoneLabel } from "./config.ts"
import { detectRepo, draftFor, type Detected } from "./detect.ts"
import { areaLines, detectWorkspaces, relatedRepos } from "./workspaces.ts"
import { readSecrets } from "./notify.ts"
import { detect, enabled, INFO, installPlan, TOOLS, type Tool } from "./tools.ts"
import type { DB } from "./db.ts"

export type Issue = { number: number; title: string; body: string; labels: { name: string }[] }
export const expand = (s: string) => s.replace(/^~(?=\/|$)/, homedir())
export const tidy = (s: string) => s.replace(new RegExp(`^${homedir()}`), "~")
/** A project name from a folder name: letters, digits, _ - and dots; anything else (a space) becomes one dash. */
export const slugName = (folder: string) => folder.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo"
export const repoName = (d: Detected) => slugName(basename(d.dir))

/** `--projects` values as absolute folders (`.` and `~/x` included). A flag with no folder after it is an error, never the default. */
export function projectFolders(args: string[]): string[] {
  const out: string[] = []
  args.forEach((x, i) => {
    if (x !== "--projects") return
    const v = args[i + 1]
    if (!v || v.startsWith("--")) throw new Error("--projects needs a folder, like --projects ~/code")
    for (const f of v
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean))
      out.push(resolve(expand(f)))
  })
  return out
}

export type GhRun = (args: string[]) => { ok: boolean; out: string }
const realGh: GhRun = (args) => {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 20_000 })
  return { ok: r.status === 0, out: r.stdout ?? "" }
}
/** The repo a GitHub fork was made from ("owner/name"), or null when `remote` is not a fork or gh cannot say. */
export function forkParent(remote: string, gh: GhRun = realGh): string | null {
  const r = gh(["repo", "view", remote, "--json", "isFork,parent"])
  try {
    const j = JSON.parse(r.out) as { isFork?: boolean; parent?: { nameWithOwner?: string; name?: string; owner?: { login?: string } } | null }
    const p = j.parent
    const slug = p?.nameWithOwner ?? (p?.owner?.login && p.name ? `${p.owner.login}/${p.name}` : "")
    return r.ok && j.isFork && /^[\w.-]+\/[\w.-]+$/.test(slug) ? slug : null
  } catch {
    return null
  }
}
/** The one question asked about a fork, for the terminal and the browser alike. "fork" keeps today's behaviour. */
export const forkAsk = (name: string, remote: string, parent: string) => ({
  question: `${name} is a fork of ${parent}. Send pull requests and first-ticket issues to:`,
  options: [
    { value: "fork" as const, label: `Your fork (${remote})` },
    { value: "upstream" as const, label: `The original (${parent})` },
  ],
})

/** Open issues that are small and say when they are done, best first: a done rule, a bug or starter label, a short body. */
export function rankIssues(xs: Issue[]): Issue[] {
  const skip = /question|discussion|wontfix|duplicate|epic|design|owner/i
  const clear = /done when|acceptance|expected|steps to reproduce|- \[ \]/i
  const score = (i: Issue) => (clear.test(i.body) ? 0 : 1000) + (i.labels.some((l) => /good first issue|bug/i.test(l.name)) ? 0 : 500) + Math.min(i.body.length, 499)
  return xs.filter((i) => i.body.trim().length >= 40 && !i.labels.some((l) => skip.test(l.name)) && !/^owner:/i.test(i.title)).sort((a, b) => score(a) - score(b))
}

/** Existing values win: setup fills in what is missing and never overwrites a value the user set. */
export function fillConfig(have: Record<string, unknown>, add: Record<string, unknown>): Record<string, unknown> {
  const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
  const out = { ...have }
  for (const [k, v] of Object.entries(add)) out[k] = !(k in out) ? v : obj(out[k]) && obj(v) ? fillConfig(out[k] as Record<string, unknown>, v) : out[k]
  return out
}

/** Steps 1-2: the machine checks and sign-ins. */
export const checkMachine = (o: Parameters<typeof basics>[0] = {}): Promise<Check[]> => basics({ apiKeyMode: config().billing?.mode === "apiKey", ...o })
export const blockingChecks = (rows: Check[]) => rows.filter((r) => r.required && !r.ok && r.name !== "config")
export const loginOf = (rows: Check[]) => /signed in as (\S+)/.exec(rows.find((r) => r.name === "GitHub sign-in")?.detail ?? "")?.[1] ?? ""

/** Folders people keep repos in. Only the ones that exist are looked at. */
export const COMMON_ROOTS = ["~/projects", "~/code", "~/dev", "~/src", "~/work", "~/Developer", "~/repos", "~/GitHub"]

/** The folders to look in: the configured one(s), then the common ones that exist; each once. */
export function defaultRoots(cfg: { paths: { projects: string; projectRoots?: string[] } } = config(), exists: (d: string) => boolean = (d) => existsSync(d)): string[] {
  const seen = new Set<string>(),
    out: string[] = []
  for (const r of [cfg.paths.projects, ...(cfg.paths.projectRoots ?? []), ...COMMON_ROOTS]) {
    const key = expand(r).replace(/\/+$/, "")
    if (seen.has(key) || !exists(key)) continue
    seen.add(key)
    out.push(tidy(key))
  }
  return out
}

/** `p` resolved to a real path inside the home folder (a symlink that leads out is refused), or the plain reason it is not. */
export function insideHome(p: unknown, home = homedir()): { ok: true; dir: string } | { ok: false; reason: string } {
  if (typeof p !== "string" || !p.trim() || p.includes("\0") || p.length > 500) return { ok: false, reason: "That is not a folder path." }
  const abs = resolve(expand(p.trim()))
  let real: string, root: string
  try {
    real = realpathSync(abs)
    root = realpathSync(home)
  } catch {
    return { ok: false, reason: `${tidy(abs)} does not exist.` }
  }
  if (!real.startsWith(root + sep)) return { ok: false, reason: "That folder is outside your home folder." }
  if (!statSync(real).isDirectory()) return { ok: false, reason: `${tidy(real)} is not a folder.` }
  return { ok: true, dir: real }
}
/** A folder to look in. Nothing in it is read until it is listed. */
export const checkRoot = insideHome
/** One repo by path: inside home, a folder with .git and a GitHub remote. Detection only reads its files; nothing is run. */
export function checkRepoPath(p: unknown, o: { home?: string; detectOne?: (dir: string) => Detected } = {}): { ok: true; d: Detected } | { ok: false; reason: string } {
  const r = insideHome(p, o.home)
  if (!r.ok) return r
  if (!existsSync(`${r.dir}/.git`)) return { ok: false, reason: `${tidy(r.dir)} is not a git repo (no .git folder).` }
  const d = (o.detectOne ?? detectRepo)(r.dir)
  return d.remote
    ? { ok: true, d }
    : {
        ok: false,
        reason:
          d.skip === "ghe"
            ? "GitHub Enterprise isn't supported yet."
            : d.skip === "name"
              ? `${tidy(r.dir)} has a GitHub remote named ${d.remoteName}; Dobby only uses origin.`
              : `${tidy(r.dir)} has no GitHub remote.`,
      }
}

export type Scan = { repos: Detected[]; skipped: { name: string; why: "ghe" | "other" | "none" | "name" | "dup"; note?: string; old?: string }[] }
/**
 * Step 3: git repos with a GitHub remote in every folder, together, one or two levels down (`~/code/repo`, `~/code/org/repo`), plus the
 * current folder when it is a repo; a repo found twice (same folder or same name) is listed once. Repos without a GitHub remote are counted in `skipped`.
 */
export function scanRepos(roots: string | string[], detectOne: (dir: string) => Detected = detectRepo, o: { cwd?: string; home?: string } = {}): Scan {
  const seenDir = new Set<string>(),
    seenName = new Set<string>(),
    repos: Detected[] = [],
    skipped: Scan["skipped"] = []
  const take = (dir: string) => {
    const n = slugName(basename(dir))
    if (!isProjectDraft(`${n}.md`)) return // a name must be safe as a file name: letters, digits, _ - and single dots
    let key = dir
    try {
      key = realpathSync(dir)
    } catch {}
    if (seenDir.has(key)) return
    if (seenName.has(n)) {
      skipped.push({ name: n, why: "dup", note: `${basename(dirname(dir))}/${n}` })
      return
    }
    seenDir.add(key)
    const d = detectOne(dir)
    if (!d.remote) {
      skipped.push({ name: n, why: d.skip ?? "none", ...(d.remoteName ? { note: d.remoteName } : {}), ...(d.oldOrigin ? { old: d.oldOrigin } : {}) })
      return
    }
    seenName.add(n)
    repos.push(d)
  }
  const kids = (dir: string, links: boolean) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => (e.isDirectory() || (links && e.isSymbolicLink())) && !e.name.startsWith(".") && e.name !== "node_modules")
        .map((e) => e.name)
        .sort()
    } catch {
      return []
    }
  }
  if (o.cwd && existsSync(`${o.cwd}/.git`) && insideHome(o.cwd, o.home).ok) take(o.cwd)
  for (const root of [roots].flat()) {
    const r = expand(root)
    if (!existsSync(r)) continue
    if (existsSync(`${r}/.git`)) take(r)
    for (const n of kids(r, true)) {
      const dir = `${r}/${n}`
      if (existsSync(`${dir}/.git`)) take(dir)
      else for (const m of kids(dir, false)) if (existsSync(`${dir}/${m}/.git`)) take(`${dir}/${m}`)
    }
  }
  return { repos, skipped }
}
export const findRepos = (roots: string | string[], detectOne?: (dir: string) => Detected, o?: { cwd?: string; home?: string }): Detected[] => scanRepos(roots, detectOne, o).repos

/** What to tell the owner about repos that were left out: plain text, and the command that fixes it when there is one. */
export function skippedRows(skipped: Scan["skipped"]): { text: string; fix: string | null }[] {
  const list = (xs: string[]) => (xs.length > 8 ? `${xs.slice(0, 8).join(", ")} and ${xs.length - 8} more` : xs.join(", "))
  const repos = (n: number) => `${n} repo${n === 1 ? "" : "s"}`
  const of = (why: string) => skipped.filter((x) => x.why === why)
  const plain = skipped.filter((x) => x.why === "none" || x.why === "other").map((x) => x.name),
    ghe = of("ghe").map((x) => x.name),
    named = of("name")
  const rows = (xs: typeof named) =>
    xs
      .slice(0, 8)
      .map((x) => ({ text: `Skipped ${x.name}: its GitHub remote is ${x.note}, not origin.`, fix: `${x.old ? `git remote rename origin ${x.old} && ` : ""}git remote rename ${x.note} origin` }))
  return [
    ...(plain.length ? [{ text: `Skipped ${repos(plain.length)} without a GitHub remote: ${list(plain)}`, fix: null }] : []),
    ...(ghe.length ? [{ text: `GitHub Enterprise isn't supported yet. Skipped ${repos(ghe.length)}: ${list(ghe)}`, fix: null }] : []),
    ...rows(named),
    ...(named.length > 8 ? [{ text: `and ${named.length - 8} more repos whose GitHub remote is not named origin`, fix: null }] : []),
    ...of("dup").map((x) => ({ text: `Skipped ${x.name} (${x.note}): a project named ${x.name} already exists`, fix: null })),
  ]
}
/** The same rows as one plain line each (the terminal). */
export const skippedLines = (skipped: Scan["skipped"]): string[] => skippedRows(skipped).map((r) => (r.fix ? `${r.text} Rename it with: ${r.fix}` : r.text))

/** Draft projects/<name>.md for each repo that passed, unless the repo or the drafts folder already has one. */
export function saveRepos(
  ready: Detected[],
  root: string,
  testsOff: (d: Detected) => boolean = () => false,
  again: (d: Detected) => boolean = () => false,
  more: (d: Detected) => { extra?: Record<string, string>; goals?: string } = () => ({}),
  wrote: string[] = [],
): Record<string, string[]> {
  const drafts = projectsDir() || `${root}projects`
  mkdirSync(drafts, { recursive: true })
  const related = relatedRepos(ready.map((d) => ({ name: repoName(d), dir: d.dir, remote: d.remote })))
  for (const d of ready) {
    const f = `${drafts}/${repoName(d)}.md`
    if ((again(d) || !existsSync(f)) && !existsSync(`${d.dir}/dobby.md`) && !existsSync(`${d.dir}/foreman.md`)) {
      writeFileSync(
        f,
        draftFor(repoName(d), testsOff(d) ? { ...d, test: null } : d, tidy(d.dir), {
          testsOff: testsOff(d),
          areas: areaLines(detectWorkspaces(d.dir, d.pm)),
          related: related[repoName(d)],
          ...more(d),
        }),
      )
      wrote.push(repoName(d))
    }
  }
  return related // every repo is drafted with the same priority, so repos that work together share the plan evenly; priority: in a project file changes it
}

/** Step 4: is the Discord bot token set (never the token itself). */
export const chatStatus = (secrets: Record<string, string> = readSecrets()) => ({ discordToken: !!secrets.DISCORD_BOT_TOKEN })

/** Step 4b: the five agent tools. graphify and rtk install with a fixed command; caveman and ponytail are text rules (on by default); jev is paid and needs a key in secrets.env. */
export type ToolRow = { name: Tool; what: string; on: boolean; found: boolean; install: string[] | null; note: string }
export function toolRows(found: (t: Tool) => boolean = detect, on: (t: Tool) => boolean = (t) => enabled(t), have?: (bin: string) => boolean): ToolRow[] {
  return TOOLS.map((name) => ({
    name,
    what: INFO[name].what,
    on: on(name),
    found: found(name),
    install: name === "graphify" || name === "rtk" ? installPlan(name, have).cmds : null,
    note:
      name === "caveman" || name === "ponytail"
        ? "text rules, nothing to install"
        : name === "jev"
          ? "paid, needs JEV_API_KEY in secrets.env"
          : (name === "graphify" || name === "rtk") && installPlan(name, have).note
            ? installPlan(name, have).note!
            : "free",
  }))
}
export const INSTALLABLE = ["graphify", "rtk"] as const
export const toolsMissing = (found: (t: Tool) => boolean = detect) => INSTALLABLE.filter((t) => !found(t))
export type RunCmd = (cmd: string) => { ok: boolean; out: string }
const realCmd: RunCmd = (cmd) => {
  const r = spawnSync(cmd, { shell: true, encoding: "utf8", timeout: 10 * 60_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` }
}
/** Runs the fixed install commands of one tool. Any other name is refused. */
export function installTool(name: string, run: RunCmd = realCmd, have?: (bin: string) => boolean): { name: string; results: { cmd: string; ok: boolean; last: string }[] } {
  if (!(INSTALLABLE as readonly string[]).includes(name)) throw new Error(`${name} has nothing to install here (${INSTALLABLE.join(", ")})`)
  const plan = installPlan(name as "graphify" | "rtk", have)
  if (!plan.cmds.length) throw new Error(plan.note ?? `${name} cannot be installed here`)
  return {
    name,
    results: plan.cmds.map((cmd) => {
      const r = run(cmd)
      return { cmd, ok: r.ok, last: r.out.trim().split("\n").pop()?.slice(0, 200) ?? "" }
    }),
  }
}

export const PRESETS = ["strict", "balanced", "autonomous"] as const
export const AUTOS = ["off", "drafts", "on"] as const
export const DEPLOYS = ["ask", "auto"] as const
export type Settings = { preset: (typeof PRESETS)[number]; auto: (typeof AUTOS)[number]; deploy: (typeof DEPLOYS)[number]; weekCap?: number; learn?: boolean }

export { STARTING_WEEK_CAP }
/** Setup's one question about the builder learning from review findings (owner decision 2026-11-29). Yes is the default answer. */
export const LEARN_QUESTION =
  "Let the builder learn from what the reviewer finds? It sees past review findings and your REVIEW.md rules before the PR opens, checks its own diff once, and fix rounds get only the findings. Fewer review rounds; a little more setup per build."
/** The settings a yes sets; a no sets none of them. saveSettings keeps any value the user already set. */
export const LEARN_SETTINGS = { builderChecklist: true, selfCheck: true, fixRoundScope: "findings", review: { traceMisses: true, ruleMining: "observe", failureRules: "observe" } }
/** Setup's weekly-cap question. */
export const WEEK_CAP_QUESTION = "How much of your weekly Claude use can Dobby have? The rest stays yours."
/** What setup says about the weekly cap: a cap already set is kept; --yes names the starting value and how to change it; asked = nothing more. */
export const weekCapLine = (kept: number | undefined, yes?: boolean) =>
  kept !== undefined ? `Kept your weekly cap: ${kept}%` : yes ? `Dobby can use up to ${STARTING_WEEK_CAP}% of your weekly Claude use. Change it: dobby config set pacing.weekCap <percent>` : ""

/** Step 5: write the settings (existing values kept) to the private config, mode 0600. `login` and `remotes` come from the checks and the repos that passed. */
export function saveSettings(
  s: Settings,
  who: { login: string; remotes: string[]; projects?: string[]; mergeMethod?: string; have?: Record<string, unknown> },
  file = privatePath(),
): { have: Record<string, unknown>; kept: boolean } {
  const tz = localZone()
  const owners = [...new Set([who.login, ...who.remotes.map((r) => r.split("/")[0])].filter(Boolean))]
  const have = who.have ?? (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {})
  const { review: _learnReview, ...learn } = LEARN_SETTINGS // review keys merge into review below, a second `review` key would replace review.auto
  const next = fillConfig(have, {
    timezone: tz,
    timezoneLabel: zoneLabel(tz),
    github: { owner: who.login, accounts: owners, ...(who.mergeMethod ? { mergeMethod: who.mergeMethod } : {}) },
    safety: { preset: s.preset, deploy: s.deploy },
    pacing: { weekCap: s.weekCap ?? STARTING_WEEK_CAP },
    sizes: startingSizes(),
    ...(s.learn ? learn : {}),
    review: { auto: s.auto, ...(s.learn ? LEARN_SETTINGS.review : {}) },
  }) // sizes: the shipped starting list (sizes.defaults.json) with the starting ticket budgets becomes the user's own, kept if they already have one
  // explicit folders are the owner's choice: the first replaces paths.projects, the rest are kept in paths.projectRoots so a later run finds them
  if (who.projects?.length) next.paths = { ...(next.paths as object), projects: who.projects[0], ...(who.projects.length > 1 ? { projectRoots: who.projects.slice(1) } : {}) }
  mkdirSync(file.replace(/\/[^/]*$/, "") || ".", { recursive: true })
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return { have, kept: !!have.timezone }
}

/** Step 7: the smallest open issues the owner wrote (never other people's: a public repo lets anyone open one, and its body becomes the builder's instructions). */
export type Candidate = { project: string; remote: string; number: number; title: string; body: string }
export type GhIssues = (remote: string) => string
export const issueArgs = (remote: string) => ["issue", "list", "-R", remote, "--state", "open", "--author", "@me", "--limit", "50", "--json", "number,title,body,labels"]
const realIssues: GhIssues = (remote) => spawnSync("gh", issueArgs(remote), { encoding: "utf8" }).stdout
export function firstTicketCandidates(repos: Detected[], issues: GhIssues = realIssues): Candidate[] {
  return repos.flatMap((d) => {
    try {
      return rankIssues(JSON.parse(issues(d.upstream ?? d.remote!)))
        .slice(0, 3)
        .map((i) => ({ project: repoName(d), remote: d.upstream ?? d.remote!, number: i.number, title: i.title, body: i.body }))
    } catch {
      return []
    }
  })
}
/** Adds the candidate as a ticket (ready unless `status` says otherwise) and returns its id. */
export async function addCandidate(db: DB, c: Candidate, status?: string): Promise<number> {
  const { addTicket } = await import("./lib.ts")
  return addTicket(db, { project: c.project, title: `${c.title} (#${c.number})`.slice(0, 200), done_when: c.body.slice(0, 2000), size: smallest(), status }).id
}
/** Adds the candidate as a ticket and queues it. Returns the queue message. */
export async function queueCandidate(db: DB, c: Candidate): Promise<string> {
  const { queueTicket } = await import("./lib.ts")
  return queueTicket(db, await addCandidate(db, c))
}

/** No small issue fits: one new test file is the safest first ticket (it adds a file, changes nothing else, and the project's own tests must pass). */
export function testTicket(d: Detected): { project: string; title: string; done_when: string } {
  return {
    project: repoName(d),
    title: "Add one test for a function that has none",
    done_when:
      "Exactly one new test file is added, next to the project's existing tests and in the same style, testing one existing function that has no test. No other file changes. The project's test command passes.",
  }
}
/** The watched first run ends with this line, whatever the PR link is. `paused` = merges are paused (setup pauses them on a fresh install). */
export const firstRunEnd = (status: string, pr: string | null, paused: boolean) =>
  `${status === "shipped" || pr ? `Draft PR: ${pr ?? "(no link found: run gh pr list)"}` : `The run ended with the ticket ${status}: see dobby show`}\n${paused ? "not merged, merges stay paused until you run dobby resume merges" : "Not merged by this run: the merge follows your safety setting (dobby config get safety.preset)."}`
export { configDir }

/** The body of a project file from the onboarder's rules block (Goal to Specialists). `prose` is a verify description that moved out of the verify line. */
export const rulesText = (r: Record<string, string>, prose = "") =>
  `## Goal (from the docs, you confirm)\n${r.goal}\nDeadline: ${r.deadline}\n\n## Scope now\n${r.scope}${prose ? `\nVerify note from onboarding: ${prose}` : ""}\n\n## Agents may do on their own\n${r.may_do}\n\n## Always ask me\n${r.always_ask}\n\n## Specialists\n${r.specialists}\n`

/**
 * After setup's draft is saved: put the onboarder's goal and rules into it (null = onboarding failed, the draft keeps its placeholder).
 * Unless `yes`, or always when there are no rules, `confirmed: false` is added so no ticket is built until the owner runs `dobby confirm`. Returns whether the file changed.
 */
export function applyRules(file: string, rules: Record<string, string> | null, yes = false): boolean {
  const src = readFileSync(file, "utf8"),
    m = /^---\n([\s\S]*?)\n---\n/.exec(src)
  if (!m || !src.includes("(set by onboarding)")) return false // not a draft setup wrote, or already filled in: left alone
  const hold = !yes || !rules,
    tests = /\n(Tests are off:[^\n]*)\n/.exec(src)?.[1]
  const body = rules ? rulesText(rules) : `## Goal\n(set by onboarding)\n`
  writeFileSync(file, `---\n${m[1]}${hold && !/^confirmed:/m.test(m[1]) ? "\nconfirmed: false" : ""}\n---\n${body}${tests ? `\n${tests}\n` : ""}`)
  return true
}

/** `dobby setup --agent`: the one short block addressed to the onboarding agent. At most 7 lines under 80 columns, no colour, no paths or tokens. */
export function agentBlock(rows: Check[], repos: number): string {
  const row = (n: string) => rows.find((r) => r.name === n)
  const login = loginOf(rows),
    key = row("API key"),
    claudeOk = key ? key.ok : !!row("Claude sign-in")?.ok
  const ok = [login ? `GitHub ${login}` : "", claudeOk ? (key ? "Anthropic API key" : "Claude plan") : ""].filter(Boolean)
  const fix = blockingChecks(rows)
    .map((r) => r.name)
    .join(", ")
  return [
    "Dobby setup: checks done.",
    ...(ok.length ? [`Signed in: ${ok.join(" · ")}`] : []),
    ...(login ? [] : ["GitHub: not signed in"]),
    ...(claudeOk ? [] : ["Claude: not signed in"]),
    repos ? `Repos found: ${repos}` : "Repos found: 0. Ask the user where their code lives.",
    ...(fix ? [`Fix first: ${fix}`.slice(0, 79)] : []),
    "You are onboarding a new Dobby user. Read the guide before asking them",
    "anything: dobby docs agent-setup",
  ].join("\n")
}
