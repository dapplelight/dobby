// App run and click-through flows (#1734). After a ticket's tests pass, Dobby's own process starts the project's app (appStart) in the build's
// worktree, waits for appUrl, runs the project's Playwright flows (flowsDir) as plain code, and stops the app. No model reads any of it: the
// builder is told the trimmed failure text, and the PR gets the steps, the error and the screenshot path. Settings: the app*/flow* keys in
// config.ts, each overridable by a line of the same name in the project's dobby.md. Gates: gates.app and gates.flows (src/gates.ts).
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { Schema, config, type Config } from "./config.ts"
import { clip } from "./notify.ts"
import { fenced } from "./reviewer/proof.ts"
import { loginShell } from "./shell.ts"

import { APP_DEFAULTS, type AppCfg } from "./app-defaults.ts"
export { APP_DEFAULTS, type AppCfg }
/** config key -> AppCfg field (appEnv is handled apart: a map). */
export const KEYS = {
  appStart: "start",
  appUrl: "url",
  appWaitSeconds: "waitSeconds",
  flowsDir: "flowsDir",
  flowTimeoutSeconds: "flowTimeoutSeconds",
  flowsOnlyTouched: "onlyTouched",
  askBuilderForFlow: "askBuilder",
  sendScreenshotToBuilder: "sendShot",
  checkOutputMax: "outMax",
  builderVerify: "builderVerify",
  verifySkillTicketAfter: "skillTicketAfter",
  verifyStressRuns: "stressRuns",
  verifyMaxSeconds: "maxSeconds",
  verifySkillBootstrap: "skillBootstrap",
  promptLayout: "promptLayout",
  builderSkills: "builderSkills",
  builderChecklist: "builderChecklist",
  selfCheck: "selfCheck",
  fixRoundScope: "fixRoundScope",
  qaPath: "qaPath",
  externalCheck: "external",
  externalCheckReport: "externalReport",
  externalCheckTimeoutSeconds: "externalSeconds",
} as const

/** The settings in force: defaults < config < the project's own lines. */
export function appCfgFor(project?: Partial<AppCfg>, c: Partial<Config> = config()): AppCfg {
  const out: Record<string, unknown> = { ...APP_DEFAULTS }
  for (const [k, f] of Object.entries(KEYS)) {
    const v = (c as Record<string, unknown>)[k]
    if (v !== undefined) out[f] = v
  }
  return { ...out, ...project, env: { ...c.appEnv, ...project?.env } } as AppCfg
}

/** A project's dobby.md lines named like the config keys (`appStart: npm run dev`, `appEnv_PORT: 4000`). Unknown names and values the schema refuses are dropped. */
export function projectApp(meta: Record<string, string>): Partial<AppCfg> | undefined {
  const out: Record<string, unknown> = {}
  for (const [k, f] of Object.entries(KEYS)) {
    const raw = meta[k]?.trim()
    if (raw === undefined) continue
    const one = Schema.shape[k as keyof typeof KEYS].safeParse(/^(true|false)$/.test(raw) ? raw === "true" : /^\d+$/.test(raw) ? Number(raw) : raw)
    if (one.success && one.data !== undefined) out[f] = one.data
  }
  const env = Object.fromEntries(
    Object.entries(meta)
      .filter(([k]) => k.startsWith("appEnv_"))
      .map(([k, v]) => [k.slice(7), v]),
  )
  const e = Schema.shape.appEnv.safeParse(env)
  if (Object.keys(env).length && e.success) out.env = e.data
  return Object.keys(out).length ? (out as Partial<AppCfg>) : undefined
}

// ---- the app --------------------------------------------------------------------------------------------------------------------------

export type App = { ok: true; ms: number } | { ok: false; why: "timeout" | "crashed"; out: string }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const answers = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    () => true,
    () => false,
  ) // any HTTP answer counts, even a 404

// ponytail: one app at a time per Dobby process, so two tickets of one project never fight over appUrl's port. A per-port lane if projects need to run side by side.
let lane: Promise<unknown> = Promise.resolve()
export function withApp<T>(
  o: { cmd: string; cwd: string; env: NodeJS.ProcessEnv; url: string; waitMs: number; track?: (pid: number) => () => void; pollMs?: number },
  fn: () => Promise<T>,
): Promise<{ app: App; result?: T }> {
  const run = lane.then(() => once(o, fn))
  lane = run.catch(() => {})
  return run
}

async function once<T>(o: Parameters<typeof withApp<T>>[0], fn: () => Promise<T>): Promise<{ app: App; result?: T }> {
  // a foreign server on appUrl would be tested as if it were this build
  if (await answers(o.url)) return { app: { ok: false, why: "crashed", out: `something already answers at ${o.url}; stop it or set another appUrl` } }
  const [file, args] = loginShell(o.cmd)
  // ponytail: runs on the host, outside the OS sandbox (the browser and the app must reach each other; a Linux sandbox has a private localhost), with the caller's scrubbed environment (appEnv: see appChecks). build.sandboxSteps: on refuses to run it at all.
  const child = spawn(file, args, { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  let out = "",
    exited = false
  const add = (d: string) => {
    out = (out + d).slice(-20_000)
  }
  child.stdout.setEncoding("utf8").on("data", add)
  child.stderr.setEncoding("utf8").on("data", add)
  const gone = new Promise<void>((r) => {
    child.once("exit", () => {
      exited = true
      r()
    })
  })
  child.once("error", (e) => {
    add(e.message)
    exited = true
  })
  const untrack = child.pid ? o.track?.(child.pid) : undefined
  const kill = (sig: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, sig)
    } catch {}
  }
  try {
    const t0 = Date.now()
    for (;;) {
      if (exited) return { app: { ok: false, why: "crashed", out } }
      if (await answers(o.url)) break
      if (Date.now() - t0 > o.waitMs) return { app: { ok: false, why: "timeout", out } }
      await sleep(o.pollMs ?? 500)
    }
    return { app: { ok: true, ms: Date.now() - t0 }, result: await fn() }
  } finally {
    kill("SIGTERM")
    await Promise.race([gone, sleep(3000)])
    kill("SIGKILL") // whatever the app's own children left behind
    untrack?.()
  }
}

// ---- the flows ------------------------------------------------------------------------------------------------------------------------

const FLOW = /\.(spec|test)\.[cm]?[jt]s$/
const GENERIC = new Set(["index", "main", "app", "test", "tests", "utils", "types"])
/**
 * The flow files (relative to the worktree) under flowsDir. With `changed` (the files the diff touches): only the flows that changed themselves
 * or that name a changed file by its base name. ponytail: a name match is a guess; a change no flow mentions runs no flow. flowsOnlyTouched: false runs them all.
 */
export function flowFiles(wt: string, dir: string, changed?: string[]): string[] {
  const root = resolve(wt, dir),
    rel = relative(wt, root)
  if (!dir.trim() || isAbsolute(dir) || rel.startsWith("..") || !existsSync(root)) return []
  const all = (readdirSync(root, { recursive: true }) as string[])
    .map((f) => join(rel, f))
    .filter((f) => FLOW.test(f) && !f.includes("node_modules"))
    .sort()
  if (!changed) return all
  const stems = changed
    .filter((f) => !all.includes(f))
    .map((f) => basename(f).replace(/\.[^.]*$/, ""))
    .filter((s) => s.length >= 4 && !GENERIC.has(s.toLowerCase()))
  return all.filter((f) => {
    if (changed.includes(f)) return true
    const text = readFileSync(join(wt, f), "utf8")
    return stems.some((s) => new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text))
  })
}

/** unavailable: the flow never ran (Playwright is missing or did not start). It is not a failure of the flow and never blocks or counts as would-block. */
export type Flow = { file: string; ok: boolean; steps: string[]; failedAt: number; error: string; shot: string; unavailable?: boolean }
type Step = { title?: string; error?: unknown; steps?: Step[] }
type Result = { status?: string; error?: { message?: string }; errors?: { message?: string }[]; steps?: Step[]; attachments?: { contentType?: string; path?: string }[] }
type Suite = { specs?: { tests?: { results?: Result[] }[] }[]; suites?: Suite[] }
const ANSI = /\u001b\[[0-9;]*m/g
const HOOKS = /^(Before|After) Hooks$|^Worker Cleanup|^Fixture /
const flat = (ss: Step[] = []): Step[] => ss.flatMap((s) => [s, ...flat(s.steps)])
const results = (s: Suite): Result[] => [...(s.specs ?? []).flatMap((x) => (x.tests ?? []).flatMap((t) => t.results ?? [])), ...(s.suites ?? []).flatMap(results)]

/** One flow file's Playwright JSON report (`--reporter=json`) as a Flow: its steps, the failing step, the error (last `max` characters) and the screenshot path. */
export function parseReport(file: string, json: string, max = 4000): Flow {
  let rep: Suite & { errors?: { message?: string }[] }
  try {
    rep = JSON.parse(json)
  } catch {
    return { file, ok: false, steps: [], failedAt: -1, error: "Playwright wrote no readable report", shot: "" }
  }
  const rs = results(rep),
    bad = rs.find((r) => r.status !== "passed" && r.status !== "skipped")
  if (!bad && rs.length) return { file, ok: true, steps: [], failedAt: -1, error: "", shot: "" }
  const steps = flat(bad?.steps).filter((s) => s.title && !HOOKS.test(s.title))
  const msg = bad?.error?.message ?? bad?.errors?.[0]?.message ?? rep.errors?.[0]?.message ?? (rs.length ? "the flow failed" : "no test found in this file")
  return {
    file,
    ok: false,
    steps: steps.map((s) => s.title!),
    failedAt: steps.findLastIndex((s) => s.error),
    error: msg.replace(ANSI, "").trim().slice(-max),
    shot: bad?.attachments?.find((a) => a.contentType === "image/png")?.path ?? "",
  }
}

export type Run = (cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; keep: number }) => Promise<{ ok: boolean; out: string }>
/** The project's own package manager runs its Playwright (by lockfile; npm when none): [command, leading arguments]. `--no-install` never downloads one. */
export function playwrightRunner(wt: string): [string, string[]] {
  const has = (f: string) => existsSync(join(wt, f))
  if (has("pnpm-lock.yaml")) return ["pnpm", ["exec", "playwright"]]
  if (has("yarn.lock")) return ["yarn", ["playwright"]]
  if (has("bun.lock") || has("bun.lockb")) return ["bunx", ["--no-install", "playwright"]]
  return ["npx", ["--no-install", "playwright"]]
}
/** Is a Playwright installed in the worktree or above it (a workspace root)? */
function hasPlaywright(wt: string): boolean {
  for (let d = resolve(wt); ; d = dirname(d)) {
    if (["playwright", "playwright.cmd"].some((b) => existsSync(join(d, "node_modules", ".bin", b)))) return true
    if (dirname(d) === d) return false
  }
}
/**
 * Run each flow file with the project's own Playwright (argument arrays, no shell); the app is up at `url`. A flow whose run wrote no report (Playwright missing, or it
 * never started) is `unavailable`, not failed: setup problems must not look like test failures. ponytail: a run the timeout killed also writes no report and reads as unavailable.
 */
export async function runFlows(o: { wt: string; files: string[]; url: string; env: NodeJS.ProcessEnv; timeoutS: number; outMax: number; run: Run }): Promise<Flow[]> {
  const out: Flow[] = []
  const gone = (file: string, error: string): Flow => ({ file, ok: false, steps: [], failedAt: -1, error, shot: "", unavailable: true })
  if (!hasPlaywright(o.wt)) return o.files.map((f) => gone(f, "Playwright is not installed in this project (no node_modules/.bin/playwright), so the flow did not run"))
  const [bin, lead] = playwrightRunner(o.wt)
  for (const [i, file] of o.files.entries()) {
    const dir = mkdtempSync(join(tmpdir(), "dobby-flow-")),
      report = join(dir, "report.json")
    // --output: Playwright's failure screenshots go outside the worktree (else stageWork commits test-results/ into the PR); not `dir`, which is deleted below while the report still names the screenshot
    const shots = join(tmpdir(), "dobby-flow-out", basename(o.wt), String(i))
    try {
      const r = await o.run(bin, [...lead, "test", file, "--reporter=json", "--workers=1", "--retries=0", `--timeout=${o.timeoutS * 1000}`, `--output=${shots}`], {
        cwd: o.wt,
        env: { ...o.env, PLAYWRIGHT_JSON_OUTPUT_NAME: report, DOBBY_APP_URL: o.url, PLAYWRIGHT_BASE_URL: o.url },
        timeoutMs: (o.timeoutS * 5 + 30) * 1000,
        keep: o.outMax,
      })
      out.push(
        existsSync(report)
          ? parseReport(file, readFileSync(report, "utf8"), o.outMax)
          : r.ok
            ? { file, ok: true, steps: [], failedAt: -1, error: "", shot: "" }
            : gone(file, r.out.replace(ANSI, "").trim().slice(-o.outMax) || "Playwright did not start"),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return out
}

// ---- words ----------------------------------------------------------------------------------------------------------------------------

const name = (f: Flow) => basename(f.file)
/** The chat line for the app step: plain words, no local address (`_url` stays for callers; the builder's own text, appFailText, keeps it). */
export const appLine = (a: App, _url: string, waitS: number) =>
  a.ok
    ? `🌐 App check passed: the app answered in ${(a.ms / 1000).toFixed(1)}s`
    : a.why === "timeout"
      ? `🌐 App check failed: the app did not answer in ${waitS}s`
      : `🌐 App check failed: the app crashed on start:\n${a.out.trim().slice(-400)}`
/** The chat line for the flows step. */
export const flowsLine = (fl: Flow[]) => {
  const off = fl.filter((f) => f.unavailable),
    bad = fl.filter((f) => !f.ok && !f.unavailable)
  return `🧭 Flows: ${fl.length - bad.length - off.length} passed, ${bad.length} failed${bad.length ? ` (${bad.map(name).join(", ")})` : ""}${off.length ? `, ${off.length} could not run (Playwright unavailable)` : ""}`
}
/** What the builder is told about a failing app: the trimmed text only. */
export const appFailText = (a: App, url: string, waitS: number, max: number) =>
  a.ok
    ? ""
    : a.why === "timeout"
      ? `The app did not answer at ${url} within ${waitS} seconds.${a.out.trim() ? ` Its output ended:\n${a.out.trim().slice(-max)}` : ""}`
      : `The app crashed on start:\n${a.out.trim().slice(-max)}`
/** The page the Tester screenshots: a `qaPath:` line in the done-when, else the project's qaPath, else "/"; joined to appUrl with exactly one slash. */
export const qaUrl = (url: string, doneWhen: string | null, qaPath = "/") => `${url.replace(/\/+$/, "")}/${(doneWhen?.match(/^[ \t]*qaPath:[ \t]*(\S+)/im)?.[1] ?? qaPath).replace(/^\/+/, "")}`
/** The APP line of the Tester prompt: where Dobby started the app and which widths to shoot, or why it could not (the Tester then judges from the Builder's proof). */
const testerAppLine = (a: App, page: string, base: string, widths: number[], waitS: number) =>
  a.ok
    ? `Dobby started the app for you at ${page}. Screenshot that page at each width: ${widths.join(", ")}.`
    : `Dobby could not start the app (${appWhy(a, base, waitS)}). Judge from the Builder's pasted proof.`
/** A short reason the app did not start. */
const appWhy = (a: App, url: string, waitS: number) =>
  a.ok ? "" : a.why === "timeout" ? `${url} did not answer in ${waitS}s` : (/something already answers[^\n]*/.exec(a.out)?.[0] ?? "it crashed on start")
/**
 * Run the Tester (`run`) with the app up (#2033): start it in its lane, give `run` the APP line, stop the app afterwards. When it does not start, `run` still happens
 * once, with the "could not start" line. Uses withApp, so it shares the one-app-at-a-time lock with the app check.
 */
export async function withTesterApp<T>(
  o: { ac: AppCfg; doneWhen: string | null; widths: number[]; app: Parameters<typeof withApp>[0]; say: (line: string) => Promise<unknown> },
  run: (appLine: string) => Promise<T>,
): Promise<T> {
  const page = qaUrl(o.ac.url, o.doneWhen, o.ac.qaPath),
    line = (a: App) => testerAppLine(a, page, o.ac.url, o.widths, o.ac.waitSeconds)
  let ran: { v: T } | undefined
  const r = await withApp(o.app, async () => {
    await o.say(`🌐 App started for the Tester: ${o.ac.url} answered`)
    ran = { v: await run(line({ ok: true, ms: 0 })) }
  })
  if (ran) {
    await o.say(`🌐 App stopped: ${o.ac.url} is free again`)
    return ran.v
  }
  if (!r.app.ok) await o.say(`App did not start for the Tester: ${appWhy(r.app, o.ac.url, o.ac.waitSeconds)}.`)
  return run(line(r.app))
}
/** What the builder is told about failing flows: the step and the error, trimmed to `max` characters in all. */
export const flowsFailText = (bad: Flow[], max: number) =>
  bad
    .slice(0, 5)
    .map((f) => `Flow ${name(f)} failed${f.failedAt >= 0 ? ` at step ${f.failedAt + 1} of ${f.steps.length} (${clip(f.steps[f.failedAt], 80)})` : ""}:\n${f.error}`)
    .join("\n\n")
    .slice(0, max)

/** The PR body part for failing flows: one collapsed block each (5 at most, then "+N more"): numbered steps with the failing one marked, the error, the screenshot. "" when none. */
export function flowReport(bad: Flow[], observe: boolean, max = 4000): string {
  const one = (f: Flow) => {
    const at = f.failedAt,
      where = f.steps.length && at >= 0 ? ` (step ${at + 1} of ${f.steps.length})` : ""
    const steps = f.steps.map((s, i) => `${i + 1}. ${i === at ? "✗ " : ""}${clip(s.replaceAll("`", "'"), 80)}`).join("\n")
    const alt = `Screenshot: ${name(f).replace(/[\][\r\n]+/g, " ")} at step ${at + 1}`
    const shot = !f.shot ? "" : /^https?:\/\/[^\s()<>]+$/.test(f.shot) ? `\n\n![${alt}](${f.shot})` : `\n\nScreenshot: ${f.shot}` // nothing uploads images to GitHub yet: a local path stays a path
    return `<details><summary>Flow failed: ${name(f)}${where}${observe ? " (observe: did not block)" : ""}</summary>\n\n${steps ? `${steps}\n\n` : ""}${fenced(f.error.slice(-max))}\n\n</details>${shot}`
  }
  const parts: string[] = []
  let size = 0
  for (const f of bad.slice(0, 5)) {
    const x = one(f)
    if (size + x.length > 30_000) break
    parts.push(x)
    size += x.length
  } // the PR body has a size limit
  return parts.length < bad.length ? [...parts, `+${bad.length - parts.length} more`].join("\n\n") : parts.join("\n\n")
}

/** The line added to the builder's prompt: add or update one flow with the change. "" when the settings or the ticket do not call for it. */
export const flowsAsk = (a: AppCfg, o: { ui: boolean; on: boolean }) =>
  !a.start || !o.on || a.askBuilder === "off" || (a.askBuilder === "ui-tickets" && !o.ui)
    ? ""
    : `\n\nCLICK-THROUGH FLOW: after the tests pass, Dobby starts this app and runs the Playwright flows in ${a.flowsDir}. Add or update one flow file there (${a.flowsDir}/<name>.spec.ts) that clicks through what this ticket changes, and commit it with the change. Open the app at process.env.DOBBY_APP_URL; Dobby sets it when it runs the flows, so never set it yourself (the guard refuses a wrong value): read it in the file and let Dobby run the flow. One short test per flow, under ${a.flowTimeoutSeconds} seconds, no outside services. If nothing a user can see changes, skip this.`

// ---- builder verify (#1776) -----------------------------------------------------------------------------------------------------------
// builderVerify: on = the builder itself starts the app and uses its change before it finishes, following the repo's verify skill. Dobby adds the
// instruction, the browser tool and the Verified-by field; the only builder output it reads is the closing `Verify:` line.

export const VERIFY_SKILL = ".claude/skills/verify/SKILL.md"
/** The browser tool the builder may use while verifying: a headless Playwright MCP server, started by Dobby's claude call with no Claude login and an empty HOME. */
export const BROWSER_TOOL = "mcp__playwright"
/** ponytail: pinned by hand, bump it when Playwright MCP moves; not read from package.json because Dobby does not depend on it. */
export const PLAYWRIGHT_MCP = "0.0.41"
export const verifyMcp = (home: string, pin: string, shots?: string) =>
  JSON.stringify({
    mcpServers: {
      playwright: { command: "npx", args: ["--yes", `@playwright/mcp@${pin}`, "--headless", "--isolated", ...(shots ? ["--output-dir", shots] : [])], env: { HOME: home, USERPROFILE: home } },
    },
  })

/** The text added to the builder's prompt with builderVerify on. `starter` = the command that starts the app with an empty HOME and no Claude login; `shots` = where screenshots go (outside the worktree). */
export const verifyAsk = (url: string, starter: string, shots = "") =>
  `\n\nVERIFY IN THE RUNNING APP: before you finish, read ${VERIFY_SKILL} and follow it. Start the app (always through \`${starter} <command>\`, run in the background), use the feature you changed the way a user would (web: the ${BROWSER_TOOL} browser tools at ${url}; backend: call the running service with curl), check each part of the DONE WHEN, and fix and re-verify when something fails. Localhost only; stop what you started before you finish.${shots ? ` Save screenshots in ${shots}, never in the repo.` : ""} Report each step on its own line, before the closing line: "Verify-step: <start|action|check> | <pass|fail> | <what> | ms=<milliseconds it took> | shot=<screenshot path, optional> | cause=<code|skill|environment, on a fail>" (code = your change is wrong, skill = the verify skill's steps are wrong or out of date, environment = the machine, port or network). End your final answer with one line: "Verify: pass - <what you checked>" or "Verify: fail - <what failed>".`

export const BOOTSTRAP_TITLE = "Write the verify skill"
/** The text added to the prompt of the "Write the verify skill" ticket (verifySkillBootstrap): write the repo's first verify skill, then prove it by running it. */
export const bootstrapAsk = (url: string, starter: string, shots = "") =>
  `\n\nWRITE THE VERIFY SKILL: this repo has no ${VERIFY_SKILL} yet. Read the repo (package.json scripts, README, docker-compose, .env.example, seed scripts, any Playwright config) and write ${VERIFY_SKILL} (front matter: name: verify, description: one line) with: the start command, the address the app listens on (${url} unless the repo says otherwise), the test login given by environment variable NAME only (never a value), and 2-3 core user paths with the exact text or status code to look for. Then prove it on this checkout of main: follow the skill you wrote, start the app (always through \`${starter} <command>\`, run in the background), and run one path (web: the ${BROWSER_TOOL} browser tools; backend: curl). The app must start and the path must pass; fix the skill until it does. Localhost only; stop what you started before you finish.${shots ? ` Save screenshots in ${shots}, never in the repo.` : ""} Commit only the skill. Never write a secret into the repo: a value only the owner knows (a test account, a seed command, a paid API key) is not guessed; if you need one, end your final answer with BLOCKED: and one question that names what you need and the env var name it goes under (the owner puts it in appEnv in Dobby's config). Report each step on its own line, before the closing line: "Verify-step: <start|action|check> | <pass|fail> | <what> | ms=<milliseconds it took> | shot=<screenshot path, optional> | cause=<code|skill|environment, on a fail>". End your final answer with one line: "Verify: pass - <what you checked>" or "Verify: fail - <what failed>".`

/** The builder's closing `Verify: pass|fail - text` line (the last one), or undefined when it wrote none. */
export function parseVerify(text: string): { status: "pass" | "fail"; what: string } | undefined {
  const m = [...text.matchAll(/^\s*Verify:\s*(pass|fail)\b\s*[-:–—]?\s*(.*)$/gim)].at(-1)
  return m ? { status: m[1].toLowerCase() as "pass" | "fail", what: m[2].trim() } : undefined
}
/** Builder text in one chat line: one line, 200 characters, no link or mention syntax it could smuggle in. */
const plain = (s: string) =>
  clip(
    s
      .replace(/\n+/g, "; ")
      .replace(/[[\]<>]/g, "")
      .replace(/@/g, "@​")
      .replaceAll("`", "'"),
    200,
  )
/** The chat line for a verify result. */
export const verifyLine = (v: { status: "pass" | "fail"; what: string }) => `👀 Builder verify ${v.status === "pass" ? "passed" : "failed"}: ${plain(v.what) || "no details given"}`
export const VERIFY_SKIP = {
  skill: "👀 Builder verify skipped: this project has no verify skill yet; Dobby does not block on it",
  sandbox: "👀 Builder verify skipped: the stricter build sandbox is on, and the app and browser would have to run outside it",
  linux: "👀 Builder verify skipped: on Linux the builder sandbox gives each command its own network, so the browser cannot reach the app",
}
