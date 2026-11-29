// Shared pieces: shell, roles, projects (dobby.md), the usage budget, tickets, and one claude call that always logs itself.
import { ticketRef } from "./plain-words.ts"
import { fileURLToPath } from "node:url"
import { paused } from "./pause.ts"
import { askReason, wasDeclined } from "./lessons.ts"
import { loginShell } from "./shell.ts"
import { spawn, spawnSync } from "node:child_process"
import { AsyncLocalStorage } from "node:async_hooks"
import { apiCost, apiKey, callApi, claudeKeyEnv, creditEnv, creditKind, creditsRefused, CREDIT_REFUSED, redactKey, useApi } from "./api.ts"
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { format } from "node:util"
import { createHash } from "node:crypto"
import { areasFromMeta, type Area } from "./workspaces.ts"
import { readdir, rm } from "node:fs/promises"
import { kvGet as kv, logRun, pidAlive, type DB } from "./db.ts"
import { noteEvent } from "./stats.ts"
import { deviceOf, type Device } from "./device.ts"
import { projectWatch, type Watch } from "./watch-config.ts"
import { projectApp, type AppCfg } from "./appcheck.ts"
import { parseResult } from "./run.ts"
import type { Ctx } from "./policy.ts"
import { ticketGate, unsureOwner } from "./safety.ts"
import { pushRefusal } from "./privacy.ts"
import { clip, outbound, readSecrets, redact, shortTitle } from "./notify.ts"
import { roleSwap, withExperiment } from "./experiments.ts"
import {
  builderEnv,
  CLAUDE_AUTH,
  deviceRoleSetting,
  guardMode,
  sandboxTmpDir,
  INSTALL_DOMAINS,
  mergeRtk,
  npmConfigEnv,
  SAFE_GIT,
  sandboxMode,
  type SandboxMode,
  sandboxSettings,
  scratchDir,
  SEALED_KINDS,
  srtCli,
  WEB_KINDS,
  linkHomeCaches,
  stepHomeEnv,
  stepHomeExport,
  stepSettings,
  withGitConfig,
} from "./sandbox.ts"
import { withTelemetry } from "./telemetry.ts"
import { closeWaits, exportTrace, guardDenials, openStage, readDedupes, stageStart, traceDecision } from "./trace.ts"
import { rules } from "./tools.ts"
import { metaIssues } from "./project-keys.ts"
import { actionOf, buildCap, defaultSize, heldWhy, isLarge, isSize, isSmall, parseOverride, setSizeOverrides, sizeNames, sizeOr, sizes, smallest, withAction, type SizeOverride } from "./sizes.ts"
import {
  STARTING_WEEK_CAP,
  chatSetting,
  config,
  configDir,
  planSinceMs,
  planUsdPerWeekPct,
  draftDirs,
  projectsDir,
  gatesSchema,
  isProjectDraft,
  privateConfigPath,
  logStamp,
  zoned,
  zonedDay,
} from "./config.ts"
import { classifySetup, setupOn, trySetup } from "./setup-failure.ts"
import { doneOverrides, type Done } from "./done.ts"
import { projectGates, type Gates } from "./gates.ts"
import {
  CEILING,
  HANDOFF,
  LIMIT_HIT,
  contextTokens,
  filesRead,
  lastAssistantText,
  logCapped,
  notABuild,
  notCarrySql,
  repoSlug,
  runCost,
  runUsage,
  shouldHandoff,
  stepBoundary,
  ticketUsd,
  transcriptDir,
} from "./savings.ts"
export { repoSlug }

export const ROOT = fileURLToPath(new URL("..", import.meta.url))
// Every git this process and its children start runs without hooks or fsmonitor (SAFE_GIT in sandbox.ts).
Object.assign(process.env, withGitConfig(process.env, SAFE_GIT))
// Rules for every agent (src/tools.ts, agent-rules/): core plus caveman, graph first, rtk, ponytail, jev when on and found. They go in as
// text, not via the caveman/ponytail plugins: their hooks write the owner's global mode flag and would flip their sessions.
export const home = (p: string) => p.replace(/^~/, homedir())
/**
 * Secret files no agent reads. Read rules are the ones Claude Code applies to Grep and Glob too ("Claude makes a best-effort
 * attempt to apply Read rules to all built-in tools that read files like Grep and Glob"; a Glob(path) rule is accepted but never
 * consulted: https://code.claude.com/docs/en/permissions). Bash reads of these paths are denied by bin/guard-hook.mjs.
 */
export const NO_SECRETS = ["Read(~/.config/**)", "Read(~/.ssh/**)", "Read(**/.env*)", "Read(**/secrets.env)"]

/**
 * The flags every `claude -p` gets on top of its role's: NO_SECRETS added to --disallowedTools (every role, security review
 * 20 Oct), and the role's Bash patterns for bin/guard-hook.mjs, which allows only those (DOBBY_BASH_ALLOW; none = no shell).
 */
export function roleArgs(args: string[]): { args: string[]; bash: string[] } {
  const out = args.slice()
  const d = out.indexOf("--disallowedTools")
  if (d >= 0) out[d + 1] = [...out[d + 1].split(",").filter(Boolean), ...NO_SECRETS.filter((x) => !out[d + 1].split(",").includes(x))].join(",")
  else out.push("--disallowedTools", NO_SECRETS.join(","))
  const a = out.indexOf("--allowedTools")
  const allowed = a >= 0 ? out[a + 1].split(",") : []
  const denied = out[out.indexOf("--disallowedTools") + 1].split(",")
  const bash = denied.includes("Bash") ? [] : allowed.flatMap((t) => (t === "Bash" ? ["*"] : (t.match(/^Bash\((.+)\)$/)?.[1] ?? [])))
  return { args: out, bash }
}
/** The time in India as a Date whose getUTC* fields read IST (schedules: Mon 06:30, daily 06:00, night 23-08). */
export const ist = zoned // the configured zone (config timezone, the machine's zone by default), named for the first owner's IST
export const istDay = (ms = Date.now()) => ist(ms).toISOString().slice(0, 10)

/** Run a shell command. Output keeps its last `keep` chars (logs); pass Infinity when the whole output matters (diffs). Blocks: tiny local calls only. */
export function sh(cmd: string, cwd: string, keep = 4000) {
  const r = spawnSync(...loginShell(cmd), { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  return { ok: r.status === 0, out: ((r.stdout ?? "") + (r.stderr ?? "")).slice(-keep) }
}

// ---- non-blocking shell (audit #26: spawnSync froze every worker, the lock heartbeat and Discord timers) ------------------
/**
 * Default timeouts; override with DOBBY_TIMEOUT_<NAME>_MS in the environment or secrets.env. push = verify's limit (a repo's
 * pre-push hook may run its CI); do/doLong = a listener child (cheap verbs / landing, deploy, run); scan = review-scan.
 */
export const TIMEOUTS = { git: 2 * 60_000, push: 30 * 60_000, install: 30 * 60_000, verify: 30 * 60_000, deploy: 30 * 60_000, do: 20 * 60_000, do_long: 3 * 3600_000, scan: 90 * 60_000 }
export function timeoutMs(k: keyof typeof TIMEOUTS, env = process.env): number {
  const name = `DOBBY_TIMEOUT_${k.toUpperCase()}_MS`
  const v = Number(env[name] ?? readSecrets()[name])
  return v > 0 ? v : TIMEOUTS[k]
}
/** Owner commands that may land a PR (checks wait up to 40 min, rebase, install, verify) or deploy: the long child limit. */
const LONG_VERBS = /^(approve|decline|cancel|reviewaccept|reviewfix|reviewfixone|gateallow|gatekeep|scoutmerge|coachmerge|undo-scout|undo-coach|deploynow|watchrevert|send|run|company|buildidea)\b/i
export const doTimeoutMs = (command: string, env = process.env) => timeoutMs(LONG_VERBS.test(command.trim()) ? "do_long" : "do", env)
/** SIGTERM first, SIGKILL after this grace, so a child's own hook can stop its groups and clean up. */
export const KILL_GRACE_MS = 5_000
export type Out = { ok: boolean; out: string; /** the command never started (spawn failed, or refused): no exit code and not a signal kill */ spawnError?: true }
/** A runner that may be sync (test stubs, review.ts run) or async (runAsync): callers await it either way. */
export type ARun = (cmd: string, args: string[], cwd?: string) => Out | Promise<Out>
export type RunOpts = {
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  keep?: number
  all?: boolean
  env?: NodeJS.ProcessEnv
  graceMs?: number
  input?: string
  code?: boolean /* also return the exit code (review proof) */
}
const OUT_CAP = 64 * 1024 * 1024 // like spawnSync's maxBuffer, but the tail is kept instead of failing
/** Inside `ticketScope`, every runAsync child's process group is recorded in kv `pgid:<ticket>:<pid>` while it runs: `dobby cancel` SIGTERMs exactly those. */
export const ticketScope = new AsyncLocalStorage<{ db: DB; id: number }>()
const groups = new Set<number>() // process groups still running: stopped when this process exits or is signalled
const signalGroup = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(-pid, sig)
  } catch {}
}
/** SIGTERM the group, SIGKILL whatever is left after `grace`. */
function stopGroup(pid: number, grace = KILL_GRACE_MS) {
  signalGroup(pid, "SIGTERM")
  setTimeout(() => signalGroup(pid, "SIGKILL"), grace).unref()
}
/** Register / forget a detached child's process group so this process stops it on exit or signal (ACP agents in agents.ts). */
export const trackGroup = (pid: number) => {
  stopGroupsOnExit()
  groups.add(pid)
}
export const untrackGroup = (pid: number) => {
  groups.delete(pid)
}
let hooked = false
function stopGroupsOnExit() {
  if (hooked) return
  hooked = true
  process.on("exit", () => {
    for (const g of groups) signalGroup(g, "SIGKILL")
  }) // last resort: no time left to wait
  // Children run in their own process group (so a timeout can stop the whole tree); before, `kill -<tick pgid>` (pause all)
  // reached them too. Keep that: on a signal SIGTERM them, give them the grace to clean up, SIGKILL the rest, then die of the same signal.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.once(sig, () => {
      for (const g of groups) signalGroup(g, "SIGTERM")
      const end = () => {
        for (const g of groups) signalGroup(g, "SIGKILL")
        process.kill(process.pid, sig)
      }
      if (!groups.size) return end()
      const t = setInterval(() => {
        if (!groups.size) (clearInterval(t), end())
      }, 100)
      setTimeout(() => {
        clearInterval(t)
        end()
      }, KILL_GRACE_MS)
    })
}
/**
 * Run `cmd args` without blocking the event loop. Its own process group: on timeout or abort the group gets SIGTERM, then
 * SIGKILL after the grace; leftovers (a `vite preview` still holding a port) get the same once the command itself exits.
 * out = stdout on success, else stdout + stderr + why (like review.ts run); `all` = always stdout + stderr (like sh).
 */
export function runAsync(cmd: string, args: string[], o: RunOpts = {}): Promise<Out & { timedOut?: boolean; code?: number }> {
  // code = the exit code, when the process ended with one
  return new Promise((resolve) => {
    let p: ReturnType<typeof spawn>
    const refused = cmd === "git" && args[0] === "push" ? pushRefusal(args, o.cwd) : null
    if (refused) return resolve({ ok: false, out: refused, spawnError: true })
    try {
      p = spawn(cmd, outbound(cmd, args, o.cwd), { cwd: o.cwd, env: o.env, detached: true, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] })
    } catch (e) {
      return resolve({ ok: false, out: (e as Error).message, spawnError: true })
    }
    if (o.input !== undefined) p.stdin!.on("error", () => {}).end(cmd === "gh" ? redact(o.input) : o.input) // input = stdin (a prompt); a child that exits early is not an error here
    stopGroupsOnExit()
    const pid = p.pid
    if (pid) groups.add(pid)
    const sc = ticketScope.getStore()
    const pgKey = sc && pid ? `pgid:${sc.id}:${pid}` : ""
    if (pgKey)
      try {
        sc!.db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(pgKey)
      } catch {}
    let so = "",
      se = "",
      ao = "",
      timedOut = false,
      aborted = false,
      done = false,
      grace: ReturnType<typeof setTimeout> | undefined
    const cap = (s: string) => (s.length > OUT_CAP ? s.slice(-OUT_CAP) : s)
    p.stdout!.setEncoding("utf8").on("data", (d: string) => ((so = cap(so + d)), (ao = cap(ao + d))))
    p.stderr!.setEncoding("utf8").on("data", (d: string) => ((se = cap(se + d)), (ao = cap(ao + d)))) // ao: both streams in arrival order, so a failing check's output is not buried under a later passing one's stdout
    const stop = () => {
      if (pid) stopGroup(pid, o.graceMs)
    }
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          stop()
        }, o.timeoutMs)
      : undefined
    const onAbort = () => {
      aborted = true
      stop()
    }
    o.signal?.addEventListener("abort", onAbort, { once: true })
    if (o.signal?.aborted) onAbort()
    const finish = (code: number | null, err = "", spawnError = false) => {
      if (done) return
      done = true
      ;(clearTimeout(timer), clearTimeout(grace))
      o.signal?.removeEventListener("abort", onAbort)
      if (pid) groups.delete(pid)
      if (pgKey)
        try {
          sc!.db.prepare("DELETE FROM kv WHERE k=?").run(pgKey)
        } catch {}
      const ok = code === 0 && !timedOut && !aborted && !err
      const why = timedOut ? `\n(timed out after ${Math.round(o.timeoutMs! / 1000)} s: stopped)` : aborted ? "\n(aborted: stopped)" : err
      const out = (ok && !o.all ? so : o.all ? ao : so + se) + why
      resolve({
        ok,
        out: o.keep === undefined ? out : out.slice(-o.keep),
        ...(timedOut ? { timedOut } : {}),
        ...(o.code && typeof code === "number" ? { code } : {}),
        ...(spawnError ? { spawnError: true as const } : {}),
      })
    }
    p.on("error", (e) => finish(null, e.message, !p.pid)) // no pid = the process never started; an error after start (kill failed) is not a spawn error
    p.on("close", (code) => finish(code))
    p.on("exit", (code) => {
      if (pid) stopGroup(pid, o.graceMs) // leftovers in the group (background servers) stop with the command
      grace = setTimeout(
        () => {
          p.stdout?.destroy()
          p.stderr?.destroy()
          finish(code)
        },
        (o.graceMs ?? KILL_GRACE_MS) + 2000,
      ) // a pipe held open outside the group
    })
  })
}
/** sh() without blocking: a project's own command line (install, verify, deploy from dobby.md) under a login shell (zsh, else bash, else sh). */
export const shAsync = (cmd: string, cwd: string, keep = 4000, o: Omit<RunOpts, "cwd" | "keep" | "all"> = {}) => runAsync(...loginShell(cmd), { ...o, cwd, keep, all: true })
/**
 * A project's install or verify line on code an agent or a PR wrote, with the builder's protections (audit 24 Oct H1): the
 * credential-scrubbed env and, where the OS sandbox is available, srt with the builder's read rules. `net` = install: package
 * registries only; verify: no network. DOBBY_BUILDER_SANDBOX=off runs it as before.
 */
export async function stepSh(
  cmd: string,
  cwd: string,
  net: "install" | "verify",
  keep = 4000,
  o: Omit<RunOpts, "cwd" | "keep" | "all" | "env"> = {},
): Promise<Out & { timedOut?: boolean; code?: number }> {
  // build.stepTmp (default step): this step's own short TMPDIR (see stepTmpDir), deleted when the step ends, whatever its result
  let tmp: string | undefined
  try {
    try {
      tmp = config().build?.stepTmp === "shared" ? undefined : stepTmpDir()
    } catch (e) {
      return { ok: false, out: (e as Error).message, spawnError: true }
    }
    let c: ReturnType<typeof stepCommand>
    try {
      c = stepCommand(cmd, cwd, net, undefined, undefined, tmp)
    } catch (e) {
      return { ok: false, out: (e as Error).message, spawnError: true }
    }
    // a sandboxed install runs in two phases (build.installPhases); where there is no OS sandbox it is one plain run
    const two =
      net === "install" && c.file === process.execPath
        ? await twoPhaseInstall(cmd, cwd, {
            box: async (x) => {
              try {
                const b = stepCommand(x, cwd, "install", undefined, undefined, tmp)
                return await runAsync(b.file, b.args, { ...o, cwd, keep, all: true, ...(b.env ? { env: b.env } : {}) })
              } catch (e) {
                return { ok: false, out: (e as Error).message }
              }
            },
            open: (x, env) => runAsync(...loginShell(x), { ...o, cwd, keep, all: true, env: tmp ? { ...env, TMPDIR: tmp } : env }),
          })
        : null
    const r: Out & { timedOut?: boolean; code?: number } = two ?? (await runAsync(c.file, c.args, { ...o, cwd, keep, all: true, ...(c.env ? { env: c.env } : {}) }))
    if (config().build?.sandboxSteps !== "on" || r.ok) return r
    return {
      ...r,
      out: `${r.out}\n(ran under the step sandbox, build.sandboxSteps: on: only the worktree, package caches and scratch are writable, Dobby's data and credential files are unreadable, ${net === "install" ? "the network reaches package registries and installDomains only" : "there is no network"})`,
    }
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}
/** The sandbox runner makes srt-mux-<pid>-0.sock in TMPDIR (pid up to 7 digits); a unix socket path must stay under 104 bytes on macOS (108 on Linux). */
const SOCK = "/srt-mux-9999999-0.sock",
  SOCK_MAX = 104
/**
 * A fresh empty folder for one step's TMPDIR: dobby-s-XXXXXX inside sandboxTmpDir() (default /tmp/claude, which the hourly sweep also cleans).
 * Short on purpose: under the worktree's scratch folder (/var/folders/..) the socket path was ~110 bytes and every sandboxed install died
 * with "listen EINVAL" (20 Nov). Throws a clear message when the root would still push the socket path over the limit.
 */
export function stepTmpDir(root = sandboxTmpDir()): string {
  const worst = Buffer.byteLength(join(root, "dobby-s-XXXXXX") + SOCK)
  if (worst >= SOCK_MAX)
    throw new Error(
      `step TMPDIR root ${root} is too long: the sandbox socket path would be ${worst} bytes, the limit is ${SOCK_MAX - 1}. Set sandboxTmpDir to a shorter folder (default /tmp/claude) or build.stepTmp to shared.`,
    )
  mkdirSync(root, { recursive: true })
  return mkdtempSync(join(root, "dobby-s-"))
}
// one plain install: no `&& npm run build` that would run package code outside the sandbox, and yarn only bare or `install` (any other word is a script or exec)
const PLAIN_INSTALL = /^(?:(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i))(?:\s+[^\s;&|<>$`()]+)*|yarn(?:\s+install)?(?:\s+-[^\s;&|<>$`()]*)*)$/
// uv only: pip has no switch that stops it building local, editable and `--no-binary` requirements (setup.py from the worktree, outside the sandbox), so a pip install stays one sandboxed run
const PLAIN_PYTHON = /^(?:uv\s+sync|uv\s+pip\s+install)(?:\s+[^\s;&|<>$`()]+)*$/
/** The build.installPhases setting; the old build.unsandboxedExtract: off reads as one. */
const installPhases = () => {
  const b = config().build
  return b?.installPhases ?? (b?.unsandboxedExtract === "off" ? "one" : "two")
}
/**
 * The two phases of a sandboxed install: `extract` runs outside the sandbox with scripts off (packages are only unpacked, no package code runs;
 * python: wheels only), `rebuild` runs inside it (lifecycle and build scripts). null = this command has no no-scripts mode (a chained or custom
 * command) or the worktree names a program the open run would start: one sandboxed install, as before.
 */
export function extractPlan(cmd: string, cwd: string) {
  const c = cmd.trim(),
    python = PLAIN_PYTHON.test(c)
  if (python) {
    // uv asks the worktree's interpreter for its info, and the open run would start it: a .venv (a build in the sandbox can overwrite .venv/bin/python, or it was committed) or a .python-version naming a path is repo code outside the sandbox
    let named = existsSync(join(cwd, ".venv"))
    try {
      if (/[\\/~]/.test(readFileSync(join(cwd, ".python-version"), "utf8"))) named = true
    } catch {}
    return named ? null : { python, extract: `${c} --no-build`, env: {}, rebuild: c }
  }
  if (!PLAIN_INSTALL.test(c)) return null
  const yarn = /^yarn\b/.test(c),
    pnpm = /^pnpm\b/.test(c)
  let berry = false
  try {
    berry = existsSync(join(cwd, ".yarnrc.yml")) || readFileSync(join(cwd, "yarn.lock"), "utf8").includes("__metadata:")
  } catch {}
  // yarn berry runs the yarnPath file and plugins from the worktree: that is repo code outside the sandbox, so no rescue
  try {
    if (yarn && /^\s*(?:yarnPath|plugins)\s*:/m.test(readFileSync(join(cwd, ".yarnrc.yml"), "utf8"))) return null
  } catch {}
  // the open run reads the worktree .npmrc (npmConfigEnv); `git`, `script-shell` and `node-gyp` there pick a program npm runs: repo code outside the sandbox, so no rescue
  try {
    if (/^\s*(?:git|script[-_]shell|node[-_]gyp)\s*=/im.test(readFileSync(join(cwd, ".npmrc"), "utf8"))) return null
  } catch {}
  return {
    python,
    // yarn berry has no --ignore-scripts flag: YARN_ENABLE_SCRIPTS=false below. pnpm would run .pnpmfile.cjs from the worktree: --ignore-pnpmfile
    extract: yarn && berry ? c : `${c} --ignore-scripts${pnpm ? " --ignore-pnpmfile" : ""}`,
    // YARN_IGNORE_PATH: yarn v1 (.yarnrc yarn-path) and berry (yarnPath) would otherwise run a worktree file
    // npm_config_git: env beats any .npmrc, so a worktree file cannot name the program npm runs for git dependencies
    env: { npm_config_ignore_scripts: "true", NPM_CONFIG_IGNORE_SCRIPTS: "true", npm_config_git: "git", NPM_CONFIG_GIT: "git", YARN_ENABLE_SCRIPTS: "false", YARN_IGNORE_PATH: "1" },
    rebuild: pnpm ? "pnpm rebuild" : yarn ? `yarn install ${berry ? "--immutable" : "--frozen-lockfile"}` : "npm rebuild",
  }
}
/**
 * A sandboxed install in two phases (build.installPhases, default two): extractPlan's `extract` through `open` (outside the sandbox, credentials scrubbed),
 * then its `rebuild` through `box` (inside it). A write the sandbox blocks in phase 2 stops here naming package and path: never retried outside.
 * null = run the single sandboxed install: setting one, no plan, or a python install that needs a source build (wheels only failed).
 */
export async function twoPhaseInstall(
  cmd: string,
  cwd: string,
  run: { box: (cmd: string) => Promise<Out>; open: (cmd: string, env: NodeJS.ProcessEnv) => Promise<Out> },
  setting = installPhases(),
): Promise<Out | null> {
  const plan = setting === "one" ? null : extractPlan(cmd, cwd)
  if (!plan) return null
  // no Claude tokens: a worktree .npmrc expands ${VAR} and could send them to any host (this run has no network allowlist)
  const env = builderEnv(process.env, cwd)
  for (const k of CLAUDE_AUTH) delete env[k]
  const x = await run.open(plan.extract, { ...env, ...npmConfigEnv(cwd), ...plan.env })
  if (!x.ok)
    return plan.python
      ? null
      : { ok: false, out: `${x.out}\n(phase 1 of 2, unpacking outside the sandbox with scripts off, failed: \`${plan.extract}\`; build.installPhases: one runs the install as one sandboxed run)` }
  const s = await run.box(plan.rebuild)
  if (s.ok) return s
  const path = s.out.match(/EPERM[^\n]*?((?:\/|[A-Za-z]:\\)[^\s'"]*)/)?.[1]
  if (!path) return s
  const pkg = [...path.matchAll(/node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/g)].pop()?.[1] ?? path.match(/site-packages[\\/]([^\\/]+)/)?.[1] ?? "an unknown package"
  return { ok: false, out: `${s.out}\n(phase 2 of 2, \`${plan.rebuild}\` inside the sandbox: the sandbox blocked a write by ${pkg} to ${path}. Dobby never retries an install outside the sandbox)` }
}
/** What stepSh runs, as data: file, args and env (undefined = the process env). */
export function stepCommand(
  cmd: string,
  cwd: string,
  net: "install" | "verify",
  force = config().build?.sandboxSteps === "on",
  supported?: boolean,
  tmp?: string,
): { file: string; args: string[]; env?: NodeJS.ProcessEnv } {
  // build.sandboxSteps on: sandboxed whatever DOBBY_BUILDER_SANDBOX says, and never silently open where the sandbox is missing
  const box = isolation("build", cwd, process.env, force ? "on" : undefined, supported)
  if (force && box.mode !== "on")
    throw new Error(
      `build.sandboxSteps is on but the ${net} step was not run: this machine has no working OS sandbox (${process.platform}; dobby doctor shows what to install). Turn it off to run steps without the sandbox.`,
    )
  // tmp (build.stepTmp): this step's own TMPDIR. The sandbox runner sets its own TMPDIR, so inside it the login shell line moves it too.
  const T = tmp ? { TMPDIR: tmp } : {}
  if (box.mode === "off") return { file: loginShell(cmd)[0], args: loginShell(cmd)[1], ...(tmp ? { env: { ...process.env, ...T } } : {}) }
  if (box.mode === "env-only") return { file: loginShell(cmd)[0], args: loginShell(cmd)[1], env: { ...box.env, ...T } }
  const scratch = scratchDir(cwd),
    file = `${scratch}/srt-${net}.json`
  writeFileSync(file, JSON.stringify(stepSettings(cwd, net === "install" ? [...INSTALL_DOMAINS, ...(config().installDomains ?? [])] : [], undefined, undefined, undefined, tmp)))
  // build.stepHome scratch (default): HOME is an empty scratch folder, so no tool reads a credential dotfile the sandbox hides.
  // It is swapped after the login shell has read the owner's profile (a profile line like . "$HOME/.cargo/env" needs the real HOME).
  const real = config().build?.stepHome === "real"
  if (!real) {
    mkdirSync(`${scratch}/home`, { recursive: true })
    linkHomeCaches(`${scratch}/home`)
  }
  const inner = tmp ? `export TMPDIR='${tmp.replaceAll("'", "'\\''")}'; ${cmd}` : cmd
  return {
    file: process.execPath,
    args: [srtCli(), "-s", file, ...loginShell(real ? inner : stepHomeExport(scratch, inner)).flat()],
    env: { ...(real ? box.env : { ...box.env, ...stepHomeEnv() }), ...T },
  }
}
export { srtCli }
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** At most `n` at once; the rest wait in order. `run(label, job)` logs a wait (so a slow verify queue shows in tick.log). */
export function semaphore(n: number, log = (m: string) => console.log(m)) {
  let busy = 0
  const waiting: (() => void)[] = []
  return async <T>(label: string, job: () => Promise<T>): Promise<T> => {
    if (busy >= n) {
      const t0 = Date.now()
      await new Promise<void>((r) => waiting.push(r))
      log(`${label}: waited ${Math.round((Date.now() - t0) / 1000)} s for a free slot (${n} at once)`)
    } else busy++
    try {
      return await job()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else busy--
    }
  }
}
/** Installs and verifies at once in this process (DOBBY_VERIFY_CONCURRENCY, default 2): 4-6 workers testing together starved the Mac. */
export const heavy = semaphore(Number(process.env.DOBBY_VERIFY_CONCURRENCY) > 0 ? Number(process.env.DOBBY_VERIFY_CONCURRENCY) : 2)

/** One queue per key: `withKey(key, job)` runs after earlier jobs on that key finish. */
export function keyedMutex() {
  const tails = new Map<string, Promise<unknown>>()
  return <T>(key: string, job: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(job)
    const tail = run.catch(() => {})
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return run
  }
}
const repoLock = keyedMutex()
const commonDirs = new Map<string, string>()
/** The main .git a working dir belongs to (worktrees share it), cached. */
function gitCommonDir(cwd = process.cwd()) {
  let d = commonDirs.get(cwd)
  if (!d) {
    const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" })
    d = r.status === 0 ? r.stdout.trim() : cwd
    commonDirs.set(cwd, d)
  }
  return d
}
const LOCKED_GIT = new Set(["fetch", "push", "worktree", "config"])
const LOCK_ERROR = /\.lock'?:? File exists|Unable to create '.*\.lock'|cannot lock ref|could not lock config file/i
/**
 * gh and git over the network: argument arrays, 2-minute timeout (DOBBY_TIMEOUT_GIT_MS; pushes DOBBY_TIMEOUT_PUSH_MS). git
 * fetch/push/worktree/config in one repo queue behind each other (they share its .git) and a lock error is retried once after 2 s.
 * Same output as review.ts run.
 */
/** git's text when the machine cannot reach the remote at all (no network, DNS down). */
const OFFLINE = /could not resolve host|temporary failure in name resolution|name or service not known|network is unreachable|no route to host/i
/** A failed git fetch/push whose text says the machine is offline: the plain note that replaces git's "check your access rights" text. Else the output as it was. */
export const offlineNote = (out: string) => (OFFLINE.test(out) ? "this machine looks offline (git could not reach the remote). Queue the ticket again once it is back online" : out)
export const netRun: ARun = (cmd, args, cwd) => {
  // LC_ALL=C: LOCK_ERROR and callers match git's English messages, whatever the owner's locale
  const go = () => runAsync(cmd, args, { cwd, timeoutMs: timeoutMs(cmd === "git" && args[0] === "push" ? "push" : "git"), ...(cmd === "git" ? { env: { ...process.env, LC_ALL: "C" } } : {}) })
  if (cmd !== "git" || !LOCKED_GIT.has(args[0])) return go()
  return repoLock(gitCommonDir(cwd), async () => {
    const r = await go()
    if (r.ok) return r
    if (!LOCK_ERROR.test(r.out)) return { ...r, out: offlineNote(r.out) }
    await sleep(2000)
    const again = await go()
    return again.ok ? again : { ...again, out: offlineNote(again.out) }
  })
}

/** Set-if-absent claim in kv (`<pid>:<ms>`): true for the one caller that gets it. A dead holder's claim is taken over (compare-and-swap). */
export function claimKey(db: DB, key: string, now = Date.now()): boolean {
  const mine = `${process.pid}:${now}`
  if (db.prepare("INSERT OR IGNORE INTO kv VALUES (?, ?)").run(key, mine).changes) return true
  const v = (db.prepare("SELECT v FROM kv WHERE k=?").get(key) as { v: string } | undefined)?.v ?? ""
  return !claimAlive(v) && db.prepare("UPDATE kv SET v=? WHERE k=? AND v=?").run(mine, key, v).changes === 1
}

/** Whoever builds a ticket records `build:<id>` = `<pid>:<ms>` (the claimKey format) while it runs; the tick's orphan reset skips live holders. */
export const setBuildClaim = (db: DB, id: number) => void db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`build:${id}`, `${process.pid}:${Date.now()}`)
export const clearBuildClaim = (db: DB, id: number) => void db.prepare("DELETE FROM kv WHERE k=?").run(`build:${id}`)
/** The tick lock (kv `lock`) is `<ms>:<pid>`, the ms refreshed every 5 minutes while the tick lives. Old rows are just `<ms>`. */
export const LOCK_MS = 90 * 60_000 // the longest allowed tick: a lock with no heartbeat for this long is stale
export const lockValue = () => `${Date.now()}:${process.pid}`
export const lockAt = (v: string | undefined) => Number((v ?? "").split(":")[0]) || 0
/** The held tick lock, with `stale` set to why it can be taken over (holder pid gone, or no heartbeat for LOCK_MS); null when free. */
export function lockHeld(db: DB, now = Date.now(), alive: (pid: number) => boolean = pidAlive): { at: number; pid: number; age: number; stale: string | null } | null {
  const v = (db.prepare("SELECT v FROM kv WHERE k='lock'").get() as { v: string } | undefined)?.v
  if (v === undefined) return null
  const at = lockAt(v),
    pid = Number(v.split(":")[1]) || 0,
    age = now - at
  return { at, pid, age, stale: pid && !alive(pid) ? `process ${pid} is gone` : age >= LOCK_MS ? `no heartbeat for ${Math.round(age / 60_000)} minutes` : null }
}
/** Frees a stale tick lock and puts back running tickets nobody is building (a hard crash leaves both). Returns why the lock was stale, if it was. */
export function reapDead(db: DB, now = Date.now(), alive?: (pid: number) => boolean): string | null {
  const l = lockHeld(db, now, alive)
  if (l?.stale) db.prepare("DELETE FROM kv WHERE k='lock'").run()
  resetOrphans(db)
  return l?.stale ?? null
}
/** A `<pid>:<ms>` claim whose holder is still running. A process that started after the claim was written is a reused pid (reboot), not the holder. */
export function claimAlive(v: string | undefined): boolean {
  const [a, b] = (v ?? "").split(":"),
    pid = Number(a),
    ms = Number(b)
  if (!pid || !pidAlive(pid)) return false
  const started = Date.parse(spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim() ?? "")
  return !(ms > 0 && started > ms + 600_000) // 10 min: lstart has whole seconds and the clock can step back (NTP after wake); NaN (no ps) compares false: alive
}
/** Running tickets with no live builder (no claim, or its pid is gone) go back to ready; returns the ones reset. */
export function resetOrphans(db: DB): { id: number; project: string; title: string }[] {
  const rows = db.prepare("SELECT id, project, title FROM tickets WHERE status='running'").all() as { id: number; project: string; title: string }[]
  return rows.filter((t) => {
    if (claimAlive((db.prepare("SELECT v FROM kv WHERE k=?").get(`build:${t.id}`) as { v: string } | undefined)?.v)) return false
    // a builder outlives its killed worker (detached group): stop what the dead build recorded before re-queueing
    for (const r of db.prepare("SELECT k FROM kv WHERE k LIKE ?").all(`pgid:${t.id}:%`) as { k: string }[]) {
      const g = Number(r.k.split(":")[2])
      if (g > 1) signalGroup(g, "SIGTERM")
    }
    db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`pgid:${t.id}:%`)
    db.prepare("UPDATE tickets SET status='ready' WHERE id=?").run(t.id)
    db.prepare("DELETE FROM kv WHERE k=?").run(`build:${t.id}`)
    return true
  })
}

/** Throwaway `-rebase` worktrees (rebaseAndPush) left by a killed process, over an hour old: removed and unregistered at startup. */
export function sweepRebaseWorktrees(wt: string, now = Date.now(), maxAgeMs = 3600_000): string[] {
  const gone: string[] = []
  let names: string[] = []
  try {
    names = readdirSync(wt).filter((n) => n.endsWith("-rebase"))
  } catch {
    return gone
  }
  for (const n of names) {
    const d = `${wt}/${n}`
    try {
      if (now - statSync(d).mtimeMs < maxAgeMs) continue
      const gitdir = readFileSync(`${d}/.git`, "utf8")
        .match(/^gitdir:\s*(.+)$/m)?.[1]
        ?.trim()
      rmSync(d, { recursive: true, force: true })
      const common = gitdir?.replace(/\/worktrees\/[^/]+\/?$/, "")
      if (common) spawnSync("git", ["--git-dir", common, "worktree", "prune"], { encoding: "utf8" })
      gone.push(n)
    } catch {}
  }
  return gone
}

const DAY = 86_400_000
const GONE = ["shipped", "declined", "failed"] // ended: their worktree and branch are no longer needed
export const liveClaim = (db: DB, id: number) => claimAlive((db.prepare("SELECT v FROM kv WHERE k=?").get(`build:${id}`) as { v: string } | undefined)?.v)
const git = (repo: string, ...a: string[]) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" })

/**
 * Old dirs under `wt`, removed (git worktree remove --force, then rm -rf if git did not know it; one `worktree prune` per repo).
 * A `<project>-<id>` dir goes when its ticket is gone or ended (shipped/declined/failed), has no live build claim, and the dir is
 * over a day old; ready/running/fixing/approval/backlog tickets always keep theirs. Any other dir (base/review/scout checkouts)
 * goes after a day unless a process still has its path. `repos` = project name -> repo path. Returns the names removed.
 */
export function sweepTicketWorktrees(db: DB, wt: string, repos: Record<string, string>, now = Date.now(), freed = { bytes: 0 }): string[] {
  const gone: string[] = [],
    prune = new Map<string, string[]>()
  let names: string[] = []
  try {
    names = readdirSync(wt)
  } catch {} // no data-folder worktrees yet: the projects' own .worktrees below still get swept
  const ps = spawnSync("ps", ["-axo", "command="], { encoding: "utf8" }).stdout ?? ""
  const ended = (id: number) => {
    const t = db.prepare("SELECT status FROM tickets WHERE id=?").get(id) as { status: string } | undefined
    return !((t && !GONE.includes(t.status)) || liveClaim(db, id))
  }
  const kb = (d: string) => Number(spawnSync("du", ["-sk", d], { encoding: "utf8" }).stdout?.split(/\s/)[0]) * 1024 || 0 // disk use before the delete, for the daily line
  for (const n of names) {
    const d = `${wt}/${n}`
    try {
      const st = lstatSync(d)
      if (!st.isDirectory() || now - st.mtimeMs < DAY) continue
      const m = n.match(/^(.+)-(\d+)$/),
        repo = m && repos[m[1]]
      let args: string[] | undefined
      if (repo) {
        if (!ended(Number(m![2]))) continue
        freed.bytes += kb(d)
        git(repo, "worktree", "remove", "--force", d)
        args = ["-C", repo]
      } else {
        if (ps.includes(d)) continue
        const gitdir = (() => {
          try {
            return readFileSync(`${d}/.git`, "utf8")
              .match(/^gitdir:\s*(.+)$/m)?.[1]
              ?.trim()
          } catch {}
        })()
        const common = gitdir?.replace(/\/worktrees\/[^/]+\/?$/, "")
        if (common) args = ["--git-dir", common]
        freed.bytes += kb(d)
      }
      rmSync(d, { recursive: true, force: true })
      if (args) prune.set(args.join(" "), args)
      gone.push(n)
    } catch {}
  }
  // `<repo>/.worktrees/*`: worktrees made inside a project's own folder (a builder's `git worktree add`, not Dobby's data folder). Only a folder that
  // is a registered worktree of that repo and is named `<project>-<id>` or sits on a ticket's branch (`dobby/<id>` or the ticket's recorded branch) is touched.
  for (const [project, repo] of Object.entries(repos)) {
    const root = `${repo}/.worktrees`
    let kids: string[] = []
    try {
      kids = readdirSync(root)
    } catch {
      continue
    }
    const registered = git(repo, "worktree", "list", "--porcelain")
      .stdout.split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice(9))
    for (const n of kids) {
      const d = `${root}/${n}`
      try {
        const st = lstatSync(d)
        if (!st.isDirectory() || now - st.mtimeMs < DAY || !registered.includes(realpathSync(d))) continue // git lists real paths
        const branch = git(d, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()
        const row = db.prepare("SELECT id FROM tickets WHERE branch=? AND project=?").get(branch, project) as { id: number } | undefined
        const id = Number(n.match(new RegExp(`^${project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)$`))?.[1] ?? branch.match(/^dobby\/(\d+)$/)?.[1] ?? row?.id)
        if (!id || !ended(id) || ps.includes(d)) continue
        freed.bytes += kb(d)
        git(repo, "worktree", "remove", "--force", d)
        rmSync(d, { recursive: true, force: true })
        prune.set(`-C ${repo}`, ["-C", repo])
        gone.push(`.worktrees/${n}`)
      } catch {}
    }
  }
  for (const args of prune.values()) spawnSync("git", [...args, "worktree", "prune"], { encoding: "utf8" })
  return gone
}

/**
 * Claude Code keeps one transcript folder per working directory under ~/.claude/projects (the path with / and . as -). Every builder worktree
 * leaves one behind. Delete the ones for folders under Dobby's worktree roots (`roots`) that are over `days` old; any other folder is never touched.
 * A folder whose name carries the id of a ticket that is not shipped/declined/failed, or that has a live build claim, stays. 0 days = keep all. Returns how many went.
 */
export function pruneTranscripts(db: DB, roots: string[], days: number, now = Date.now(), base = `${homedir()}/.claude/projects`): number {
  if (!(days > 0)) return 0
  const enc = (p: string) => p.replace(/[/.]/g, "-")
  const prefixes = [
    ...new Set(
      roots.flatMap((r) => {
        let real = r
        try {
          real = realpathSync(r)
        } catch {}
        return [enc(r), enc(real)]
      }),
    ),
  ].map((p) => `${p}-`)
  let n = 0
  let names: string[] = []
  try {
    names = readdirSync(base)
  } catch {
    return 0
  }
  for (const name of names) {
    const prefix = prefixes.find((p) => name.startsWith(p))
    if (!prefix) continue
    try {
      const d = `${base}/${name}`
      const st = lstatSync(d)
      if (!st.isDirectory()) continue
      // last activity = newest file in the folder: appending to a session .jsonl does not change the folder's own mtime
      const last = readdirSync(d).reduce((m, f) => {
        try {
          return Math.max(m, statSync(`${d}/${f}`).mtimeMs)
        } catch {
          return m
        }
      }, st.mtimeMs)
      if (now - last < days * DAY) continue
      // every -<digits> group is a candidate id (a project name can hold digits: `app-2-17`); any open candidate keeps the folder
      const ids = [...name.slice(prefix.length).matchAll(/-(\d+)(?=-|$)/g)].map((m) => Number(m[1]))
      const tickets = ids.map((id) => ({ id, t: db.prepare("SELECT status FROM tickets WHERE id=?").get(id) as { status: string } | undefined }))
      if (tickets.some(({ id, t }) => (t && !GONE.includes(t.status)) || liveClaim(db, id))) continue
      rmSync(d, { recursive: true, force: true })
      // the saved resume ids point into the deleted folder: drop them so a retry starts a fresh session instead of --resume on a missing one
      for (const { id, t } of tickets) if (t) db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`sess:${id}:%`)
      n++
    } catch {}
  }
  return n
}

/** Local `dobby/<id>` branches of tickets shipped/declined/failed over 7 days ago (no live build claim) whose tip is also on a remote: `git branch -D`. Never the checked-out branch (git refuses a worktree's too). Remote branches stay. Returns how many went. */
export function sweepTicketBranches(db: DB, repos: Record<string, string>, now = Date.now()): number {
  let n = 0
  for (const repo of Object.values(repos)) {
    if (!existsSync(repo)) continue
    const head = git(repo, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()
    for (const b of git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/dobby/").stdout.split("\n")) {
      const id = b.match(/^dobby\/(\d+)$/)?.[1]
      if (!id || !/^[\w./-]+$/.test(b) || b === head) continue
      const t = db.prepare("SELECT status, updated_at FROM tickets WHERE id=?").get(Number(id)) as { status: string; updated_at: string } | undefined
      if (!t || !GONE.includes(t.status) || now - Date.parse(t.updated_at) < 7 * DAY || liveClaim(db, Number(id))) continue
      if (!git(repo, "branch", "-r", "--contains", b).stdout.trim()) continue // its tip is on no remote: the only copy of the work (kept local, push refused)
      if (git(repo, "branch", "-D", b).status === 0) n++
    }
  }
  return n
}

/**
 * Processes still running from a worktree that no longer exists (a builder's `wrangler dev` outlives its session:
 * 24 Oct, 683 workerd from 18 deleted worktrees held 4.8 GB). `ps` = `ps -axo pid=,command=` output.
 */
export function orphanPids(ps: string, wt: string, exists: (d: string) => boolean = existsSync, self = process.pid): number[] {
  const pids: number[] = []
  const prefix = `${wt}/`
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/)
    if (!m || Number(m[1]) === self) continue
    const at = m[2].indexOf(prefix)
    if (at < 0) continue
    const name = m[2].slice(at + prefix.length).split(/[/\s]/)[0]
    if (name && !exists(`${wt}/${name}`)) pids.push(Number(m[1]))
  }
  return pids
}

/** orphanPids, stopped (SIGTERM). Returns the pids it signalled. */
export function sweepOrphanProcesses(wt: string): number[] {
  const pids = orphanPids(spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "", wt)
  for (const p of pids) {
    try {
      process.kill(p, "SIGTERM")
    } catch {}
  }
  return pids
}

/** Local time with its offset in front of every console line (tick.log, listener.log, start): the zone `status` uses. Only the tick, listen and start entry points call it. */
export function stampLogs(c: Pick<Console, "log" | "error"> = console, now = () => logStamp()) {
  for (const k of ["log", "error"] as const) {
    const orig = c[k].bind(c)
    c[k] = (...a: unknown[]) => orig(format(...a).replace(/^/gm, `${now()} `))
  }
}

// ---- markdown with frontmatter (roles and dobby.md) ---------------------------
export type Doc = { meta: Record<string, string>; body: string }
/** `---` frontmatter of `key: value` lines (a trailing `# comment` is dropped), then the body. */
export function parseDoc(src: string): Doc {
  const m = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) return { meta: {}, body: src.trim() }
  const meta: Record<string, string> = {}
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":")
    if (i > 0)
      meta[line.slice(0, i).trim()] = line
        .slice(i + 1)
        .replace(/\s+#.*$/, "")
        .trim()
  }
  return { meta, body: m[2].trim() }
}
export const loadRole = (name: string) => {
  const dir = `${dirname(privateConfigPath())}/roles`
  // the owner's edit (dashboard Team page), kept in the config folder so an upgrade does not wipe it. Coach was the Talent Scout: only its `models.scout` / `efforts.scout` still apply; an old scout.md edit is ignored because that prompt no longer exists
  const old = name === "coach" ? "scout" : ""
  const edited = `${dir}/${name}.md`
  const swap = roleSwap(name) // an experiment arm may use another role file or change text in the prompt (src/experiments.ts)
  const doc = parseDoc(readFileSync(swap.file ?? (existsSync(edited) ? edited : `${ROOT}roles/${name}.md`), "utf8"))
  for (const e of swap.edits) doc.body = doc.body.replaceAll(e.find, () => e.replace)
  const chosen = config().models?.[name] ?? (old ? config().models?.[old] : undefined) // config `models`: the owner's model for this role beats the role file's line
  if (chosen) doc.meta.model = chosen
  const effort = config().efforts?.[name] ?? (old ? config().efforts?.[old] : undefined) // config `efforts`: the same for the role's effort
  if (effort) doc.meta.effort = effort
  // Skills the owner approved for this role (Coach card 👍): appended to its instructions, frontmatter stripped.
  const skills = (doc.meta.skills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && existsSync(`${ROOT}skills/${s}/SKILL.md`))
  if (skills.length)
    doc.body += `\n\nSKILLS YOU HAVE (use them when they fit; your role's rules above win if they conflict):\n${skills.map((s) => `\n### ${s}\n${parseDoc(readFileSync(`${ROOT}skills/${s}/SKILL.md`, "utf8").replace(/^<!--.*-->\n/, "")).body}`).join("\n")}`
  return doc
}

// ---- projects ------------------------------------------------------------------
/** Tell the owner (#system-status) that Dobby found a problem and fixed it. Plain words, names not numbers. `key` throttles repeats to one per 6 hours. */
export function fixed(db: DB, text: string, key?: string) {
  if (process.env.NODE_TEST_CONTEXT) return // `node --test` child: fixtures like "Invite link API" must not post to the real #system-status
  if (!chatSetting("selfFixNotes")) return // chat.selfFixNotes (default off): the fix itself is what matters
  if (key) {
    const last = Number((db.prepare("SELECT v FROM kv WHERE k=?").get(`fixed:${key}`) as { v: string } | undefined)?.v ?? 0)
    if (Date.now() - last < 6 * 3600_000) return
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`fixed:${key}`, String(Date.now()))
  }
  void import("./chat/platform.ts")
    .then((p) => p.platform())
    .then((p) => p.team({ kind: "health" }, `🔧 ${text}`))
    .catch(() => {})
}

/** True the first time `key` is seen within `ms` (then remembered): one post per ticket and round, not one per code path. */
export function once(db: DB, key: string, ms = 24 * 3600_000, now = Date.now()): boolean {
  const last = Number((db.prepare("SELECT v FROM kv WHERE k=?").get(`once:${key}`) as { v: string } | undefined)?.v ?? 0)
  if (now - last < ms) return false
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`once:${key}`, String(now))
  return true
}
/** Where per-ticket and per-project progress goes (discord.routes.fixRounds): the work's own channel ("thread", default) or #system-status ("status"). */
export const progressToStatus = () => config().discord.routes?.fixRounds === "status"
/** The daily usage and cost report: #daily-update as Chief of Staff (default), or #system-status (discord.routes.usage "status"). */
export const usageKind = () => (config().discord.routes?.usage === "status" ? ("health" as const) : ("brief" as const))
/**
 * A per-project note that is not Site Reliability work (a re-queue, a fix round): the project's ticket channel as the Program Manager, or
 * #system-status when discord.routes.fixRounds is "status". `key` posts it once a day.
 */
export function projectNote(db: DB, project: string, text: string, key?: string) {
  if (process.env.NODE_TEST_CONTEXT) return
  if (!chatSetting("commentary")) return // chat.commentary (default off)
  if (key && !once(db, key)) return
  if (progressToStatus()) return fixed(db, text)
  void import("./chat/platform.ts")
    .then((p) => p.platform())
    .then((p) => p.team({ kind: "program", project }, text))
    .then((id) => {
      if (id === null) fixed(db, text)
    })
    .catch(() => {}) // no chat: the terminal and outbox, as before
}

/**
 * Read-only roles (Lead, PM) run `claude` here, not in the repo: a `node_modules` at the repo top level makes claude hang at
 * startup (18 Oct: 8 s without it, never with it). Tracked files only, refreshed from the repo's origin/<base>.
 */
/**
 * A worktree or clone made from origin has no graph (graphify-out is not committed), so an agent's first `graphify query` failed with
 * "graph file not found" (audit 24 Oct: 22% of graph calls). Copy the main checkout's graph in. A copy, not a link: `graphify update .`
 * in a worktree must not rewrite the main graph with a branch's code. Re-copied when the main graph is newer (the 05:30 refresh), so
 * long-lived read-only clones stay current. Kept out of commits through the repo's info/exclude.
 */
export function seedGraph(repo: string, dir: string) {
  const from = `${repo}/graphify-out`,
    to = `${dir}/graphify-out`
  if (!existsSync(`${from}/graph.json`)) return
  if (existsSync(`${to}/graph.json`) && statSync(`${to}/graph.json`).mtimeMs >= statSync(`${from}/graph.json`).mtimeMs) return // as new (or updated in place by the agent)
  try {
    mkdirSync(to, { recursive: true })
    for (const f of ["graph.json", "GRAPH_REPORT.md", "manifest.json"]) if (existsSync(`${from}/${f}`)) copyFileSync(`${from}/${f}`, `${to}/${f}`)
    const common = spawnSync("git", ["-C", dir, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).stdout?.trim()
    const exclude = common && `${common.startsWith("/") ? common : `${dir}/${common}`}/info/exclude`
    if (exclude && !(existsSync(exclude) && readFileSync(exclude, "utf8").split("\n").includes("graphify-out/")))
      (mkdirSync(exclude.replace(/\/exclude$/, ""), { recursive: true }), appendFileSync(exclude, "\ngraphify-out/\n"))
  } catch {} // no graph is the old behaviour, never a failed ticket
}

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]

/**
 * Before a new worktree's install: copy-on-write clone the main checkout's node_modules (top level and up to two folders down, for
 * monorepos) when the nearest lockfile above each one is byte-identical in the worktree, so the install that follows is a quick
 * top-up and a worktree costs almost no disk. npm and yarn otherwise write a full copy per worktree (2-4 GB on an Expo app).
 * Clones only: same volume required (macOS `cp -c` silently falls back to a full copy across volumes), Linux uses
 * `--reflink=always`. Skipped when the install wipes node_modules anyway (rm -rf). Async: workers share one process.
 * Returns the folders seeded, `why` not (empty when all were), and `fresh`: every folder was seeded and the main checkout's install is
 * newer than its npm lockfile, so a following `npm ci` would only redo the same install. Never throws, never fails the ticket.
 */
export async function seedDeps(repo: string, wt: string, install = ""): Promise<{ seeded: string[]; why: string; fresh: boolean }> {
  const none = (why: string) => ({ seeded: [] as string[], why, fresh: false })
  try {
    if (/\brm -rf?\b/.test(install)) return none("")
    if (statSync(repo).dev !== statSync(dirname(wt)).dev) return none("main checkout is on another disk")
    const found: string[] = []
    const walk = (rel: string, depth: number) => {
      let kids
      try {
        kids = readdirSync(rel ? `${repo}/${rel}` : repo, { withFileTypes: true })
      } catch {
        return
      }
      for (const k of kids) {
        if (!k.isDirectory() || k.name.startsWith(".")) continue
        const path = rel ? `${rel}/${k.name}` : k.name
        if (k.name === "node_modules") found.push(path)
        else if (depth < 2) walk(path, depth + 1)
      }
    }
    walk("", 0)
    if (!found.length) return none("main checkout has no installed dependencies to reuse") // neutral: a Python, Go or Rust repo has no node_modules (.venv, vendor, target)
    /** The nearest lockfile above `rel`'s folder, as `{ lock, same }` (same = byte-identical in the worktree); null when there is none. */
    const lockOf = (rel: string) => {
      for (let dir = dirname(rel); ; dir = dirname(dir)) {
        const at = dir === "." ? "" : `${dir}/`
        const lock = LOCKFILES.find((f) => existsSync(`${repo}/${at}${f}`))
        if (lock) return { lock: `${repo}/${at}${lock}`, same: existsSync(`${wt}/${at}${lock}`) && readFileSync(`${repo}/${at}${lock}`).equals(readFileSync(`${wt}/${at}${lock}`)) }
        if (dir === ".") return null
      }
    }
    const present = (path: string) => {
      try {
        lstatSync(path)
        return true
      } catch {
        return false
      }
    } // a dangling symlink counts
    const clone = process.platform === "darwin" ? ["-cR"] : ["-a", "--reflink=always"]
    const seeded: string[] = []
    let why = "",
      fresh = true
    for (const rel of found) {
      const l = lockOf(rel)
      if (present(`${wt}/${rel}`) || !existsSync(dirname(`${wt}/${rel}`))) {
        fresh = false
        continue
      }
      if (!l?.same) {
        why ||= "lockfile differs from main checkout"
        fresh = false
        continue
      }
      let err = ""
      const ok = await new Promise<boolean>((done) => {
        const cp = spawn("cp", [...clone, `${repo}/${rel}`, `${wt}/${rel}`], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 })
        cp.stderr.on("data", (c) => {
          err += c
        })
        cp.on("error", (e) => {
          err ||= e.message
          done(false)
        }).on("close", (code) => done(code === 0))
      })
      if (ok) {
        await dropStrayLinks(wt, rel)
        seeded.push(rel)
        // npm writes node_modules/.package-lock.json on every install: older than the lockfile = the main checkout's packages may be stale
        const hidden = `${repo}/${rel}/.package-lock.json`
        if (!(existsSync(hidden) && statSync(hidden).mtimeMs >= statSync(l.lock).mtimeMs)) fresh = false
      } else {
        fresh = false
        why ||= `clone failed: ${clip(err.trim() || "cp failed", 100)}`
        await rm(`${wt}/${rel}`, { recursive: true, force: true }).catch(() => {})
      } // half a clone is worse than none
    }
    return { seeded, why: seeded.length ? "" : why, fresh: fresh && seeded.length === found.length }
  } catch (e) {
    return none(`clone failed: ${clip((e as Error).message, 100)}`)
  }
}

/**
 * A clone copies symlinks as they are: a link in the main checkout's node_modules that loops (node_modules/node_modules -> node_modules,
 * 29 Nov: ERR_MODULE_NOT_FOUND in ~200 tests of every build folder) or points outside the worktree (an absolute link into the main
 * checkout) would break or leak into the worktree. Removes those from the cloned `dir`; links that stay inside the worktree are kept.
 */
async function dropStrayLinks(wt: string, rel: string) {
  try {
    const dir = `${wt}/${rel}`,
      root = realpathSync(wt) // lexical targets below are resolved against real paths (macOS /var is a link to /private/var)
    const inside = (p: string) => p === root || p.startsWith(`${root}/`)
    for (const k of await readdir(realpathSync(dir), { recursive: true, withFileTypes: true })) {
      if (!k.isSymbolicLink()) continue
      const link = join(k.parentPath, k.name)
      let stray = !inside(resolve(k.parentPath, readlinkSync(link)))
      if (!stray)
        try {
          stray = !inside(realpathSync(link))
        } catch (e) {
          stray = (e as NodeJS.ErrnoException).code === "ELOOP"
        } // dangling inside the worktree: kept
      if (stray) await rm(link, { force: true })
    }
  } catch {} // never fails the ticket: the install that follows is the safety net
}

/** Main-checkout node_modules folders that hold a symlink named node_modules (a stray self-link): seedDeps removes it from clones, dobby doctor warns. */
export function selfLinkedModules(repo: string): string[] {
  const link = `${repo}/node_modules/node_modules`
  try {
    return lstatSync(link).isSymbolicLink() ? [link] : []
  } catch {
    return []
  }
}

/** `worktrees.shareDeps` ("clone" default, "off"), with the project's `share_deps` line in its dobby.md winning. */
export const shareDepsMode = (p?: { shareDeps?: "clone" | "off" }): "clone" | "off" => p?.shareDeps ?? config().worktrees?.shareDeps ?? "clone"

/** `verify.rebaseFirst` (default true), with the project's `verify_rebase_first` line in its dobby.md winning. */
export const rebaseFirst = (p?: { rebaseFirst?: boolean }): boolean => p?.rebaseFirst ?? config().verify?.rebaseFirst ?? true

/**
 * A new worktree's dependencies (seedDeps) plus the tick.log line saying what happened (`id` = the ticket). Returns true when the
 * project's `npm ci` can be skipped: its node_modules was cloned from an install that matches the lockfile. Any other install command still runs as a top-up.
 */
export async function reuseDeps(repo: string, wt: string, install: string, mode: "clone" | "off", id?: number): Promise<boolean> {
  if (mode === "off" || /^(true|:)?$/.test(install.trim())) return false
  const r = await seedDeps(repo, wt, install)
  const tag = id ? `#${id} deps:` : "deps:"
  if (r.seeded.length) console.log(`${tag} reused ${r.seeded.length === 1 ? "node_modules from main checkout (lockfile matches)" : `${r.seeded.length} node_modules folders from main checkout`}`)
  else if (r.why) console.log(`${tag} full install, ${r.why}`)
  return r.fresh && install.trim() === "npm ci"
}

export function readOnlyDir(db: DB, p: { name: string; repo: string; base: string }): string {
  const dir = `${home(config().paths.data)}/ro/${p.name}`
  const git = (...a: string[]) => spawnSync("git", a, { encoding: "utf8" }).status === 0
  if (!existsSync(`${dir}/.git`) && !git("clone", "-q", "--local", "--no-checkout", p.repo, dir)) return p.repo
  const ok = git("-C", dir, "fetch", "-q", "origin", `+refs/remotes/origin/${p.base}:refs/src/base`) && git("-C", dir, "checkout", "-q", "-f", "--detach", "refs/src/base")
  if (ok) seedGraph(p.repo, dir)
  if (!ok) fixed(db, `The clean read-only copy of ${p.name} could not be refreshed, so planning for ${p.name} is using the full project folder (it can freeze). I'll keep trying.`, `ro:${p.name}`)
  return ok ? dir : p.repo
}

/** A project whose verify is empty or `true` checks nothing, so nothing it builds may merge on its own. The plain notice, or "" when it has a test command. */
export const noTestCommand = (p: { name: string; verify: string }) =>
  /^(true|:)?$/.test(p.verify.trim())
    ? `no test command for ${p.name}: set verify in projects/${p.name}.md, which is ${projectDocPath(p.name) ?? `${projectsDir()}/${p.name}.md`} on this machine. Add a line such as \`verify: npm test\` to it (the \`verify\` setting is the command Dobby runs to check a build), then run \`dobby confirm ${p.name}\` if the project is not confirmed yet, and queue the ticket again`
    : ""
/** `confirmed: false` = onboarded by `dobby init <project>`, the owner has not confirmed its goal and rules yet: no ticket of it is built. Absent = confirmed (every project from before). */
export type Project = {
  confirmed?: boolean
  name: string
  repo: string
  base: string
  upstream?: string
  install: string
  verify: string
  priority: number
  jev: boolean
  jevModel?: boolean
  paused: boolean
  rules: string
  deploy?: string
  deploy_dir?: string
  deploy_copy?: string[]
  migrations?: string
  areas?: string[]
  areaTests?: Area[]
  scopedVerify?: boolean
  relatedRepos?: string[]
  ownerWords?: boolean
  scoutMerge?: "auto" | "ask"
  autoPromote?: boolean
  splitMaxParts?: number
  overlapWait?: boolean
  shareDeps?: "clone" | "off"
  rebaseFirst?: boolean
  cacheTtl?: "5m" | "default"
  buildSkipHooks?: string[]
  builderCommands?: string[]
  done?: Partial<Done>
  skills?: Record<string, string[]>
  device?: Device
  sizes?: Record<string, SizeOverride>
  gates?: Partial<Gates>
  app?: Partial<AppCfg>
  watch?: Watch
}
/** The project file in a repo root: dobby.md, or foreman.md from before the rename. */
const repoDoc = (dir: string) => [`${dir}/dobby.md`, `${dir}/foreman.md`].map(home).find((p) => existsSync(p))
/** A project joins the company by having a dobby.md: in its repo root, or a draft <name>.md in ~/.config/dobby/projects (or this repo's projects/). `paused: true` = no Lead runs. */
/** The project's install command. Prose ("none needed (static site)") is not a shell command: it means nothing to install, like an unset line. */
export const installCmd = (v?: string) => (!v?.trim() || /^(none|no|n\/a|nothing|not needed|skip)\b/i.test(v.trim()) ? "true" : v.trim())
/** The reason an unconfirmed project's tickets wait (shown as "waiting: ..."). */
export const unconfirmedWhy = (name: string) => `confirm projects/${name}.md (goal, rules, verify)`
/** Projects that may get chat channels on their own: an unconfirmed one (`confirmed: false`) has posted nothing and made no channels until `dobby confirm`. */
export const chatProjects = () =>
  Object.values(loadProjects())
    .filter((p) => p.confirmed !== false)
    .map((p) => p.name)
/** The file loadProjects reads for a project. */
const projectDocPath = (name: string) =>
  repoDoc(`${config().paths.projects}/${name}`) ??
  draftDirs()
    .map((d) => `${d}/${name}.md`)
    .find((p) => existsSync(p))
/** A section of a project file's body: the text under `## <heading>` up to the next `## `, or "". */
const section = (body: string, heading: string) => body.match(new RegExp(`^## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m"))?.[1].trim() ?? ""
/** `dobby confirm <project>`: what the project will run under (goal, verify, install, may-do, always-ask), and the project confirmed (its `confirmed: false` line goes). Already confirmed: says so, changes nothing. */
export function confirmProject(name: string): string {
  const p = loadProjects()[name],
    file = p && projectDocPath(name)
  if (!p || !file) return `No project called ${name}.`
  if (p.confirmed !== false) return `${name} is already confirmed.`
  const src = readFileSync(file, "utf8")
  writeFileSync(
    file,
    src.replace(/^---\n[\s\S]*?\n---/, (fm) => fm.replace(/\nconfirmed:[^\n]*/, "")),
  ) // front matter only
  const may = section(p.rules, "Agents may do on their own"),
    ask = section(p.rules, "Always ask me")
  return [
    `Confirmed ${name}; its tickets can be built now.`,
    `Goal: ${section(p.rules, "Goal") || "(none written)"}`,
    `Verify: ${noTestCommand(p) ? "(none: set verify in the project file; builds stay stopped until you do)" : p.verify}`,
    `Install: ${p.install === "true" ? "(nothing)" : p.install}`,
    `Agents may do on their own: ${may || "(nothing written)"}`,
    `Always ask: ${ask || "(nothing written)"}`,
  ].join("\n")
}
/** Every project file loadProjects reads: [name, path]. */
function projectFiles(): [string, string][] {
  const root = config().paths.projects
  const draft = (name: string) =>
    draftDirs()
      .map((d) => `${d}/${name}.md`)
      .find((p) => existsSync(p))
  const names = new Set([
    ...(existsSync(home(root)) ? readdirSync(home(root)) : []).filter((n) => repoDoc(`${root}/${n}`)),
    ...draftDirs().flatMap((d) =>
      readdirSync(d)
        .filter(isProjectDraft)
        .map((f) => f.slice(0, -3)),
    ),
  ])
  return [...names].map((n) => [n, repoDoc(`${root}/${n}`) ?? draft(n)!])
}
/** Unknown or misspelled frontmatter keys and wrong-typed values in every project file, one line each ("<name>: unknown key overlapWait (ignored); did you mean overlap_wait?"). */
export function projectIssues(): string[] {
  return projectFiles().flatMap(([name, file]) => metaIssues(parseDoc(readFileSync(file, "utf8")).meta).map((i) => `${name}: ${i}`))
}
const warnedIssues = new Set<string>()
export function loadProjects(): Record<string, Project> {
  const out: Record<string, Project> = {}
  const root = config().paths.projects
  for (const [name, file] of projectFiles()) {
    const d = parseDoc(readFileSync(file, "utf8"))
    for (const i of metaIssues(d.meta))
      if (!warnedIssues.has(`${name}: ${i}`)) {
        warnedIssues.add(`${name}: ${i}`)
        console.error(`warning: project file ${name}: ${i}`)
      } // once per process, loadProjects runs all the time
    out[name] = {
      name,
      ...(d.meta.confirmed === "false" ? { confirmed: false } : {}),
      repo: home(d.meta.repo ?? `${root}/${name}`),
      base: d.meta.base ?? "main",
      ...(/^[\w.-]+\/[\w.-]+$/.test(d.meta.upstream ?? "") ? { upstream: d.meta.upstream } : {}),
      install: installCmd(d.meta.install),
      verify: d.meta.verify ?? "true",
      priority: Number(d.meta.priority ?? 5),
      jev: d.meta.jev !== "off",
      ...(d.meta.jev_model === "on" || d.meta.jev_model === "off" ? { jevModel: d.meta.jev_model === "on" } : {}),
      paused: d.meta.paused === "true",
      rules: d.body,
      deploy: d.meta.deploy,
      deploy_dir: d.meta.deploy_dir,
      deploy_copy: (d.meta.deploy_copy ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      migrations: d.meta.migrations,
      areas: (d.meta.areas ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      ...(areasFromMeta(d.meta).length ? { areaTests: areasFromMeta(d.meta) } : {}),
      ...(d.meta.scoped_verify === "off" || d.meta.scoped_verify === "false" ? { scopedVerify: false } : {}),
      ...(d.meta.related_repos
        ? {
            relatedRepos: d.meta.related_repos
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          }
        : {}),
      ownerWords: d.meta.owner_words !== "off",
      scoutMerge: d.meta.scout_merge === "auto" ? "auto" : "ask",
      autoPromote: d.meta.auto_promote !== "off",
      ...(/^\d+$/.test(d.meta.split_max_parts ?? "") ? { splitMaxParts: Number(d.meta.split_max_parts) } : {}),
      ...(d.meta.overlap_wait === "off" ? { overlapWait: false } : {}),
      ...(d.meta.verify_rebase_first === "true" || d.meta.verify_rebase_first === "false" ? { rebaseFirst: d.meta.verify_rebase_first === "true" } : {}),
      ...(d.meta.share_deps === "clone" || d.meta.share_deps === "off" ? { shareDeps: d.meta.share_deps } : {}),
      ...(d.meta.cache_ttl === "5m" || d.meta.cache_ttl === "default" ? { cacheTtl: d.meta.cache_ttl } : {}),
      ...(d.meta.build_skip_hooks
        ? {
            buildSkipHooks: d.meta.build_skip_hooks
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          }
        : {}),
      ...(d.meta.builder_commands
        ? {
            builderCommands: d.meta.builder_commands
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          }
        : {}),
      ...(doneOverrides(d.meta) ? { done: doneOverrides(d.meta) } : {}),
      skills: roleSkills(d.meta),
      device: deviceOf(d.meta),
      sizes: sizeOverrides(d.meta),
      ...(projectGates(d.meta, gatesSchema) ? { gates: projectGates(d.meta, gatesSchema) } : {}),
      ...(projectApp(d.meta) ? { app: projectApp(d.meta) } : {}),
      ...(projectWatch(d.meta) ? { watch: projectWatch(d.meta) } : {}),
    }
  }
  return out
}

/** `size_<name>: action=split model=opus budget=8 builds=2` lines in a project's dobby.md: what that size does for this project only. */
const sizeOverrides = (meta: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(meta)
      .filter(([k]) => k.startsWith("size_"))
      .map(([k, v]) => [k.slice(5), parseOverride(v)]),
  )
setSizeOverrides((p) => {
  try {
    return loadProjects()[p]?.sizes
  } catch {
    return undefined
  }
})

/** `skills_<role>: a, b` lines in a project's dobby.md: skills from the repo's .claude/skills that role should use. */
const roleSkills = (meta: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(meta)
      .filter(([k]) => k.startsWith("skills_"))
      .map(([k, v]) => [
        k.slice(7),
        v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      ]),
  )
const KIND_ROLE: Record<string, string> = { build: "builder", check: "checker", review: "reviewer", design: "designer" }
/** Per-project role skills (owner, 9 Nov): the run is told which repo skills to load and gets the Skill tool, also where --tools narrows the set.
 *  Names only go in the prompt; the Skill tool loads a skill's text when the agent needs it, so a backend ticket pays nothing for a UI skill. */
export function withProjectSkills<T extends { project: string; kind: string; prompt: string; cwd?: string; args?: string[] }>(o: T, projects?: Record<string, Project>): T {
  const role = KIND_ROLE[o.kind]
  if (!role) return o
  const want = (projects ?? loadProjects())[o.project]?.skills?.[role] ?? []
  const have = want.filter((s) => /^[\w.-]+$/.test(s) && existsSync(`${o.cwd ?? process.cwd()}/.claude/skills/${s}/SKILL.md`))
  if (!have.length) return o
  const args = (o.args ?? []).slice()
  for (const flag of ["--tools", "--allowedTools"]) {
    const i = args.indexOf(flag)
    if (i >= 0 && !args[i + 1].split(",").includes("Skill")) args[i + 1] = `${args[i + 1]},Skill`
  }
  return {
    ...o,
    args,
    prompt: `${o.prompt}\n\nPROJECT SKILLS (this repo's .claude/skills, picked by the owner for the ${role}): ${have.join(", ")}. Load each one that fits this work with the Skill tool before you start; your role's rules and the project rules win if they conflict.`,
  }
}

/** Policy context for a project's tickets: `owner_words: off` in projects/<p>.md (ownerWords false) turns the soft ticket-text words off. Add `title` per ticket. */
export const policyCtx = (project?: string): Ctx => ({ project, ownerWords: project ? loadProjects()[project]?.ownerWords : undefined })
/** The project Dobby files its own tickets under (config selfProject, default "dobby"), or undefined when it has no project file: nothing is filed on a project that does not exist. */
export const selfProject = (): string | undefined => {
  const n = config().selfProject ?? "dobby"
  return loadProjects()[n] ? n : undefined
}
/** Scout PRs: config scout.merge, else `scout_merge: auto` in the self project's file = strict review + injection check merge them without a tap (default ask). */
export const scoutMerge = () => config().coach?.merge ?? loadProjects()[selfProject() ?? ""]?.scoutMerge ?? "ask"

// ---- budget ------------------------------------------------------------------
/** noFive: the plan has no 5-hour limit (verified Ultra, Oct 2026); fiveUsed is then 0 and only the week paces. */
export type Usage = { fiveUsed: number; weekUsed: number; weekMsToReset: number; fiveMsToReset?: number; ageMs?: number; noFive?: true; estimatedFrom?: number }
const FIVE_H = 5 * 3600_000
const WEEK_MS = 7 * 24 * 3600_000
/**
 * Pacing (owner, 17 Oct): spend the weekly remainder evenly over the 5-hour windows left, heavier at night (23-08, Dobby
 * alone: x1.6) and lighter by day (the owner's own sessions share the window: x0.64; 9 of 24 hours are night, so they
 * average out to 1). Returns the 5-hour % cap for now: day 20-60%, night 30-90%.
 * weekPerFive = weekly % per 1% of a 5-hour window (measured from usage ticks; ~0.1: a full window is ~10% of the week).
 * Behind weekly pace (less used than the share of the week gone, owner 17 Oct): no day cut, and the gap is caught up within a day.
 * weekCap = the weekly % Dobby may reach (pacing.weekCap); the week's target is that, not 100. At 100 the numbers are the ones above.
 */
export function paceCap(u: Usage, night: boolean, weekPerFive = 0.1, weekCap = 100, top = nearResetMax(), fixed = config().pacing?.fiveCap) {
  if (fixed) return fixed // pacing.fiveCap: a flat 5-hour cap, no pacing (the week still stops at weekCap)
  const windowsLeft = Math.max(1, u.weekMsToReset / FIVE_H)
  const perWindow = Math.max(0, weekCap - u.weekUsed) / windowsLeft / weekPerFive // this window's share, in 5-hour %
  // Unused room (owner, 17 Oct): the gap behind weekly pace is spent over the next 5 windows (~1 day), not the whole week.
  const behindBy = Math.max(0, weekCap * (1 - u.weekMsToReset / (7 * 24 * 3600_000)) - u.weekUsed)
  const want = perWindow + behindBy / Math.min(windowsLeft, 5) / weekPerFive
  // Use it or lose it (owner, 17 Oct: "let it decide on its own", no fixed hour or %): this window's unused room vanishes at
  // reset, so it is fair game when spending it still leaves the week at or behind pace at that reset. The owner keeps a
  // reserve for urgent work ("we would need some tokens left"): the day/night ceiling's share, shrinking to 0 as reset nears.
  const left = (u.fiveMsToReset ?? FIVE_H) / FIVE_H
  const paceAtReset = weekCap * (1 - (u.weekMsToReset - left * FIVE_H) / (7 * 24 * 3600_000))
  // the raise tops out at pacing.nearResetMax (default 90), never 100: builds still running at the reset would run into the plan's limit
  if (u.weekUsed + (100 - u.fiveUsed) * weekPerFive <= paceAtReset) {
    const floor = Math.min(top, night ? 90 : 60)
    return Math.round(top - (top - floor) * left)
  }
  return Math.round(night ? Math.min(90, Math.max(30, want * 1.6)) : Math.min(60, Math.max(20, want * (behindBy > 0 ? 1 : 0.64))))
}

/**
 * Has the user queued any work yet? A fresh install spends nothing until then (pacing.idleUntilQueued, default true): no planning, Product
 * Manager, Engineering Manager or Scout runs. Any ticket that ever left the backlog counts, and once true it stays true (kv work:queued).
 */
export function workQueued(db: DB): boolean {
  if (config().pacing?.idleUntilQueued === false || kv(db, "work:queued")) return true
  if (!db.prepare("SELECT 1 FROM tickets WHERE status <> 'backlog' LIMIT 1").get()) return false
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('work:queued', '1')").run()
  return true
}

/** Idle 5-hour window (owner, 19 Oct): at or past its midpoint and still under 30% used, so there is room the queue is not filling. */
export const windowIdle = (u: Usage) => u.fiveMsToReset !== undefined && u.fiveMsToReset <= FIVE_H / 2 && u.fiveUsed < 30

/** The most of the weekly plan Dobby may use (pacing.weekCap, default STARTING_WEEK_CAP); the rest is the owner's. */
export const weekCapSetting = () => config().pacing?.weekCap ?? STARTING_WEEK_CAP
/** The highest the near-reset raise takes the 5-hour cap (pacing.nearResetMax, default 90). */
export const nearResetMax = () => config().pacing?.nearResetMax ?? 90
/** No usage reading to confirm room (pacing.unconfirmed): "stop" (default) starts nothing, "fallback" paces on an estimate or the blind daily cap as before. */
export const unconfirmedMode = () => config().pacing?.unconfirmed ?? "stop"

/** May an unattended run start now? The 5-hour window stays under the pace cap (or the owner's one-window override); the week stays under weekCap. */
/** Builds running in this process: each is counted against the week until it finishes, because the usage reading lags behind them. */
let building = 0
// ponytail: flat guess per build (0.3-0.5% of the week, owner 6 Oct); measure it from usage_steps if it matters
export const WEEK_PER_BUILD = 0.5
/** Weekly % one running build is held at (pacing.weekPerBuild, default 0.5). */
export const weekPerBuild = () => config().pacing?.weekPerBuild ?? WEEK_PER_BUILD
/** 5-hour % one running build is held at (pacing.fivePerBuild, default weekPerBuild / weekly-% per 5-hour-%, ~5). */
export const fivePerBuild = (weekPerFive = 0.1) => config().pacing?.fivePerBuild ?? weekPerBuild() / (weekPerFive > 0 ? weekPerFive : 0.1)
/** Claim a build slot (call right after the budget check, with no await between): returns the release. */
export const reserveBuild = () => {
  building++
  let done = false
  return () => {
    if (!done) {
      done = true
      building--
    }
  }
}
/** Builds running now: the ones this process reserved, or the tickets marked running (`dobby run`, other processes), whichever is more. */
export const runningBuilds = (db: DB) => Math.max(building, (db.prepare("SELECT id FROM tickets WHERE status='running'").all() as { id: number }[]).filter((t) => liveClaim(db, t.id)).length) // a dead builder's ticket (crash, reboot) holds no cap: resetOrphans puts it back later
/** Claude's extra usage starts at 100% of a window: nothing starts there, whatever the caps or an override say. */
const HARD_STOP = 100
export function budgetAllows(
  u: Usage,
  hour: number,
  capOverride?: number,
  weekPerFive?: number,
  weekCap = weekCapSetting(),
  running = building,
): { ok: boolean; why: string; cap: number; paceBrake?: boolean } {
  const night = hour >= 23 || hour < 8
  const cap = Math.min(capOverride ?? paceCap(u, night, weekPerFive, weekCap), HARD_STOP) // the owner can raise it for one window from the pause ping
  if (u.weekUsed >= HARD_STOP) return { ok: false, why: `weekly at ${u.weekUsed}%: Dobby never runs at 100%, so extra usage is never spent`, cap: 0 }
  if (!u.noFive && u.fiveUsed >= HARD_STOP) return { ok: false, why: `5-hour window at ${u.fiveUsed}%: Dobby never runs at 100%, so extra usage is never spent`, cap: 0 }
  // the week first: over its cap the pace cap collapses, and blaming the 5-hour window offers buttons that cannot help
  const wk = Math.min(weekCap, HARD_STOP)
  if (u.weekUsed + running * weekPerBuild() >= wk) return { ok: false, why: `weekly at ${u.weekUsed}%${running ? ` with ${running} build(s) running` : ""} (your cap is ${wk}%)`, cap }
  if (u.noFive) {
    // No 5-hour window to pace by: keep the week at most one day ahead of an even spend toward weekCap.
    const ahead = Math.round(weekCap * (1 - u.weekMsToReset / WEEK_MS) + weekCap / 7)
    if (config().pacing?.evenPace !== false && u.weekUsed + running * weekPerBuild() >= ahead)
      return { ok: false, why: `weekly at ${u.weekUsed}%, a day ahead of an even pace (${ahead}%)`, cap: 100, paceBrake: true }
    return { ok: true, why: `weekly ${u.weekUsed}%/${ahead} (no 5-hour limit)`, cap: 100 }
  }
  if (u.fiveUsed >= cap) return { ok: false, why: `5-hour window at ${u.fiveUsed}% (pace cap ${cap}%)`, cap }
  // running builds have not shown up in the reading yet: each holds its share, so parallel workers cannot all start just under the cap
  const held = running * fivePerBuild(weekPerFive)
  if (u.fiveUsed + held >= cap) return { ok: false, why: `5-hour window at ${u.fiveUsed}% with ${running} build(s) running (pace cap ${cap}%)`, cap }
  return { ok: true, why: `5-hour ${u.fiveUsed}%/${cap}, weekly ${u.weekUsed}%`, cap }
}

/** "Keep building" (button on the pause ping): the raised 5-hour cap until that window resets, else undefined. */
export const capOverride = (db: DB, now = Date.now()) => {
  const o = JSON.parse((db.prepare("SELECT v FROM kv WHERE k='budget:override'").get() as { v: string } | undefined)?.v ?? "null") as { until: number; cap: number } | null
  return o && o.until > now ? Math.min(o.cap, KEEP_GOING_MAX) : undefined // an override saved before the 90% ceiling (up to 100) is read as 90
}

/** API-key mode (config billing.mode): runs pay by the token, so there are no plan windows to pace. */
export const apiKeyMode = () => config().billing?.mode === "apiKey"
/** The "keep building up to N%" buttons on a pause ping: plan windows only. A key has dollars against a daily cap, no 5-hour window to raise. */
// never 100: at 100% Claude spends extra usage. At 90% or more there is nothing left to offer.
export const KEEP_GOING_MAX = 90
export const keepGoingCaps = (fiveUsed: number | undefined, keyMode = apiKeyMode()) => (keyMode ? [] : [70, 80, KEEP_GOING_MAX].filter((c) => c > Math.ceil(fiveUsed ?? 0)))
/** May a run start in API-key mode? Dollars spent (runs.cost_usd) stay under dailyUsd for the last 24 hours and weeklyUsd for the last 7 days. */
export function spendAllows(
  db: DB,
  b = config().billing ?? { mode: "apiKey" as const, dailyUsd: 20 },
  now = Date.now(),
  running = building,
  estimate = buildEstimate(db),
): { ok: boolean; why: string; cap: number } {
  const spent = (ms: number) => (db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM runs WHERE at >= ?").get(new Date(now - ms).toISOString()) as { s: number }).s
  // Builds still running have not written their cost yet: each is reserved at the average build cost, so parallel workers cannot all start under the cap and overshoot it together.
  const held = running * estimate
  const day = spent(24 * 3600_000) + held,
    week = b.weeklyUsd ? spent(7 * 24 * 3600_000) + held : 0
  const hold = held > 0 ? ` (incl. $${held.toFixed(2)} for ${running} running)` : ""
  if (day >= b.dailyUsd) return { ok: false, why: `API key: $${day.toFixed(2)} in 24 hours${hold} (cap $${b.dailyUsd})`, cap: 0 }
  if (b.weeklyUsd && week >= b.weeklyUsd) return { ok: false, why: `API key: $${week.toFixed(2)} in 7 days${hold} (cap $${b.weeklyUsd})`, cap: 0 }
  return { ok: true, why: `API key: $${day.toFixed(2)} of $${b.dailyUsd} in 24 hours${b.weeklyUsd ? `, $${week.toFixed(2)} of $${b.weeklyUsd} in 7 days` : ""}`, cap: 100 }
}
/** Plan mode's optional dollar cap (config pacing.planDailyUsd / planWeeklyUsd): over it in the last 24 hours / 7 days (runs.cost_usd), no run starts. Neither set = always ok. */
export function planSpendAllows(db: DB, p = config().pacing, now = Date.now(), running = building, estimate = running ? buildEstimate(db) : 0): { ok: boolean; why: string; cap: number } {
  const spent = (ms: number) => (db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM runs WHERE at >= ?").get(new Date(now - ms).toISOString()) as { s: number }).s + running * estimate
  if (p?.planDailyUsd) {
    const d = spent(24 * 3600_000)
    if (d >= p.planDailyUsd) return { ok: false, why: `plan spend cap: $${d.toFixed(2)} in 24 hours (cap $${p.planDailyUsd})`, cap: 0 }
  }
  if (p?.planWeeklyUsd) {
    const w = spent(7 * 24 * 3600_000)
    if (w >= p.planWeeklyUsd) return { ok: false, why: `plan spend cap: $${w.toFixed(2)} in 7 days (cap $${p.planWeeklyUsd})`, cap: 0 }
  }
  return { ok: true, why: "", cap: 100 }
}
/** The status word shown for a ticket: a failed one that only needs the owner reads "needs you". */
export const statusWord = (t: { status: string; note?: string | null }) => (t.status === "failed" && /^needs you:/.test(t.note ?? "") ? "needs you" : t.status)
/** The last line of `dobby run <id>`. A ticket handed to the owner is stored as failed with a "needs you:" note, but it is not a failure. Still ready = nothing was built (the run exits 1). */
export const runEndText = (id: number, t?: { status: string; note?: string | null }) =>
  t?.status === "failed" && /^needs you:/.test(t.note ?? "")
    ? `#${id} needs you: ${(t.note ?? "").slice(10).trim()}`
    : t?.status === "ready"
      ? `#${id} was not built and is back in the queue${t.note ? `: ${t.note}` : ""}. Run dobby run ${id} again, or see dobby show ${id}`
      : `#${id} now ${t?.status}`

/** What one more ticket is expected to cost: the average total (build, tests, checks, fixes) of the last 20 tickets that cost anything, else $1.00 (batch 6 tickets cost $0.20 to $1.29; a build row alone undercounts). */
export function buildEstimate(db: DB): number {
  const r = db.prepare("SELECT AVG(s) AS a FROM (SELECT SUM(cost_usd) AS s FROM runs WHERE ticket IS NOT NULL GROUP BY ticket HAVING s > 0 ORDER BY MAX(rowid) DESC LIMIT 20)").get() as {
    a: number | null
  }
  return r.a ?? 1
}

/** review-scan's budget: the builders' answer, or the looser reviewCap when that still has room (never past weekCap). */
// never lifts a hard stop (a limit hold or a zero cap says cap 0) or a guess (estimated usage)
// reviewPace "cap" (default): the one-day-ahead weekly brake stops new builds only; reviews (which unblock merges) run on to weekCap.
export function reviewBudget(g: { ok: boolean; why: string; cap: number; paceBrake?: boolean }, u: Usage | null, reviewCap?: number, reviewPace = config().reviewPace ?? "cap", db?: DB) {
  if (!g.ok && g.paceBrake && reviewPace === "cap" && u && !u.estimatedFrom && u.weekUsed < Math.min(weekCapSetting(), HARD_STOP)) {
    // the pace brake refusal skipped planCapped's dollar cap (pacing.planDailyUsd / planWeeklyUsd): check it here
    const s = db ? planSpendAllows(db) : null
    if (s && !s.ok) return s
    return { ok: true, why: `weekly ${u.weekUsed}%/${weekCapSetting()} (reviews run past the pace brake; builders wait)`, cap: g.cap }
  }
  if (g.ok || !u || !g.cap || u.estimatedFrom || !reviewCap || reviewCap <= g.cap || u.weekUsed >= weekCapSetting() || u.fiveUsed >= reviewCap) return g
  return { ok: true, why: `5-hour ${u.fiveUsed}%/${reviewCap} (review cap; builders stop at ${g.cap}%)`, cap: reviewCap }
}

/** The usage reader: the owner's explicit paths.usageCli wins, else the claude-usage-limits package bundled in node_modules. */
export function resolveUsageCli(explicit = config().paths.usageCli, bundled = bundledUsageCli) {
  return explicit ? home(explicit) : bundled()
}
function bundledUsageCli() {
  try {
    return join(dirname(createRequire(import.meta.url).resolve("claude-usage-limits/package.json")), "bin/cli.js")
  } catch {
    return ""
  }
}
const USAGE_CLI = resolveUsageCli()
const USAGE_TIMEOUT_MS = 30_000 // audit #14: no timeout meant a hung CLI hung the tick while health said "running"
/** A snapshot older than this is stale: pacing.staleMinutes (default 30). */
export const usageStaleMs = () => (config().pacing?.staleMinutes ?? 30) * 60_000
const usageCli = () => spawnSync("node", [USAGE_CLI, "--json", "--host", "claude"], { cwd: homedir(), encoding: "utf8", timeout: USAGE_TIMEOUT_MS }).stdout ?? ""
// The snapshot only moves when Claude Code calls the API, so with no session open it goes stale and builds stop: nothing then
// refreshes it (a deadlock until the owner opens Claude). The plugin's own live reader takes a fresh one (the /usage endpoint).
const USAGE_LIVE = USAGE_CLI.replace(/bin\/cli\.js$/, "skills/usage-limits/scripts/live.js")
const USAGE_REFRESH_EVERY_MS = 10 * 60_000
/**
 * macOS keeps Claude Code's login in the keychain, but the usage reader checks ~/.claude/.credentials.json first and stops there.
 * A file whose Claude login is expired (15 Nov) or empty (16 Nov: it held only MCP server logins) hides the valid keychain one, so
 * every live refresh fails and the 5-hour % freezes. Then the reader is pointed past the file. The file is never moved: it can hold
 * other logins (mcpOAuth). Never on Linux/Windows, where that file is the real login.
 */
export function skipCredentialsFile(
  file = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json"),
  platform = process.platform,
  now = Date.now(),
  configDir = process.env.CLAUDE_CONFIG_DIR,
): boolean {
  // with CLAUDE_CONFIG_DIR the file IS that install's login; the default keychain entry may be another account's
  if (platform !== "darwin" || configDir || !existsSync(file)) return false
  try {
    const o = (JSON.parse(readFileSync(file, "utf8")) as { claudeAiOauth?: { accessToken?: string; expiresAt?: number } }).claudeAiOauth
    return !o?.accessToken || (typeof o.expiresAt === "number" && o.expiresAt <= now)
  } catch {
    return true
  } // unreadable: the reader would stop on it too
}

const liveRefresh = (): Refresh => {
  if (!skipCredentialsFile()) return liveRefreshWith({})
  const r = liveRefreshWith({ credentialsFile: join(homedir(), ".dobby-no-credentials-file") }) // a path that never exists: the reader goes on to the keychain
  return r.ok ? r : liveRefreshWith({}) // no keychain login either: the file's own answer ("expired", renew it) tells the owner more than "no login found"
}
const liveRefreshWith = (opts: { credentialsFile?: string }): Refresh => {
  const p = spawnSync(
    "node",
    [
      "-e",
      "require(process.argv[1]).refresh(JSON.parse(process.argv[2])).then((r) => { console.log(JSON.stringify(r.outcome)); process.exit(r.outcome.ok ? 0 : 1) }, (e) => { console.log(JSON.stringify({ ok: false, message: String((e && e.message) || e) })); process.exit(1) })",
      USAGE_LIVE,
      JSON.stringify(opts),
    ],
    { cwd: homedir(), encoding: "utf8", timeout: USAGE_TIMEOUT_MS },
  )
  try {
    const o = JSON.parse((p.stdout ?? "").trim().split("\n").pop() ?? "")
    return { ok: p.status === 0 && o.ok !== false, kind: o.kind, message: o.message }
  } catch {
    return { ok: p.status === 0 }
  }
}

/** The CLI's JSON to Usage. null when unreadable. ageMs = snapshotAgeMs when the CLI says how old its snapshot is. */
export function parseUsage(stdout: string): Usage | null {
  try {
    const j = JSON.parse(stdout)
    const w = j.windows as { key: string; percentUsed: number; msToReset: number }[]
    const five = w.find((x) => x.key === "five_hour"),
      week = w.find((x) => x.key === "seven_day")
    if (week && !five) return { fiveUsed: 0, weekUsed: week.percentUsed, weekMsToReset: week.msToReset, noFive: true, ...(typeof j.snapshotAgeMs === "number" ? { ageMs: j.snapshotAgeMs } : {}) }
    return five && week
      ? {
          fiveUsed: five.percentUsed,
          weekUsed: week.percentUsed,
          weekMsToReset: week.msToReset,
          fiveMsToReset: five.msToReset,
          ...(typeof j.snapshotAgeMs === "number" ? { ageMs: j.snapshotAgeMs } : {}),
        }
      : null
  } catch {
    return null
  }
}

/**
 * Live numbers from the usage-limits plugin. null when unreadable: then nothing runs. With a db, an outage (unreadable, or a snapshot
 * older than 30 minutes) is tracked: after 30 minutes the owner hears about it once (audit #14: builds stopped silently).
 */
/**
 * Usage unreadable (no reader, or it errors): builders do not run unpaced. Starts are counted over a rolling window of
 * pacing.fallbackWindowHours (default 5, the plan's window; a per-calendar-day count let a burst start right after midnight),
 * allowing fallbackBuildsPerDay scaled to that window (at least 1). A failed or BLOCKED build in this mode holds new starts for
 * pacing.fallbackFailCooldownMin (default 30; 0 = off). One plain warning per day. `fallbackStarted` counts a started build.
 */
export const fallbackLimit = () => config().pacing?.fallbackBuildsPerDay ?? 3
const fallbackHours = () => config().pacing?.fallbackWindowHours ?? 5
export const fallbackWindowLimit = () => fallbackLimit() && Math.max(1, Math.ceil((fallbackLimit() * fallbackHours()) / 24))
export function fallbackAllows(db: DB, tell: typeof fixed = fixed, now = Date.now()): { ok: boolean; why: string; cap: number } {
  const day = zonedDay(now),
    n = fallbackWindowLimit(),
    h = fallbackHours(),
    starts = fallbackStarts(db, now)
  if (kv(db, "usage:fallback-told") !== day) {
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:fallback-told', ?)").run(day)
    tell(db, `I cannot read your Claude usage, so I cannot pace builders. Until I can, at most ${n} builds start in any ${h} hours.`, "usage-fallback")
  }
  const cool = fallbackCool(db, now)
  if (cool) return { ok: false, why: cool, cap: 0 }
  if (starts.length < n) return { ok: true, why: `usage unreadable: ${starts.length}/${n} builds in ${h}h`, cap: 100 }
  return { ok: false, why: `usage unreadable: ${n} builds in the last ${h}h already; the next can start in ${Math.ceil((starts[0] + h * 3_600_000 - now) / 60_000)} min`, cap: 0 }
}
const fallbackStarts = (db: DB, now: number) =>
  (kv(db, "usage:fallback-starts") ?? "")
    .split(",")
    .map(Number)
    .filter((t) => t > now - fallbackHours() * 3_600_000)
    .sort((a, b) => a - b)
export const fallbackStarted = (db: DB, now = Date.now()) => void db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:fallback-starts', ?)").run([...fallbackStarts(db, now), now].join(","))
/** The failure cooldown of a blind build, in words, or null. */
export const fallbackCool = (db: DB, now = Date.now()) => {
  const c = Number(kv(db, "usage:fallback-cool") ?? 0)
  return c > now ? `no live usage reading and the last build failed: no new build for ${Math.ceil((c - now) / 60_000)} min (pacing.fallbackFailCooldownMin)` : null
}
/** A build started blind ended failed or BLOCKED: hold new blind starts for pacing.fallbackFailCooldownMin. */
export const fallbackFailed = (db: DB, now = Date.now()) => {
  const m = config().pacing?.fallbackFailCooldownMin ?? 30
  if (m > 0) db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:fallback-cool', ?)").run(String(now + m * 60_000))
}
/** Blind (no live reading: unreadable or estimated) on a plan, not an API key: worker width drops to pacing.fallbackWorkers (default 1). */
export const blind = (u: Usage | null, key = apiKeyMode()) => (!u || !!u.estimatedFrom) && !key
/** The owner's words for blind mode: how far builders slowed, since when, the fix, and the blind limits in force (`estimated`: pacing runs on an estimate, so no per-window build cap applies). */
export function blindNotice(since: number, estimated = false): string {
  const p = config().pacing ?? {},
    w = p.fallbackWorkers ?? 1,
    h = p.fallbackWindowHours ?? 5,
    c = p.fallbackFailCooldownMin ?? 30
  return `Builders slowed to ${w} at a time because usage is unreadable since ${zoned(since).toISOString().slice(11, 16)} ${config().timezoneLabel}; run /usage in Claude to fix. Blind limits: ${w} worker${w === 1 ? "" : "s"}, ${estimated ? "paced on the last reading plus spend since" : `${fallbackWindowLimit()} builds per ${h} hours`}, ${c > 0 ? `${c} min pause after a failed build` : "no pause after a failed build"}.`
}
export const blindWorkers = (u: Usage | null, workers: number, key = apiKeyMode()) => (blind(u, key) ? Math.min(workers, config().pacing?.fallbackWorkers ?? 1) : workers)

/** No usage reader installed (#194): builders run with no pacing instead of never starting. A reader that is there but fails still stops them. */
export const noUsageReader = (path = USAGE_CLI) => !path || !existsSync(path)

/** The live refresh's answer: ok, or why not (kind "expired" = the plugin's login expired; Claude Code renews it on its next call). */
export type Refresh = { ok: boolean; kind?: string; message?: string }
/** The owner's words for why the live reading failed. */
export const refreshCause = (r: Refresh | null) =>
  r?.kind === "expired" ? "the usage login expired; open Claude Code once to renew it" : r?.message ? `the usage reader says: ${clip(r.message, 120)}` : "the usage tool gave no fresh reading"

/** Median measured API-$ per 1% of a window (usage_steps, this install's own readings), else the plan's (pacing.plan; a 5-hour % is a tenth of a weekly %). */
function usdPerPct(db: DB, win: "five" | "week") {
  try {
    const xs = (db.prepare("SELECT usd_per_pct u FROM usage_steps WHERE win=? AND usd_per_pct > 0 AND at >= ? ORDER BY at DESC LIMIT 50").all(win, planSinceMs()) as { u: number }[])
      .map((x) => x.u)
      .sort((a, b) => a - b)
    if (xs.length >= 5) return xs[Math.floor(xs.length / 2)]
  } catch {} // no usage tables yet
  return win === "five" ? planUsdPerWeekPct() / 10 : planUsdPerWeekPct()
}

/**
 * The last real reading says a window is at 100% and it has not reset since: the reason a run must not start (worded so outOfUsage()
 * reads it and callers stop and put the work back), else null. Catches the step between two budget checks: a ticket's next run, a review.
 */
export function atHardStop(db: DB, now = Date.now()): string | null {
  const g = JSON.parse(kv(db, "usage:good") ?? "null") as (Usage & { at: number }) | null
  if (!g) return null
  const full = (used: number, ms: number | undefined) => used >= HARD_STOP && ms !== undefined && g.at + ms > now
  const which = full(g.weekUsed, g.weekMsToReset)
    ? { name: "weekly", until: g.at + g.weekMsToReset }
    : !g.noFive && full(g.fiveUsed, g.fiveMsToReset)
      ? { name: "5-hour", until: g.at + g.fiveMsToReset! }
      : null
  return which ? `Dobby holds at 100%: your ${which.name} usage limit reached, and extra usage is never spent|${Math.ceil(which.until / 1000)}` : null
}
/** API-$ spent since `from`: the larger of every Claude Code call on this machine (usage_calls, when ingested) and Dobby's own runs. */
function spentSince(db: DB, from: number) {
  const runs = (db.prepare("SELECT COALESCE(SUM(cost_usd), 0) s FROM runs WHERE at >= ? AND credit IS NULL").get(new Date(from).toISOString()) as { s: number }).s
  let calls = 0
  try {
    calls = (db.prepare("SELECT COALESCE(SUM(usd), 0) s FROM usage_calls WHERE at >= ?").get(from) as { s: number }).s
  } catch {}
  return Math.max(runs, calls)
}
/**
 * The reading is stale (11 Nov: the plugin's login expired and every build stopped at a daily cap while the real limit was hit twice):
 * the last good reading plus the measured spend since it, converted at the measured $ per 1% and raised by pacing.staleMarginPct
 * (default 25: spend Dobby cannot see, like the owner's sessions on another machine). A window that reset since starts from 0 plus the
 * spend after its reset. estimatedFrom = how old the real reading is. null when there was no good reading within pacing.staleMaxHours
 * (default 168), or pacing.stale is "cap" (the old daily cap).
 */
export function estimateUsage(db: DB, now = Date.now()): Usage | null {
  const p = config().pacing ?? {}
  if (p.stale === "cap") return null
  const g = JSON.parse(kv(db, "usage:good") ?? "null") as (Usage & { at: number }) | null
  if (!g || now - g.at > (p.staleMaxHours ?? 168) * 3600_000) return null
  const margin = 1 + (p.staleMarginPct ?? 25) / 100
  const roll = (used: number, msToReset: number, len: number, per: number) => {
    const resetAt = g.at + msToReset
    if (now < resetAt) return { used: Math.min(100, Math.ceil(used + (spentSince(db, g.at) * margin) / per)), ms: resetAt - now }
    const start = resetAt + Math.floor((now - resetAt) / len) * len
    return { used: Math.min(100, Math.ceil((spentSince(db, start) * margin) / per)), ms: start + len - now }
  }
  const w = roll(g.weekUsed, g.weekMsToReset, WEEK_MS, usdPerPct(db, "week"))
  if (g.noFive) return { fiveUsed: 0, weekUsed: w.used, weekMsToReset: w.ms, noFive: true, estimatedFrom: now - g.at }
  const f = roll(g.fiveUsed, g.fiveMsToReset ?? FIVE_H, FIVE_H, usdPerPct(db, "five"))
  return { fiveUsed: f.used, fiveMsToReset: f.ms, weekUsed: w.used, weekMsToReset: w.ms, estimatedFrom: now - g.at }
}

export function readUsage(
  db?: DB,
  read: () => string = usageCli,
  now = Date.now(),
  tell: typeof fixed = fixed,
  refresh: () => boolean | Refresh = liveRefresh,
  missing = () => read === usageCli && noUsageReader(),
): Usage | null {
  if (missing()) {
    if (db && !db.prepare("SELECT 1 FROM kv WHERE k='usage:missing-told'").get()) {
      db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:missing-told', '1')").run()
      tell(
        db,
        `No usage reader (${USAGE_CLI || "claude-usage-limits is not installed"}), so I cannot pace builders against your Claude limits. Until it works at most ${fallbackWindowLimit()} start in any ${config().pacing?.fallbackWindowHours ?? 5} hours, one at a time. Reinstall Dobby's dependencies, or set paths.usageCli in the config.`,
        "usage-missing",
      )
    }
    return null
  }
  db?.prepare("DELETE FROM kv WHERE k='usage:missing-told'").run()
  let u = parseUsage(read())
  if (db) {
    const kv = (k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
    const set = (k: string, v: string) => db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(k, v)
    // stale or unreadable: ask for a live reading (at most every 10 minutes) and read again before counting an outage
    if ((!u || (u.ageMs ?? 0) > usageStaleMs()) && now - Number(kv("usage:refresh-at") ?? 0) >= USAGE_REFRESH_EVERY_MS) {
      set("usage:refresh-at", String(now))
      const r0 = refresh(),
        r = typeof r0 === "boolean" ? { ok: r0 } : r0
      set("usage:refresh-why", JSON.stringify(r))
      if (r.ok) u = parseUsage(read())
    }
    // the newest real reading, fresh or not, is what an estimate starts from
    const at = u ? now - (u.ageMs ?? 0) : 0
    if (u && at > (JSON.parse(kv("usage:good") ?? "null")?.at ?? 0)) set("usage:good", JSON.stringify({ ...u, ageMs: undefined, at }))
    const bad = !u || (u.ageMs ?? 0) > usageStaleMs()
    if (!bad) db.prepare("DELETE FROM kv WHERE k IN ('usage:bad-since','usage:bad-told')").run()
    else {
      const est = estimateUsage(db, now)
      const since = Number(kv("usage:bad-since") ?? (u?.ageMs ? now - u.ageMs : now)) // a stale snapshot has been bad for as long as it is old
      if (kv("usage:bad-since") === undefined) set("usage:bad-since", String(since))
      if (now - since > usageStaleMs() && kv("usage:bad-told") === undefined) {
        set("usage:bad-told", "1")
        const cause = refreshCause(JSON.parse(kv("usage:refresh-why") ?? "null"))
        tell(db, `${blindNotice(since, est != null)} Cause: ${cause}.`, "usage-unreadable")
      }
      return est // null with no good reading recently: pacing falls back to the daily cap
    }
  }
  return u
}

// ---- goals ---------------------------------------------------------------------
// The owner sets them as GitHub milestones in the app's repo (owner, 24 Oct: a stable id, a due date and a progress bar),
// or, with no milestones there, in projects/<app>.md under "## Goals", most important first. The table mirrors either.
export type Goal = { id: number; project: string; title: string; rank: number; status: string; milestone: number | null }
export type Milestone = { number: number; title: string; description?: string | null; due_on?: string | null }
/** The repo's open milestones as the board sync last saw them (kv gh:ms:<app>, every 10 min), soonest due first, undated last. */
export function milestonesOf(db: DB, project: string): Milestone[] {
  const v = (db.prepare("SELECT v FROM kv WHERE k=?").get(`gh:ms:${project}`) as { v: string } | undefined)?.v
  const ms = (v ? JSON.parse(v) : []) as Milestone[]
  return ms.sort((a, b) => (a.due_on ?? "9999").localeCompare(b.due_on ?? "9999") || a.number - b.number)
}
/** The "- " or "1. " lines under a "## Goals" heading, in order, up to the next "## " heading. */
export function parseGoals(rules: string): string[] {
  const lines = rules.split("\n")
  const at = lines.findIndex((l) => /^##\s+Goals\b/i.test(l))
  if (at < 0) return []
  const out: string[] = []
  for (const l of lines.slice(at + 1)) {
    if (/^##\s/.test(l)) break
    const g = l.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)/)?.[1]?.trim()
    if (g) out.push(g)
  }
  return out
}
/**
 * Mirror the file into the table: same title = same goal (keeps its id and tickets), gone from the file = dropped.
 * Tickets and ideas with no goal join the top goal, so every ticket links to one. Returns the active goals, rank order.
 * In the file, a goal reworded on its own line keeps its id; reworded and moved, it becomes a new one (milestones avoid that).
 */
const same = (a: string, b: string) => titleKey(a.replace(/^draft:\s*/i, "")) === titleKey(b.replace(/^draft:\s*/i, "")) // "DRAFT: x" -> "x" is the same goal
export function syncGoals(db: DB, project: string, rules: string): Goal[] {
  const ms = milestonesOf(db, project)
  const titles = ms.length ? ms.map((m) => m.description?.trim() || m.title) : parseGoals(rules)
  const have = db.prepare("SELECT * FROM goals WHERE project=?").all(project) as Goal[]
  db.transaction(() => {
    const keep = new Set<number>()
    if (ms.length)
      ms.forEach((m, i) => {
        // milestones: matched by number, so any rewording keeps the goal
        const g = have.find((h) => h.milestone === m.number)
        if (g) (db.prepare("UPDATE goals SET title=?, rank=?, status='active', updated_at=? WHERE id=?").run(titles[i], i + 1, now(), g.id), keep.add(g.id))
        else db.prepare("INSERT INTO goals (project,title,rank,milestone,updated_at) VALUES (?,?,?,?,?)").run(project, titles[i], i + 1, m.number, now())
      })
    else
      titles.forEach((title, i) => {
        // reworded in place (same line, new words): the same goal, so its tickets and ideas stay linked
        const g = have.find((h) => same(h.title, title)) ?? have.find((h) => h.status === "active" && h.rank === i + 1 && !keep.has(h.id) && !titles.some((t) => same(h.title, t)))
        if (g) (db.prepare("UPDATE goals SET title=?, rank=?, status='active', updated_at=? WHERE id=?").run(title, i + 1, now(), g.id), keep.add(g.id))
        else db.prepare("INSERT INTO goals (project,title,rank,updated_at) VALUES (?,?,?,?)").run(project, title, i + 1, now())
      })
    for (const g of have) if (!keep.has(g.id) && g.status !== "dropped") db.prepare("UPDATE goals SET status='dropped', updated_at=? WHERE id=?").run(now(), g.id)
    const top = defaultGoal(db, project)
    if (top) for (const t of ["tickets", "ideas"]) db.prepare(`UPDATE ${t} SET goal=? WHERE project=? AND goal IS NULL`).run(top, project)
  })()
  return goals(db, project)
}
export const goals = (db: DB, project: string) => db.prepare("SELECT * FROM goals WHERE project=? AND status='active' ORDER BY rank").all(project) as Goal[]
export const topGoal = (db: DB, project: string) => goals(db, project)[0]?.id ?? null
/** The goal a ticket gets when nothing says which: the top goal when config goals.assign is "top", else none (No goal; src/goalmatch.ts picks one from the ticket's words). */
export const defaultGoal = (db: DB, project: string) => (config().goals?.assign === "top" ? topGoal(db, project) : null)
/** A goal id the planner gave, if it is one of this project's active goals; else defaultGoal. */
export const goalFor = (db: DB, project: string, id: unknown) => goals(db, project).find((g) => g.id === Number(id))?.id ?? defaultGoal(db, project)
/** The goal of the ticket whose PR branch `onto` names (a review-fix or conflict follow-up), or null. Same lookup as parentTicket in chat/messages.ts. */
export function parentGoal(db: DB, onto: string): number | null {
  const own = db.prepare("SELECT goal FROM tickets WHERE branch=? AND onto IS NULL ORDER BY id DESC LIMIT 1").get(onto) as { goal: number | null } | undefined
  const id = Number(onto.match(/^(?:dobby|foreman)\/(\d+)$/)?.[1])
  return own?.goal ?? (id ? ((db.prepare("SELECT goal FROM tickets WHERE id=?").get(id) as { goal: number | null } | undefined)?.goal ?? null) : null)
}
/** "G1 Launch on Play" lines for a prompt; the id is what tickets link to. */
export const goalsText = (gs: Goal[]) => gs.map((g) => `G${g.id} (rank ${g.rank}): ${g.title}`).join("\n") || "(no goals set yet: rank by the project rules)"

// ---- tickets -----------------------------------------------------------------
// engineer: mobile | web | backend (the EM assigns it; null = plain Engineer). prd: the PM's PRD (large-tier sizes). design: the Designer's UI spec (UI work above the small tier).
export type Ticket = {
  id: number
  project: string
  title: string
  done_when: string
  size: string
  risk: string
  priority: number
  status: string
  branch: string | null
  note: string | null
  onto: string | null
  goal: number | null
  engineer: string | null
  prd: string | null
  design: string | null
  depends_on: number | null
  dup_of?: string | null
}
const now = () => new Date().toISOString()
/** onto = an open PR's head branch: the ticket builds on it and pushes back to it (no new PR, no merge); it takes its parent ticket's goal. goal: else defaultGoal (none unless goals.assign is "top"). depends_on = a parent ticket id: this one is not built until the parent is shipped. */
export function addTicket(
  db: DB,
  t: {
    project: string
    title: string
    done_when?: string
    size?: string
    sizeBy?: string
    risk?: string
    priority?: number
    onto?: string
    goal?: number | null
    depends_on?: number | number[] | null
    status?: string
    split?: boolean
  },
): { id: number; parts: number[] } {
  const insert = (title: string, done_when: string, size: string | undefined, depends_on: number | number[] | null | undefined) => {
    const id = (
      db
        .prepare("INSERT INTO tickets (project,title,done_when,size,size_by,risk,priority,onto,goal,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id")
        .get(
          t.project,
          title,
          done_when,
          size ?? smallest(),
          t.sizeBy ?? null,
          t.risk ?? "high",
          t.priority ?? 50,
          t.onto ?? null,
          t.goal ?? (t.onto ? parentGoal(db, t.onto) : null) ?? defaultGoal(db, t.project),
          t.status ?? "ready",
          now(),
          now(),
        ) as { id: number }
    ).id
    setDeps(db, id, depends_on == null ? [] : [depends_on].flat())
    return id
  }
  // `split` (set by intake: the owner's add and the Engineering Manager's new tickets): too many numbered parts for one build (split.maxParts, default 3; dobby.md split_max_parts) become chained medium tickets, each waits for the one before. A ticket that builds on a PR (onto) is never split. `parts` = the ids after the first.
  const chunks = t.onto || !t.split ? null : splitChunks(t.done_when ?? "", splitLimit(t.project))
  if (!chunks) return { id: insert(t.title, t.done_when ?? "", t.size, t.depends_on), parts: [] }
  const med = defaultSize(),
    size = actionOf(med, t.project) === "build" ? med : t.size
  const ids: number[] = []
  chunks.forEach((c, i) => ids.push(insert(`${t.title} (part ${i + 1}/${chunks.length})`, c, size, i ? ids[i - 1] : t.depends_on)))
  return { id: ids[0], parts: ids.slice(1) }
}
/** The numbered parts of a done-when, "(1) ... (2) ..." or lines starting "1." / "1)", counted in order from 1 (a stray "2026." or "(4)" is no part); `pre` is the text before part 1. Under 2 parts: null. */
export function numberedParts(text: string): { pre: string; parts: string[] } | null {
  const marks: { at: number; end: number }[] = []
  for (const m of text.matchAll(/(?:^|\s)\((\d+)\)\s|(?:^|\n)[ \t]*(\d+)[.)]\s/g)) if (Number(m[1] ?? m[2]) === marks.length + 1) marks.push({ at: m.index, end: m.index + m[0].length })
  return marks.length < 2 ? null : { pre: text.slice(0, marks[0].at).trim(), parts: marks.map((m, i) => text.slice(m.end, marks[i + 1]?.at ?? text.length).trim()) }
}
/** A done-when with more than `max` numbered parts as one text per chunk of up to `max` parts (the shared lead-in on each, parts keep their numbers); null when it needs no split or max is 0. */
export function splitChunks(done_when: string, max: number): string[] | null {
  const n = max >= 1 ? numberedParts(done_when) : null
  if (!n || n.parts.length <= max) return null
  return Array.from({ length: Math.ceil(n.parts.length / max) }, (_, c) => [n.pre, ...n.parts.slice(c * max, (c + 1) * max).map((p, i) => `(${c * max + i + 1}) ${p}`)].filter(Boolean).join("\n"))
}
/** split.maxParts for a project: its dobby.md split_max_parts, else the config, else 3. 0 = never split. */
export function splitLimit(project: string): number {
  try {
    return loadProjects()[project]?.splitMaxParts ?? config().split?.maxParts ?? 3
  } catch {
    return 3
  }
}
/** Every ticket id this one waits on, shipped or not (the old depends_on value and the ticket_deps rows), lowest first. */
export const depsOf = (db: DB, id: number) => (db.prepare("SELECT parent FROM ticket_edges WHERE ticket=? ORDER BY parent").all(id) as { parent: number }[]).map((r) => r.parent)
/** The ids a ticket waits on that are not shipped yet (declined, failed and split ones still hold it). A parent row that no longer exists is no dependency. */
export const openDeps = (db: DB, id: number) =>
  (db.prepare("SELECT d.id FROM ticket_edges e JOIN tickets d ON d.id=e.parent WHERE e.ticket=? AND d.status!='shipped' ORDER BY d.id").all(id) as { id: number }[]).map((r) => r.id)
/** Replace what a ticket waits on. tickets.depends_on keeps the first id, so the single-parent readers and older code still see it. */
export function setDeps(db: DB, id: number, parents: number[]) {
  const ids = [...new Set(parents)].sort((a, b) => a - b)
  db.prepare("DELETE FROM ticket_deps WHERE ticket=?").run(id)
  for (const p of ids) db.prepare("INSERT INTO ticket_deps (ticket, parent) VALUES (?, ?)").run(id, p)
  db.prepare("UPDATE tickets SET depends_on=? WHERE id=?").run(ids[0] ?? null, id)
}
/** "waits on <title>, which failed" (a failed or needs-you dependency never ships by itself); `more` = other open dependencies, "(+2 more)". One wording for every view. */
export const waitsFailed = (title: string, more = 0) => `waits on ${short(title)}, which failed${more ? ` (+${more} more)` : ""}`
/** "waits on 3 of 20" for a ticket with open dependencies, else "". The first number is what is still open, the second all it lists. A failed or needs-you dependency is named instead: "waits on <title>, which failed". */
export function waitsCount(db: DB, id: number): string {
  const open = openDeps(db, id)
  const bad = open.map((i) => getTicket(db, i)!).find((p) => p.status === "failed")
  if (bad) return waitsFailed(bad.title, open.length - 1)
  return open.length ? `waits on ${open.length} of ${depsOf(db, id).length}` : ""
}
/** SQL: the ticket (table or alias a) is not waiting on an unshipped ticket. A parent row that no longer exists is no dependency. */
export const unblocked = (a = "tickets") => `NOT EXISTS (SELECT 1 FROM ticket_edges e JOIN tickets d ON d.id=e.parent WHERE e.ticket=${a}.id AND d.status!='shipped')`
/** A parent id the planner named, if it is a live ticket of this project (not split, declined or failed); else null (a made-up id must not strand the child). */
export const parentFor = (db: DB, project: string, id: unknown) =>
  (db.prepare("SELECT id FROM tickets WHERE id=? AND project=? AND status NOT IN ('split','declined','failed')").get(Number(id), project) as { id: number } | undefined)?.id ?? null
/** parentFor for a planner's list (or a single id): the live ones only. */
export const parentsFor = (db: DB, project: string, ids: unknown) =>
  [ids]
    .flat()
    .map((i) => parentFor(db, project, i))
    .filter((x): x is number => x != null)
/** Children still waiting on a parent that failed, was declined or was split, grouped by parent; each parent state is returned once (kv dep-ping:<parent>:<updated_at>, so a re-queued parent that fails again pings again). */
export function orphanedParents(db: DB) {
  const rows = db
    .prepare(`SELECT p.id pid, p.project, p.title ptitle, p.status pstatus, p.id || ':' || p.updated_at pkey, c.id cid, c.title ctitle FROM tickets c JOIN ticket_edges e ON e.ticket=c.id JOIN tickets p ON p.id=e.parent
    WHERE c.status IN ('backlog','ready') AND p.status IN ('failed','declined','split') AND NOT EXISTS (SELECT 1 FROM kv WHERE k='dep-ping:' || p.id || ':' || p.updated_at) ORDER BY c.id`)
    .all() as { pid: number; project: string; ptitle: string; pstatus: string; pkey: string; cid: number; ctitle: string }[]
  const out = new Map<number, { id: number; key: string; project: string; title: string; status: string; children: { id: number; title: string }[] }>()
  for (const r of rows)
    (out.get(r.pid) ?? out.set(r.pid, { id: r.pid, key: r.pkey, project: r.project, title: r.ptitle, status: r.pstatus, children: [] }).get(r.pid)!).children.push({ id: r.cid, title: r.ctitle })
  return [...out.values()]
}
/** The owner notices for failed, declined or split parents that strand tickets: one text per parent state naming the blocked tickets. Each is marked sent only when the caller takes it (lazy), so a send that throws leaves the rest for the next cycle, and the next call returns none of the taken ones. */
export function* depNotices(db: DB): Generator<{ project: string; text: string }> {
  for (const o of orphanedParents(db)) {
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`dep-ping:${o.key}`, String(Date.now()))
    yield {
      project: o.project,
      text: `${ticketRef(o.title, o.project, o.id)} ${o.status}, so ${o.children.length} ticket(s) that build on it are stuck waiting\nWaiting: ${o.children.map((c) => ticketRef(c.title, o.project, c.id)).join("; ")}\n👉 To unstick them, queue it again (dobby queue ${o.id}), or remove the dependency.`,
    }
  }
}
export function setTicket(db: DB, id: number, patch: Partial<Pick<Ticket, "status" | "branch" | "note" | "priority" | "goal" | "engineer" | "prd" | "design">>) {
  // cancelled by the owner while a build still runs: that build winding down must not revive it (later revivals are untouched)
  // (its note goes too: the killed claude reads as "spawn claude ENOENT", which would replace "cancelled by the owner")
  if (
    patch.status !== "declined" &&
    (patch.status || patch.note !== undefined) &&
    db.prepare("SELECT 1 FROM kv WHERE k=?").get(`cancel:${id}`) &&
    db.prepare("SELECT 1 FROM kv WHERE k=?").get(`build:${id}`)
  )
    ((patch = { ...patch }), delete patch.status, delete patch.note)
  if (patch.status === "failed" && patch.note && trySetup(db, id, patch.note)) return // a setup failure (setupFailures): the ticket waits, it did not fail
  const keys = Object.keys(patch) as (keyof typeof patch)[]
  db.prepare(`UPDATE tickets SET ${[...keys.map((k) => `${k}=?`), "updated_at=?"].join(",")} WHERE id=?`).run(...keys.map((k) => patch[k] ?? null), now(), id)
  if (patch.status === "shipped" || patch.status === "declined") closeWaits(db, id)
  // a stage still open (the deploy, a check that sends the ticket to the owner) is exported by the graph's traced wrapper once it closes it
  if ((patch.status === "shipped" || patch.status === "declined" || patch.status === "failed") && !openStage(db, id)) exportFinished(db, id)
}
/** trace.export: a finished ticket's trace goes to the OTLP endpoint (unset = nothing is sent). The trace is built when this runs, so call it after the last stage closed. */
export function exportFinished(db: DB, id: number) {
  if (!["shipped", "declined", "failed"].includes(getTicket(db, id)?.status ?? "")) return
  const tc = (() => {
    try {
      return config().trace
    } catch {
      return undefined
    }
  })()
  if (tc?.export) void exportTrace(db, id, { endpoint: tc.export, content: tc.content === true, auth: readSecrets().DOBBY_TRACE_AUTH })
}
export const getTicket = (db: DB, id: number) => db.prepare("SELECT * FROM tickets WHERE id=?").get(id) as Ticket | undefined
/** Atomic claim across processes: the ticket becomes running only if no other process (tick worker, `dobby run`) took it first. */
export function claimTicket(db: DB, id: number) {
  if (db.prepare("UPDATE tickets SET status='running', updated_at=? WHERE id=? AND status!='running'").run(now(), id).changes !== 1) return false
  db.prepare("DELETE FROM kv WHERE k=?").run(`hand-requeued:${id}`) // the hand requeue is used up: a later automatic requeue is skipped again
  return true
}

// ---- pickable vs owner-only backlog (audit #2, 20 Oct) ---------------------------------------------------------------
// The Lead kept choosing owner-flagged tickets (the word list flags them, Jev falls back to "owner" when unsure), promoted nothing and
// slept 6 h. So the backlog is split BEFORE it is shown: pickable = no rule flags it, or Jev already freed it (cached per ticket in
// kv owner-verdict:<id> as {k: the text it judged, owner}); everything else is owner-only. Used by the Lead and the dashboard.
/** Tickets an agent filed (`dobby add` with DOBBY_ROLE set; the front desk reads mail): only the owner's queue starts them (audit 24 Oct H2). */
export const agentFiledKey = (id: number) => `agent-filed:${id}`
export const agentFiled = (db: DB, id: number) => !!db.prepare("SELECT 1 FROM kv WHERE k=?").get(agentFiledKey(id))
export const ticketText = (t: { title: string; done_when: string }) => `${t.title} ${t.done_when}`.trim()
export const verdictKey = (id: number) => `owner-verdict:${id}`
/** Jev's cached verdict for this ticket (true = owner-only), undefined when none or the ticket was edited since. */
export function cachedOwnerVerdict(db: DB, t: Pick<Ticket, "id" | "title" | "done_when">): boolean | undefined {
  try {
    const j = JSON.parse((db.prepare("SELECT v FROM kv WHERE k=?").get(verdictKey(t.id)) as { v: string } | undefined)?.v ?? "null") as { k: string; owner: boolean } | null
    return j && j.k === ticketText(t) ? j.owner : undefined
  } catch {
    return undefined
  }
}
/** The project's open backlog (S/M and L), highest goal rank then priority first, split into what the Lead may pick and what only the owner may start. unjudged = flagged by a soft word, no Jev verdict yet. */
export function splitBacklog(db: DB, project: string, rank: (goal: number | null) => number | undefined = () => undefined) {
  const all = db.prepare("SELECT * FROM tickets WHERE project=? AND dup_of IS NULL AND status='backlog' ORDER BY priority DESC, id").all(project) as Ticket[]
  all.sort((a, b) => (rank(a.goal) ?? 999) - (rank(b.goal) ?? 999)) // stable: priority, then id, inside a rank
  const pickable: Ticket[] = [],
    owner: Ticket[] = [],
    unjudged: Ticket[] = []
  const base = policyCtx(project)
  for (const t of all) {
    const g = ticketGate(ticketText(t), { ...base, title: t.title })
    const v = cachedOwnerVerdict(db, t)
    if (agentFiled(db, t.id)) owner.push(t)
    else if (g === "free" || (g === "ask" && (v === false || (v === undefined && !unsureOwner())))) pickable.push(t)
    else {
      owner.push(t)
      if (g === "ask" && v === undefined) unjudged.push(t)
    }
  }
  return { pickable, owner, unjudged }
}

// Card text names things in words (owner, 20 Oct): "Shop · Sign-in full state", never #309, a commit code or a model name.
/** A title for a phone: the whole title cut at a word near 80 characters, no paths. */
export const short = (title: string) => shortTitle(title)
/** "<app> · <title>"; a title with no words reads "a <app> ticket", never a number. */
export const labelOf = (app: string, title: string) => `${app} · ${/[A-Za-z]{2}/.test(short(title)) ? short(title) : `a ${app} ticket`}`
/** "<App> · <short title>" for a ticket; "a ticket" if it is gone. */
export function label(db: DB, id: number) {
  const t = getTicket(db, id)
  return t ? labelOf(t.project, t.title) : "a ticket"
}
export const ideaTitle = (db: DB, id: number) => (db.prepare("SELECT title FROM ideas WHERE id=?").get(id) as { title: string } | undefined)?.title
// ---- the path a ticket takes (owner, 17 Oct: process scales with risk) --------------------
// S: Engineer, QA, Code Reviewer. M: + Designer when it touches screens. L: + PRD, split into a program, Program Manager launch check.
// Sensitive (auth, payments, personal data, security, schema): Opus review (the Engineer stays Sonnet unless the ticket is L).
// ponytail: word lists, not judgment; the EM can put "sensitive" or "UI" in a title when they miss.
const SENSITIVE =
  /\b(sensitive|auth\w*|log ?in|sign[- ]?(in|up)|sessions?|passwords?|encrypt\w*|permissions?|payments?|billing|subscriptions?|migrations?|schema|privacy|personal data|pii|security)\b/i
export const UI = /\b(screens?|pages?|ui|ux|buttons?|layout|modal|dialog|forms?|tabs?|styles?|css|theme|dark mode|onboarding|empty state|charts?|cards?|icons?|navigation)\b/i
export const ENGINEERS = ["mobile", "web", "backend"]
export function riskPath(t: Pick<Ticket, "title" | "done_when" | "size">) {
  const text = `${t.title} ${t.done_when}`
  const sensitive = SENSITIVE.test(text)
  // strong = the Opus Builder. Only large-tier sizes (audit #8: sensitive words put $153 in 5 days on Opus builders); sensitive still means a strict Opus REVIEW and a big merge.
  const large = isLarge(t.size)
  return { sensitive, design: !isSmall(t.size) && UI.test(text), prd: large, launch: large, strong: large }
}

/**
 * Apps run in parallel (owner, 17 Oct: no app always first): a free worker takes the app with the fewest running tickets,
 * then the highest priority ready ticket there, oldest first. L tickets wait for the Engineering Manager to split them.
 */
/** A title that says the work waits on something ("BLOCKED until ...", "Blocked: ..."): the fallback when nobody set depends_on. */
export const BLOCKED_TITLE = /\bblocked\s*(until|by|on|:)/i
/**
 * Why a ticket may not start on its own yet, or "": its project is not confirmed yet (`confirmed: false`, dobby confirm <project>); an unshipped depends_on parent always; else, with config blockedTitles on (default),
 * a title that says it is blocked, unless the owner queued it by hand (kv owner-queued:<id>, set by queueTicket).
 */
export function waitsOn(db: DB, t: Pick<Ticket, "id" | "title" | "project">): string {
  if (loadProjects()[t.project]?.confirmed === false) return unconfirmedWhy(t.project)
  const open = openDeps(db, t.id)
  if (open.some((i) => getTicket(db, i)?.status === "failed")) return waitsCount(db, t.id)
  if (open.length === 1) return `waits for #${open[0]} (${short((getTicket(db, open[0]) as Ticket).title)}) to ship`
  if (open.length) return `${waitsCount(db, t.id)} tickets to ship (${open.map((i) => `#${i}`).join(", ")})`
  if (config().blockedTitles !== false && BLOCKED_TITLE.test(t.title) && !db.prepare("SELECT 1 FROM kv WHERE k=?").get(`owner-queued:${t.id}`))
    return "its title says it is blocked; queue it yourself when it is not"
  return ""
}

const FILE_EXT = /\.(?:tsx?|jsx?|[mc]js|json|md|s?css|html|ya?ml|toml|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|sh|sql|lock|vue|svelte)$/i
/** Words that mark the paths after them as reading material ("from docs/x.md", "per the spec FLOW.md", "using only a.md and b.md"), until a comma, semicolon, line or sentence ends. */
const READ_CUE =
  /\b(?:read(?:ing)?|from|per|see|using(?:\s+only)?|according\s+to|(?<!\bthe\s)follow(?:ing|s)?|based\s+on|refer(?:ring)?\s+to|references?|described\s+in|defined\s+in|documented\s+in|specs?|design\s+docs?)\b/gi
/** A verb that starts new work: a path after it is written again even when a read cue came earlier in the same clause ("read a.md and edit src/b.ts"). */
const WRITE_VERB = /\b(?:edit|change|update|write|create|add|modify|fix|touch|implement|rewrite|delete|remove|rename|build|extend|patch|replace|move)\b/i
/** A verb that takes things out of the "from" path ("move a.ts from b.ts", "extract x from src/b.ts"): that path is changed too, so "from" after it is no read cue. "the following" starts a list ("add the following: src/a.ts"), also no cue. */
const SOURCE_VERB = /\b(?:move|moves|extract|split|migrate|relocate|carve|pull|remove|delete|drop|strip|cut|take|rip|inline)\b/i
/** Cues that are also ordinary words ("from", "spec", "references"): they mark reading only when a doc path (.md or docs/...) comes right after them. */
const SOFT_CUE = /^(?:from|specs?|references?|design\s+docs?)$/i
const DOC_AFTER = /^[\s:(]*(?:(?:the|in|of)\s+)?(\S+)/
const isDoc = (p: string) => /\.mdx?\b|^\.?\/?docs?\//i.test(p)
/** True when the path is a doc and the text before it (back to the start of its clause) has a read cue and no write verb after the last cue. Source files are never read-only: "Crash when reading x in src/a.ts" still changes src/a.ts. */
function readsOnly(before: string, path: string): boolean {
  if (!isDoc(path)) return false
  const clause = before.split(/[,;\n]|\.\s/).pop()!
  let cueEnd = -1
  for (const m of clause.matchAll(READ_CUE)) {
    const end = m.index! + m[0].length
    if (SOFT_CUE.test(m[0]) && !isDoc(DOC_AFTER.exec(`${clause.slice(end)} ${path}`)?.[1] ?? "")) continue
    if (/^from$/i.test(m[0]) && SOURCE_VERB.test(clause.slice(0, m.index))) continue
    cueEnd = end
  }
  return cueEnd >= 0 && !WRITE_VERB.test(clause.slice(cueEnd))
}
/**
 * Cheap guess of the files a ticket will write: paths with a known extension (src/lib.ts, lib.ts) and directories written with a trailing slash and two parts (src/graphs/), found in its title, done-when and design.
 * URLs are skipped, and so are paths named as reading material (design docs, specs: "from docs/x.md", "per FLOW.md", "using only ..."), which a ticket only reads.
 */
export function guessPaths(t: Pick<Ticket, "title" | "done_when" | "design">): string[] {
  const text = `${t.title}\n${t.done_when}\n${t.design ?? ""}`.replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, " ")
  const out = new Set<string>()
  for (const m of text.matchAll(/[\w.@-]+(?:\/[\w.@-]+)*\/?/g)) {
    const p = m[0].replace(/^\.\//, "").replace(/\.+$/, "")
    if ((FILE_EXT.test(p) || (p.endsWith("/") && p.split("/").filter(Boolean).length >= 2)) && !readsOnly(text.slice(0, m.index), p)) out.add(p.replace(/\/$/, ""))
  }
  return [...out]
}
/** Two path guesses overlap when they are the same, one is a folder of the other, or a bare file name is the other's last part. */
const pathsMeet = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || (!a.includes("/") && b.endsWith(`/${a}`)) || (!b.includes("/") && a.endsWith(`/${b}`))
/**
 * Why a ticket must not start yet because a ticket of the same project is running on the same files, or "" (builders.waitOnOverlap, default true;
 * dobby.md `overlap_wait: off` for one project). Paths come from guessPaths, so a ticket that names none never waits.
 */
export function overlapWhy(db: DB, t: Pick<Ticket, "id" | "title" | "done_when" | "design" | "project">): string {
  if (config().builders?.waitOnOverlap === false || loadProjects()[t.project]?.overlapWait === false) return ""
  const mine = guessPaths(t)
  if (!mine.length) return ""
  for (const r of db.prepare("SELECT id, title, done_when, design, project FROM tickets WHERE status='running' AND project=? AND id!=?").all(t.project, t.id) as Pick<
    Ticket,
    "id" | "title" | "done_when" | "design" | "project"
  >[]) {
    const hit = guessPaths(r).find((p) => mine.some((m) => pathsMeet(m, p)))
    if (hit) return `touches ${hit}, which running #${r.id} (${short(r.title)}) also touches; waits for it to finish`
  }
  return ""
}

/** The PR branch a ticket pushes to: a fix ticket's `onto`, else its own branch. */
const prBranch = (t: Pick<Ticket, "id" | "onto" | "branch">) => t.onto ?? t.branch ?? `dobby/${t.id}`
/**
 * Why a ticket must not start yet because a running ticket of the same project works on the same PR branch (a fix or merge-conflict
 * ticket and the ticket that owns the branch, or two fix tickets onto one PR), or "" (builders.waitOnBranch, default true).
 * Two runs on one branch push diverged histories and the ship step fails non-fast-forward (20 Nov).
 */
export function branchWhy(db: DB, t: Pick<Ticket, "id" | "project" | "onto" | "branch">): string {
  if (config().builders?.waitOnBranch === false) return ""
  const mine = prBranch(t)
  for (const r of db.prepare("SELECT id, onto, branch FROM tickets WHERE status='running' AND project=? AND id!=?").all(t.project, t.id) as Pick<Ticket, "id" | "onto" | "branch">[])
    if (prBranch(r) === mine) return `#${r.id} is running on the same PR branch ${mine}; waits for it to finish`
  return ""
}

/**
 * Ready tickets in the order builders take them (fewest running in the ticket's project first, then priority, then id), each with why a builder
 * would pass it over now ("" = it can be taken) and whether it waits on an unshipped ticket. Lazy, so nextTicket stops at the first free one.
 * The dashboard queue, `dobby status` and `dobby list` read this same order and these same reasons, so they cannot drift from nextTicket.
 * `seen` holds the ids this run already tried: an automatically requeued one is passed over, not retried (a hand requeue is not skipped).
 */
export function* readyQueue(db: DB, seen?: ReadonlySet<number>): Generator<{ t: Ticket; why: string; blocked: boolean }> {
  const projects = loadProjects()
  for (const { blocked, ...t } of db
    .prepare(`SELECT *, NOT ${unblocked("t")} AS blocked FROM tickets t WHERE status='ready'
    ORDER BY (SELECT COUNT(*) FROM tickets r WHERE r.status='running' AND r.project=t.project), priority DESC, id ASC`)
    .all() as (Ticket & { blocked: number })[]) {
    // a ticket with depends_on waits until its parent is shipped (a parent row that no longer exists is no dependency); a paused project (dobby.md `paused: true`, or src/pause.ts) or ticket is skipped;
    // only sizes whose action is build (for the ticket's project: dobby.md size_<name> may change it) are taken here
    const why =
      (blocked && (waitsOn(db, t) || "waits on another ticket to ship")) ||
      (actionOf(t.size, t.project) !== "build" && `not a build size: ${heldWhy(t.size, false, t.project)}`) ||
      (seen?.has(t.id) && !handRequeued(db, t.id) && "already tried in this run") ||
      (projects[t.project]?.paused && `project ${t.project} is paused (dobby.md)`) ||
      paused(db, { kind: "builders", project: t.project, ticket: t.id }) ||
      waitsOn(db, t) ||
      overlapWhy(db, t) ||
      branchWhy(db, t)
    yield { t, why: why || "", blocked: !!blocked }
  }
}

/** True when the owner put this ticket back by hand (retry, hint, answer, dashboard) since a builder last claimed it. */
const handRequeued = (db: DB, id: number) => !!db.prepare("SELECT 1 FROM kv WHERE k=?").get(`hand-requeued:${id}`)
/** The next ready ticket a builder may take: the first of readyQueue with no reason to pass it over. */
export function nextTicket(db: DB, seen?: ReadonlySet<number>) {
  // A ready ticket that already used its builds (its size's cap, across retries) is parked, not claimed again
  // Builds before the cap shipped (20 Oct) don't count: every ticket without a baseline gets one at today's count, so nothing live is parked on rollout
  seedBuildBases(db)
  for (const { id, size, project } of db
    .prepare(
      `SELECT id, size, project FROM tickets t WHERE status='ready' AND (SELECT COUNT(*) FROM runs r WHERE r.kind='build' AND r.ticket=t.id AND ${notBuildSql("r.reason")}) - COALESCE((SELECT CAST(v AS INTEGER) FROM kv WHERE k='build-base:'||t.id), 0) >= ?`,
    )
    .all(minBuildCap(loadProjects())) as { id: number; size: string; project: string }[]) {
    if (buildsUsed(db, id) < buildCap(size, project)) continue
    setTicket(db, id, { status: "failed", note: `${buildCap(size, project)} builds without shipping; a hand re-queue gives it ${buildCap(size, project)} more` })
  }
  for (const r of readyQueue(db, seen)) if (!r.why) return r.t
}

// A hand re-queue refuses on the title alone, no classifier: a hard rule (Owner:, a real client's name) on title + done_when, or a
// title word for a category the safety rules put at owner/never (src/safety.ts ticketGate) that no cached verdict freed.
/** SQL: a run that counts as a build against the cap: not a context-ceiling or handoff carry, not a self-check pass. */
const notBuildSql = (col: string) => `${notCarrySql(col)} AND ${notABuild(col)}`
const buildRuns = (db: DB, id: number) => (db.prepare(`SELECT COUNT(*) n FROM runs WHERE kind='build' AND ticket=? AND ${notBuildSql("reason")}`).get(id) as { n: number }).n
/** Build runs on a ticket since the owner last queued it by hand (kv build-base:<id> holds the count back then). */
export const buildsUsed = (db: DB, id: number) => buildRuns(db, id) - Number((db.prepare("SELECT v FROM kv WHERE k=?").get(`build-base:${id}`) as { v: string } | undefined)?.v ?? 0)
/** First sighting sets the baseline to the current count (idempotent), so the cap counts builds from rollout on, never history. */
export function seedBuildBases(db: DB) {
  db.prepare(
    `INSERT OR IGNORE INTO kv (k, v) SELECT 'build-base:'||t.id, (SELECT COUNT(*) FROM runs r WHERE r.kind='build' AND r.ticket=t.id AND ${notBuildSql("r.reason")}) FROM tickets t WHERE t.status NOT IN ('shipped','declined')`,
  ).run()
}
/** Most builds one ticket gets across retries and requeues (audit #8: up to 9 per ticket), per size (`sizes[].builds`). A hand re-queue starts a fresh count. */
export const minBuildCap = (projects: Record<string, Project> = loadProjects()) =>
  Math.min(...sizes().map((s) => s.builds), ...Object.values(projects).flatMap((p) => Object.values(p.sizes ?? {}).map((o) => o.builds ?? Infinity)))
/** The build cap of a ticket's size (its project's override included). */
export const ticketCap = (db: DB, id: number) => {
  const t = db.prepare("SELECT size, project FROM tickets WHERE id=?").get(id) as { size: string; project: string } | undefined
  return buildCap(t?.size, t?.project)
}
/** Builds in one run of a ticket's graph: the first, one verify fix, one checker retry. */
export const MAX_BUILDS = 3
/** A hand (re)queue starts afresh: builds and cost count from now, and the same-failure comparison begins again. */
export function resetCounts(db: DB, id: number) {
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`build-base:${id}`, String(buildRuns(db, id)))
  db.prepare("INSERT OR REPLACE INTO kv SELECT ?, COALESCE(SUM(cost_usd),0) FROM runs WHERE ticket=?").run(`cost-base:${id}`, id) // the ticket budget (savings.ts) counts from the hand re-queue on
  db.prepare("DELETE FROM kv WHERE k=?").run(`lastfail:${id}`)
  db.prepare("DELETE FROM kv WHERE k IN (?, ?)").run(`setup:tries:${id}`, `setup:ticket:${id}`)
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`hand-requeued:${id}`) // a tick run's skip list (nextTicket `seen`) lets this ticket through once; claimTicket clears it
}
/** backlog/failed -> ready. Owner:/deploy-type/client tickets stay put (the same rule the Lead follows), a ticket that failed the same way twice stays failed, and the answer says what happened. */
export function queueTicket(db: DB, id: number): string {
  const t = getTicket(db, id)
  if (!t) return `no ticket #${id}`
  const ctx = { ...policyCtx(t.project), title: t.title }
  const gate = ticketGate(t.title, ctx)
  if (gate === "deny" || ticketGate(`${t.title} ${t.done_when}`, ctx) === "deny" || (gate === "ask" && (cachedOwnerVerdict(db, t) ?? unsureOwner())))
    return `#${t.id} needs the owner, not an agent: ${t.title.slice(0, 80)}`
  // Same failure on a second hand re-queue: another try repeats it (audit #8). Editing the ticket (title or done rule) makes a new key.
  // (a setup failure is skipped: the same cause is not the same ticket failing, so the owner never clears this mark by hand)
  const key = t.status === "failed" && !(setupOn() && classifySetup(t.note ?? "")) ? `${titleKey(t.note ?? "").slice(0, 80)}|${t.title}|${t.done_when.length}` : undefined
  if (key !== undefined && (db.prepare("SELECT v FROM kv WHERE k=?").get(`fail-key:${t.id}`) as { v: string } | undefined)?.v === key)
    return (
      traceDecision(db, t.id, "rebuild hold", "not queued again: it failed the same way as the last time"),
      `#${t.id} failed the same way as the last time it was queued, so another try would repeat it. Change the ticket or its done rule first: ${t.title.slice(0, 80)}`
    )
  const n = db.prepare("UPDATE tickets SET status='ready' WHERE id=? AND status IN ('backlog','failed','waiting')").run(t.id).changes
  if (!n) return `#${t.id} was not queued: it is ${t.status}, and only backlog or failed tickets can be queued`
  if (key !== undefined) db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`fail-key:${t.id}`, key)
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`owner-queued:${t.id}`) // queued by hand: a "BLOCKED until" title no longer holds it (waitsOn)
  resetCounts(db, t.id)
  db.prepare("DELETE FROM kv WHERE k=?").run(`promote-hold:${t.project}`) // the owner chose a ticket: the scheduled Lead may plan again (#369)
  const held = heldWhy(t.size, !!paused(db, { kind: "planning", project: t.project }), t.project)
  stageStart(db, t.id, "queued", { wait: true })
  if (held) traceDecision(db, t.id, "pacing hold", held)
  return held
    ? `#${t.id} queued, but no builder takes it yet: ${held}. To build it as is: dobby size ${t.id} <${withAction("build", t.project).join("|") || "a build size"}>`
    : `#${t.id} queued; a builder picks it up within about a minute`
}

/** dobby size <id> <size>: change a ticket's size (any configured name). */
export function setSize(db: DB, id: number, size: string): string {
  const t = getTicket(db, id)
  if (!t) return `no ticket #${id}`
  if (!isSize(size)) return `${size} is not a size. Sizes: ${sizeNames().join(", ")} (set them in config: sizes)`
  db.prepare("UPDATE tickets SET size=?, updated_at=? WHERE id=?").run(size, new Date().toISOString(), id)
  if (size !== t.size) noteEvent(db, "size_wrong") // usage stats: a size that had to change (local until the owner opts in)
  const held = t.status === "ready" ? heldWhy(size, !!paused(db, { kind: "planning", project: t.project }), t.project) : null
  return `#${id} is now size ${size}${held ? `; ${held}` : t.status === "ready" ? "; a builder picks it up within about a minute" : ""}`
}

/** dobby sizes: the configured sizes, smallest first. */
export const sizesText = () =>
  sizes()
    .map(
      (s) =>
        `${s.name.padEnd(4)} ${s.action.padEnd(5)} ${s.tier.padEnd(6)} ~${s.estimatePct}% of a week, ${s.builds} builds${s.budget ? `, budget ${s.budget}%` : ""}${s.model ? `, model ${s.model}` : ""}${s.describe ? ` · ${s.describe}` : ""}`,
    )
    .join("\n") + "\nChange them with dobby config set sizes '<json list>' (smallest first); the starting list is sizes.defaults.json."

/** Owner liked an idea: it becomes a backlog ticket, then goes through queueTicket. */
export function ideaToTicket(db: DB, ideaId: number): string {
  const i = db.prepare("SELECT * FROM ideas WHERE id=?").get(ideaId) as
    | { id: number; project: string; title: string; size: string | null; experiment: string | null; status: string; goal: number | null }
    | undefined
  if (!i) return `no idea #${ideaId}`
  if (i.status === "approved" || i.status === "rejected") return `idea #${i.id} is already ${i.status}`
  const { id } = addTicket(db, { project: i.project, title: i.title, done_when: i.experiment ?? "", size: sizeOr(i.size), goal: i.goal })
  setTicket(db, id, { status: "backlog", note: `from idea #${i.id}` })
  db.prepare("UPDATE ideas SET status='approved' WHERE id=?").run(i.id)
  return `idea #${i.id} is ticket #${id}. ${queueTicket(db, id)}`
}

// ---- claude ------------------------------------------------------------------
let warnedNoSandbox = false
/**
 * Settings and environment for one run (src/sandbox.ts). Builders by default: credentials scrubbed + Claude Code's OS sandbox
 * (DOBBY_BUILDER_SANDBOX=off | env-only in the environment or secrets.env; DOBBY_SANDBOX_ROLES adds other run kinds). Other roles: as before.
 */
export function isolation(
  kind: string,
  cwd: string,
  env = process.env,
  setting = env.DOBBY_BUILDER_SANDBOX ?? readSecrets().DOBBY_BUILDER_SANDBOX,
  supported?: boolean,
): { settings: string; env: NodeJS.ProcessEnv; mode: SandboxMode } {
  const mode = sandboxMode(kind, setting, env.DOBBY_SANDBOX_ROLES, supported)
  if (mode === "off") return { settings: `${ROOT}agent-settings.json`, env, mode }
  if (mode === "env-only" && !WEB_KINDS.includes(kind) && !SEALED_KINDS.includes(kind) && (setting ?? "on").trim().toLowerCase() === "on" && !warnedNoSandbox) {
    warnedNoSandbox = true
    console.error(
      `dobby: no Claude Code sandbox on this platform (${process.platform}; Linux needs bubblewrap and socat that work, dobby doctor shows which), so ${kind} runs get the credential scrub only`,
    )
  }
  const scratch = scratchDir(cwd)
  for (const d of ["gh", "config"]) mkdirSync(`${scratch}/${d}`, { recursive: true })
  const base = JSON.parse(readFileSync(`${ROOT}agent-settings.json`, "utf8"))
  if (mode === "on") writeFileSync(`${scratch}/npmrc`, "", { flag: "a" }) // empty user npmrc: ~/.npmrc is unreadable in the sandbox
  return {
    settings: mode === "on" ? JSON.stringify({ ...base, sandbox: sandboxSettings(cwd, scratch) }) : `${ROOT}agent-settings.json`,
    env: mode === "on" ? { ...builderEnv(env, cwd, scratch), ...npmConfigEnv(cwd, scratch) } : builderEnv(env, cwd, scratch),
    mode,
  }
}
/**
 * dedupeReads (config, builders only): `settings` (a file path or a JSON string, as isolation() returns it) plus a PreToolUse hook on Read
 * (bin/read-hook.mjs) that answers a repeat Read of an unchanged file and range without the text. Returned as a JSON string.
 */
export function withReadHook(settings: string): string {
  const base = JSON.parse(settings.trim().startsWith("{") ? settings : readFileSync(settings, "utf8"))
  const run = [{ type: "command", command: `node "\${DOBBY_ROOT:-/nonexistent}/bin/read-hook.mjs"` }]
  // SessionStart "compact": after an auto-compaction the read texts are gone from the context, so the hook forgets them
  return JSON.stringify({
    ...base,
    hooks: { ...base.hooks, PreToolUse: [...(base.hooks?.PreToolUse ?? []), { matcher: "Read", hooks: run }], SessionStart: [...(base.hooks?.SessionStart ?? []), { matcher: "compact", hooks: run }] },
  })
}
/**
 * cacheTtl (config, or a project's `cache_ttl` line): how long Claude keeps a run's prompt cached. "5m" (default) = 5 minutes, written at 1.25x the
 * input price; "default" = Claude Code's own choice (1 hour on a plan, written at 2x). A Dobby run calls Claude every few seconds, so the hour is
 * rarely used. Same answers either way: the cache only changes what a repeated prompt costs.
 */
export const cacheTtlMode = (p?: { cacheTtl?: "5m" | "default" }): "5m" | "default" => p?.cacheTtl ?? config().cacheTtl ?? "5m"
const cacheEnv = (project: string): Record<string, string> => {
  let p: Project | undefined
  try {
    p = loadProjects()[project]
  } catch {}
  return cacheTtlMode(p) === "5m" ? { FORCE_PROMPT_CACHING_5M: "1" } : {}
}
/** buildSkipHooks for a project: its `build_skip_hooks` line, else the config's list; [] = none. */
export const skipHooksFor = (project: string): string[] => {
  let p: Project | undefined
  try {
    p = loadProjects()[project]
  } catch {}
  return p?.buildSkipHooks ?? config().buildSkipHooks ?? []
}
/**
 * buildSkipHooks: the project's `.claude/settings.json` text without every hook whose command contains one of `names`; everything else in the
 * file stays. null = nothing to change (no names, unreadable JSON, or no hook matches).
 */
export function withoutHooks(text: string, names: string[]): string | null {
  if (!names.length) return null
  let proj: { hooks?: Record<string, { hooks?: { command?: string }[] }[]> }
  try {
    proj = JSON.parse(text)
  } catch {
    return null
  }
  if (!proj || typeof proj.hooks !== "object") return null
  let dropped = false
  const hooks: NonNullable<typeof proj.hooks> = {}
  for (const [event, groups] of Object.entries(proj.hooks ?? {})) {
    const kept = (Array.isArray(groups) ? groups : []).flatMap((g) => {
      const list = Array.isArray(g?.hooks) ? g.hooks : []
      const ok = list.filter((h) => !names.some((n) => String(h?.command ?? "").includes(n)))
      if (ok.length < list.length) dropped = true
      return ok.length ? [{ ...g, hooks: ok }] : []
    })
    if (kept.length) hooks[event] = kept
  }
  return dropped ? JSON.stringify({ ...proj, hooks }, null, 2) : null
}
/**
 * buildSkipHooks, merge conflict: the builder's settings text with every hook `withoutHooks` hid from `original` put back, per event (into the group
 * with the same other keys, e.g. the same matcher, else as a group of its own). Hooks the builder already has are not added twice. null = the
 * builder's text is not a JSON object, so nothing can be put back.
 */
export function withHooksBack(original: string, theirs: string, names: string[]): string | null {
  type Group = { hooks?: { command?: string }[]; [k: string]: unknown }
  let orig: { hooks?: Record<string, Group[]> }, mine: { hooks?: Record<string, Group[]>; [k: string]: unknown }
  try {
    orig = JSON.parse(original)
    mine = JSON.parse(theirs)
  } catch {
    return null
  }
  if (!mine || typeof mine !== "object" || Array.isArray(mine)) return null
  const hidden = (h: { command?: string }) => names.some((n) => String(h?.command ?? "").includes(n))
  const hooks: Record<string, Group[]> = mine.hooks && typeof mine.hooks === "object" ? mine.hooks : {}
  for (const [event, groups] of Object.entries(orig?.hooks ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      const back = (Array.isArray(g?.hooks) ? g.hooks : []).filter(hidden)
      if (!back.length) continue
      const { hooks: _, ...rest } = g
      const mineGroups = Array.isArray(hooks[event]) ? hooks[event] : (hooks[event] = [])
      const same = mineGroups.find((m) => {
        const { hooks: __, ...r } = m ?? {}
        return JSON.stringify(r) === JSON.stringify(rest)
      })
      if (same) {
        const have = Array.isArray(same.hooks) ? same.hooks : (same.hooks = [])
        for (const h of back) if (!have.some((x) => JSON.stringify(x) === JSON.stringify(h))) have.push(h)
      } else mineGroups.push({ ...rest, hooks: back })
    }
  }
  return JSON.stringify({ ...mine, hooks }, null, 2)
}
/**
 * buildSkipHooks for one run: the build keeps `--setting-sources project` (CLAUDE.md, skills, agents, permissions all load as before) but its worktree's
 * .claude/settings.json is, for the run only, a copy without the named hooks. The file is marked skip-worktree so the builder's commits never pick the
 * copy up; the returned function puts the original back. null = nothing hidden (no names, no tracked settings file, or no hook matches).
 * If the builder edited the copy meanwhile (git never saw it), the returned function applies that edit to the original with a 3-way merge
 * (base = the copy, ours = the original, theirs = the builder's file) and leaves the result as a normal working-tree change that stageWork commits;
 * on a merge conflict the builder's file is kept with the hidden hooks put back (withHooksBack), or, when it is not valid JSON, the original is restored
 * and the builder's edit dropped. It returns "merged", "kept" or "reverted" then, else undefined.
 * ponytail: a Dobby crash mid-run leaves the copy in that throwaway worktree (git still sees the original); a later run would read the copy as the original.
 */
export function hideHooks(cwd: string, names: string[]): (() => "merged" | "kept" | "reverted" | undefined) | null {
  const file = `${cwd}/.claude/settings.json`
  let was: string
  try {
    was = readFileSync(file, "utf8")
  } catch {
    return null
  }
  const next = withoutHooks(was, names)
  if (!next) return null
  const mark = (flag: string) => spawnSync("git", ["update-index", flag, ".claude/settings.json"], { cwd }).status === 0
  if (!mark("--skip-worktree")) return null
  try {
    writeFileSync(file, next)
  } catch {
    mark("--no-skip-worktree")
    return null
  }
  return () => {
    let out: "merged" | "kept" | "reverted" | undefined
    try {
      const now = readFileSync(file, "utf8")
      if (now === next) writeFileSync(file, was)
      else {
        const dir = mkdtempSync(`${tmpdir()}/dobby-hooks-`)
        try {
          for (const [n, t] of [
            ["ours", was],
            ["base", next],
            ["theirs", now],
          ])
            writeFileSync(`${dir}/${n}`, t)
          const m = spawnSync("git", ["merge-file", "-p", `${dir}/ours`, `${dir}/base`, `${dir}/theirs`], { encoding: "utf8" })
          if (m.status === 0) {
            out = "merged"
            writeFileSync(file, m.stdout)
          } else {
            const back = withHooksBack(was, now, names)
            out = back ? "kept" : "reverted"
            writeFileSync(file, back ?? was)
          }
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    } catch {
      try {
        writeFileSync(file, was)
      } catch {}
    }
    mark("--no-skip-worktree")
    return out
  }
}
/** One logged `claude -p` call. Prompt goes on stdin; killed after 45 minutes. */
/** effort = the role's `effort:` frontmatter (low | medium | high | xhigh | max); plan runs only, the API call ignores it (why: see callApi in api.ts). */
async function claudeOnce(
  db: DB,
  o: {
    project: string
    kind: string
    ticket?: number
    pr?: string
    model: string
    prompt: string
    system?: string /* fixed text for the cached system prompt (promptLayout) */
    cwd?: string
    args?: string[]
    effort?: string
    session?: string
    resumeId?: string
    stallMs?: number
    ceiling?: number
    handoff?: { at: number; maxOverlap: number } /* handoffAtContext: end cleanly at a step boundary */
    plan?: boolean
    pins?: Record<string, string> /* custom roles: variables set for the run and held by the guard */
  },
): Promise<{ ok: boolean; text: string; reason?: string; cost?: number; sid?: string }> {
  // plan: this call stays on the plan, never the API credits (api.reviewDepth = deep: quick reviews).
  // One session per ticket and role (owner, 18 Oct): `session` names it; a later build/fix/retry resumes it, so the agent keeps
  // what it learned and the prompt cache stays warm instead of re-exploring the repo cold.
  const sk = o.session && `sess:${o.session}`
  const resume = o.resumeId ?? (sk ? (db.prepare("SELECT v FROM kv WHERE k=?").get(sk) as { v: string } | undefined)?.v : undefined) // resumeId: one named session (a review that hit its turn cap)
  // Text-only calls spend the Max plan's monthly API credits first; any API failure (or an empty balance) falls back to the plan.
  if (!apiKeyMode() && !o.plan && useApi(db, o.args ?? [])) {
    // in API-key mode every run already pays by the token
    const t0 = Date.now()
    traceDecision(db, o.pr ?? o.ticket, "API credit routing", `${o.kind} is a text-only call: sent to the plan's API credits`)
    const r = await callApi(db, o.model, o.prompt)
    logRun(db, {
      project: o.project,
      kind: o.kind,
      ticket: o.ticket,
      model: `api:${o.model}`,
      ok: r.ok,
      reason: r.ok ? undefined : r.reason,
      turns: 1,
      duration_ms: Date.now() - t0,
      credit: true,
      ...(r.ok ? { input_tokens: r.input_tokens, output_tokens: r.output_tokens, cost_usd: apiCost(o.model, r.input_tokens, r.output_tokens), output: r.text } : {}),
    })
    if (r.ok) return { ok: true, text: r.text }
    fixed(db, `The Claude API credits path failed (${r.reason}). I switched to your plan for this call and will keep using it when needed.`, "api-fallback")
  }
  if (apiKeyMode() && !apiKey()) return { ok: false, text: "", reason: "API-key mode but no DOBBY_API_KEY in the secrets file" }
  // api.claudeKinds: this kind bills the plan's API credits (paced to the renewal); a refusal reruns it on the plan at once
  const credit = !apiKeyMode() && !o.plan && creditKind(db, o.kind)
  if (credit) traceDecision(db, o.pr ?? o.ticket, "API credit routing", `${o.kind} is in api.claudeKinds: billed to the plan's API credits`)
  const r = await claudeSpawn(db, o, resume, sk, credit)
  if (credit && !r.ok && CREDIT_REFUSED.test(`${r.reason ?? ""} ${r.text.slice(0, 400)}`)) {
    traceDecision(db, o.pr ?? o.ticket, "API credit routing", "credits refused: rerun on the plan")
    creditsRefused(db, r.reason || r.text, (t) => fixed(db, t, "api-credits-refused"))
    return claudeSpawn(db, o, resume, sk, false)
  }
  return r
}
/** A credit-billed spawn: the env carries the key and workspace header and no other Claude login (creditEnv). */
const withCredit = (env: Record<string, string | undefined>, credit: boolean) => (credit ? creditEnv(env) : env)
function claudeSpawn(db: DB, o: Parameters<typeof claudeOnce>[1], resume: string | undefined, sk: string | undefined, credit: boolean) {
  return new Promise<{ ok: boolean; text: string; reason?: string; cost?: number; sid?: string }>((resolve) => {
    const role = roleArgs(o.args ?? [])
    // A custom role that pins an emulator (ANDROID_SERIAL) runs like the device check: credential scrub and the guard's allowlist, no OS sandbox.
    // The sandbox hides the Android SDK, ~/.android and ~/.maestro and (Linux) gives a private localhost, so adb and maestro could not work in it.
    const box = o.pins?.ANDROID_SERIAL
      ? isolation(o.kind, o.cwd ?? process.cwd(), process.env, deviceRoleSetting(o.kind, o.pins, process.env.DOBBY_BUILDER_SANDBOX ?? readSecrets().DOBBY_BUILDER_SANDBOX))
      : isolation(o.kind, o.cwd ?? process.cwd())
    // buildSkipHooks: undone in released(); not at all when the ticket text names the settings file (the builder is meant to edit the real one)
    const unhide = o.kind === "build" && !o.prompt.includes(".claude/settings.json") ? hideHooks(o.cwd ?? process.cwd(), skipHooksFor(o.project)) : null
    // the guard hook appends its denials here (a writable temp dir even inside the sandbox); they become trace decisions when the run ends
    const guardLog = o.ticket || o.pr ? `${box.env.TMPDIR ?? tmpdir()}/dobby-guard-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl` : ""
    // dedupeReads: builders get the Read dedupe hook; its state lives in a directory made for this spawn (a resumed session must not inherit an
    // older spawn's reads) and removed when it ends, its hits in a log read when the run ends
    const dedupe = o.kind === "build" && !!config().dedupeReads
    const readLog = dedupe && guardLog ? guardLog.replace(/\.jsonl$/, "-reads.jsonl") : ""
    const readState = dedupe ? `${box.env.TMPDIR ?? tmpdir()}/dobby-reads-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}` : ""
    if (readState) mkdirSync(readState, { recursive: true })
    const p = spawn(
      "claude",
      [
        "-p",
        ...(o.kind === "front-desk" ? [] : ["--strict-mcp-config"]),
        "--settings",
        dedupe ? withReadHook(box.settings) : box.settings,
        "--plugin-dir",
        `${ROOT}agent-kit`,
        "--append-system-prompt",
        rules() + (o.system ? `\n${o.system}\n` : ""),
        "--output-format",
        "json",
        "--model",
        o.model,
        ...(resume ? ["--resume", resume] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...role.args,
      ],
      {
        cwd: o.cwd,
        env: withCredit(
          {
            ...withTelemetry(box.env, { project: o.project, kind: o.kind, ticket: o.ticket, pr: o.pr }),
            ...(o.pins ? { ...o.pins, DOBBY_PIN: JSON.stringify(o.pins) } : {}),
            DOBBY_ROOT: ROOT,
            DOBBY_BASH_ALLOW: JSON.stringify(role.bash),
            DOBBY_ROLE: o.kind,
            DOBBY_GUARD_MODE: o.kind.startsWith("role:") ? "allowlist" : guardMode(config().guardMode, box.mode),
            DOBBY_GUARD_READERS: config().guard?.readers ?? "worktree",
            ...cacheEnv(o.project),
            ...(guardLog ? { DOBBY_GUARD_LOG: guardLog } : {}),
            ...(dedupe ? { DOBBY_READ_STATE_DIR: readState, ...(readLog ? { DOBBY_READ_LOG: readLog } : {}) } : {}),
            ...(apiKeyMode() ? claudeKeyEnv() : {}),
          },
          credit,
        ),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      },
    )
    // Its own process group, recorded under the ticket like runAsync's children: `dobby cancel` stops the builder, and this process stops it on exit.
    const pid = p.pid
    const sc = ticketScope.getStore()
    const pgKey = sc && pid ? `pgid:${sc.id}:${pid}` : ""
    if (pid) trackGroup(pid)
    if (pgKey)
      try {
        sc!.db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(pgKey)
      } catch {}
    const released = () => {
      const edit = unhide?.()
      if (edit)
        traceDecision(
          db,
          o.pr ?? o.ticket,
          "buildSkipHooks",
          edit === "merged"
            ? "the builder edited .claude/settings.json: its change was applied to the original file"
            : edit === "kept"
              ? "the builder edited .claude/settings.json and it did not merge with the original: kept the builder's version with the hidden hooks put back"
              : "the builder edited .claude/settings.json to something that is not valid JSON: restored the original file, the builder's edit was dropped",
        )
      if (pid) untrackGroup(pid)
      if (pgKey)
        try {
          sc!.db.prepare("DELETE FROM kv WHERE k=?").run(pgKey)
        } catch {}
    }
    let raw = ""
    p.stdout.on("data", (d) => (raw += d))
    p.stdin.end(o.prompt)
    // stallMs (short read-only roles): a run that has not answered by then is hung (18 Oct: claude froze at startup); kill it so the tick is not blocked 45 minutes
    let stalled = false
    const timer = setTimeout(
      () => {
        stalled = !!o.stallMs
        if (pid) stopGroup(pid, 0)
        else p.kill("SIGKILL")
      },
      o.stallMs ?? 45 * 60_000,
    )
    // Context ceiling (config builderContextCeiling, builders only): the session transcript says how big the context is; past the ceiling the run is ended and the caller continues fresh.
    // handoffAtContext (builders only): past that context, at a step boundary (PROGRESS.md fresh, nothing uncommitted) whose next files overlap little with the files read so far, end cleanly.
    let capped = 0,
      handed = 0,
      checking = false
    const dir = o.ceiling || o.handoff ? transcriptDir(o.cwd ?? process.cwd()) : ""
    const t0 = Date.now() - 2000
    const stop = () => {
      if (pid) stopGroup(pid)
      else p.kill("SIGTERM")
    }
    const poll =
      o.ceiling || o.handoff
        ? setInterval(() => {
            const n = contextTokens(dir, t0)
            if (o.ceiling && n > o.ceiling && !capped && !handed) {
              capped = n
              stop()
            } else if (o.handoff && n > o.handoff.at && !capped && !handed && !checking) {
              checking = true
              void stepBoundary(o.cwd ?? process.cwd(), t0)
                .then((progress) => {
                  if (
                    progress != null &&
                    !capped &&
                    !handed &&
                    shouldHandoff({ context: n, at: o.handoff!.at, maxOverlap: o.handoff!.maxOverlap, progress, read: filesRead(dir, t0), wt: o.cwd ?? process.cwd() })
                  ) {
                    handed = n
                    stop()
                  }
                })
                .finally(() => {
                  checking = false
                })
            }
          }, 10_000)
        : undefined
    // A spawn that cannot start (missing cwd, claude mid-update) is a failed run, not a crash of the whole tick.
    p.on("error", (e) => {
      clearTimeout(timer)
      clearInterval(poll)
      released()
      if (readState) rmSync(readState, { recursive: true, force: true })
      logRun(db, { project: o.project, kind: o.kind, ticket: o.ticket, model: o.model, ok: false, reason: `spawn: ${e.message}` })
      resolve({ ok: false, text: "", reason: `spawn: ${e.message}` })
    })
    p.on("close", (code) => {
      clearTimeout(timer)
      clearInterval(poll)
      released()
      if (guardLog) guardDenials(db, o.pr ?? o.ticket, guardLog, o.kind)
      if (readLog) readDedupes(db, o.pr ?? o.ticket, readLog)
      if (readState) rmSync(readState, { recursive: true, force: true })
      if (box.mode !== "off") mergeRtk(scratchDir(o.cwd ?? process.cwd()))
      if (capped) {
        const reason = logCapped(db, { ...o, credit }, dir, t0, capped, Date.now() - t0 - 2000)
        return resolve({ ok: false, text: "", reason })
      }
      if (handed) {
        const reason = logCapped(db, { ...o, credit }, dir, t0, handed, Date.now() - t0 - 2000, "handoff")
        return resolve({ ok: false, text: "", reason })
      }
      if (stalled) {
        const used = runUsage(transcriptDir(o.cwd ?? process.cwd()), t0) // a killed run still spent tokens: its transcript says how many
        logRun(db, {
          project: o.project,
          kind: o.kind,
          ticket: o.ticket,
          model: o.model,
          ok: false,
          reason: `stalled ${Math.round(o.stallMs! / 60_000)} min`,
          ...(used.cost_usd > 0 ? { ...used, effort: o.effort, credit } : {}),
        })
        return resolve({ ok: false, text: "", reason: "stalled" })
      }
      let { text, ...run } = parseResult(o.project, o.kind, o.model, raw, code ?? 1)
      let sid = (() => {
        try {
          return JSON.parse(raw).session_id as string | undefined
        } catch {
          return undefined
        }
      })()
      // Unreadable output from a builder (config recoverOutput): its words and session are still in the transcript, so the build is not wasted.
      if (config().recoverOutput && o.kind === "build" && run.reason?.startsWith("unparsable")) {
        const got = lastAssistantText(transcriptDir(o.cwd ?? process.cwd()), t0)
        if (got) {
          text = got.text
          sid = got.session
          run = { ...run, ok: true, reason: undefined }
        }
      }
      if (credit) {
        text = redactKey(text)
        if (run.reason) run.reason = redactKey(run.reason)
      }
      if (sk && sid) db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(sk, sid)
      // Per-call detail from the session transcript (the JSON result has only totals); nothing readable = no detail, not zeros.
      const { input_tokens, output_tokens, cache_read, cache_write, cost_usd, first_turn_cache_write, first_turn_cache_read, ...seen } = runUsage(transcriptDir(o.cwd ?? process.cwd()), t0)
      // no result to read (killed, unparsable): the tokens are the transcript's. A resumed session: only this run's part of the session total (runCost).
      if (run.cost_usd == null && cost_usd > 0) run = { ...run, input_tokens, output_tokens, cache_read, cache_write }
      run.cost_usd = runCost(run.cost_usd, cost_usd, !!resume)
      logRun(db, {
        ...run,
        ticket: o.ticket,
        credit,
        output: text,
        effort: o.effort,
        ...(seen.peak_context ? { ...seen, first_turn_cache_write, first_turn_cache_read } : {}),
        ...(o.kind === "build" ? { end_reason: "done" as const, files_read: JSON.stringify(filesRead(transcriptDir(o.cwd ?? process.cwd()), t0)) } : {}),
      })
      resolve({ ok: run.ok, text, reason: run.reason, cost: run.cost_usd, sid })
    })
  })
}

/** The Checker's one JSON line. Anything unreadable is a fail. */
export function parseVerdict(text: string): { pass: boolean; reason: string } {
  const line = text
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"))
  try {
    const j = JSON.parse(line ?? "")
    return { pass: j.pass === true, reason: String(j.reason ?? "") }
  } catch {
    return { pass: false, reason: `unreadable verdict: ${text.slice(0, 120)}` }
  }
}

// ---- duplicates --------------------------------------------------------------
/** Title key for exact-duplicate checks: lowercase letters and digits only. */
export const titleKey = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
/**
 * True when a live (not rejected/duplicate) ticket or idea in this project already has this title.
 * With lessons on (config lessons.enabled) a declined ticket or rejected idea counts too, so agents don't suggest it again;
 * `own` = the owner or Dobby itself is filing it (not a suggestion), so only live ones count.
 */
export function isDuplicate(db: DB, project: string, title: string, own = false): boolean {
  if (!own && wasDeclined(db, project, title)) return true
  const k = titleKey(title)
  const rows = db
    .prepare(`SELECT title FROM tickets WHERE project=? AND dup_of IS NULL AND status NOT IN ('declined')
                           UNION ALL SELECT title FROM ideas WHERE project=? AND dup_of IS NULL AND status!='rejected'`)
    .all(project, project) as { title: string }[]
  return rows.some((r) => titleKey(r.title) === k)
}
/** Haiku's answer: groups of ids that are the same piece of work, first id = the one to keep. */
export function parseGroups(text: string): string[][] {
  const line = text
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"))
  try {
    const g = JSON.parse(line ?? "").groups
    return Array.isArray(g) ? g.filter((x: unknown) => Array.isArray(x) && x.length > 1).map((x: unknown[]) => x.map(String)) : []
  } catch {
    return []
  }
}

// ---- memory ------------------------------------------------------------------
/** Claude Code's auto-memory folder for a repo path: ~/.claude/projects/<path with / and . as ->/memory. */
export const memoryDir = (repo: string) => home(`~/.claude/projects/${repo.replace(/[/.]/g, "-")}/memory`)
/** The founder's working rules (built by `dobby company` into the private config folder), for roles that make judgment calls. Empty until built. */
export const companyPath = () => `${configDir()}/company.md`
export function company(): string {
  try {
    return `\n\nHOW THE FOUNDER WORKS (company.md):\n${readFileSync(companyPath(), "utf8")}`
  } catch {
    return ""
  }
}

/** Claude itself is signed out (18 Oct: "OAuth session expired" ate every ticket's three builds and its retry as "nothing committed"). Not the ticket's fault. */
export const signedOut = (r: { ok: boolean; reason?: string | null; text?: string }) =>
  !r.ok && /failed to authenticate|oauth session expired|not logged in|please run \/login/i.test(`${r.reason ?? ""} ${r.text ?? ""}`)

/**
 * Claude's plan limit reached (11 Nov: a tester answered "You've hit your 5-hour limit · resets 3pm" and it counted as a test failure).
 * Any window (5-hour, weekly, Opus, Sonnet...) and either wording Claude Code uses. Only a short answer counts: a long one that quotes
 * the phrase is real work.
 */
export const outOfUsage = (r: { ok?: boolean; reason?: string | null; text?: string }) => {
  const s = `${r.reason ?? ""} ${r.text ?? ""}`.trim()
  return (
    s.length < 400 &&
    /(you['’]ve|you have) (hit|reached) your [\w -]{0,40}limit|usage limit (reached|exceeded)|(5|five)-hour limit reached|weekly limit reached|out of (extra )?usage|limit is hit; holding until/i.test(
      s,
    )
  )
}

/** The error a caller throws to stop on a run that is not the ticket's fault (signed out, out of usage): the tick puts the work back untouched. */
export const stopError = (r: { ok: boolean; reason?: string | null; text?: string }) =>
  signedOut(r) ? new Error(`Claude is signed out: ${r.reason ?? r.text}`.slice(0, 200)) : outOfUsage(r) ? new Error(`Claude is out of usage: ${r.reason || r.text}`.slice(0, 200)) : null
/** A thrown stopError: the work goes back untouched and the loop stops. */
export const STOPPED = /^Claude is (signed out|out of usage)/

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
/** ms offset of an IANA zone from UTC at `at` (0 when the zone is unknown). */
function zoneOffset(tz: string, at: number) {
  try {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
        .formatToParts(at)
        .map((x) => [x.type, x.value]),
    )
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(at / 1000) * 1000
  } catch {
    return NaN
  }
}
/**
 * When the limit in a "resets ..." line lifts: "resets 3pm", "resets 3:30pm (Asia/Kolkata)", "resets Nov 14, 9am", "resets at 15:00",
 * or the epoch-seconds form ("limit reached|1762862400"). A time with no zone is in this machine's zone. Unreadable: an hour from now.
 */
export function limitResetAt(text: string, now = Date.now()): number {
  const epoch = text.match(/\|(\d{10})\b/)
  if (epoch) return Number(epoch[1]) * 1000
  const m = text.match(/resets?\s+(?:at\s+|on\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i)
  if (!m) return now + 3600_000
  let h = Number(m[3]) % (m[5] ? 12 : 24)
  if (m[5]?.toLowerCase() === "pm") h += 12
  const tz = m[6]?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone
  const off = zoneOffset(tz, now)
  const offset = Number.isNaN(off) ? zoneOffset(Intl.DateTimeFormat().resolvedOptions().timeZone, now) : off
  const local = new Date(now + offset) // wall clock in that zone, read with the UTC getters
  const mon = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1
  let at = Date.UTC(local.getUTCFullYear(), mon >= 0 ? mon : local.getUTCMonth(), m[2] ? Number(m[2]) : local.getUTCDate(), h, Number(m[4] ?? 0)) - offset
  if (mon < 0) while (at <= now) at += 86_400_000 // "resets 3pm" after 3pm today is tomorrow
  else if (at < now - 86_400_000) at = Date.UTC(local.getUTCFullYear() + 1, mon, Number(m[2]), h, Number(m[4] ?? 0)) - offset // "Jan 2" read in December
  return at > now + 8 * 86_400_000 ? now + 3600_000 : at
}

/** Builds and reviews hold until Claude's limit resets (kv usage:limit-until, set when a run says the limit is hit). null = no hold. */
export function limitHold(db: DB, now = Date.now()): { until: number; why: string; what: string } | null {
  const v = (db.prepare("SELECT v FROM kv WHERE k='usage:limit-until'").get() as { v: string } | undefined)?.v
  const [until, ...what] = (v ?? "").split(":")
  if (!v || Number(until) <= now) return null
  return {
    until: Number(until),
    what: what.join(":") || "usage",
    why: `Claude's ${what.join(":") || "usage"} limit is hit; holding until it resets at ${zoned(Number(until)).toISOString().slice(11, 16)}`,
  }
}
/** The one line people read while the limit hold is on (status and the owner message): work waits, and until when. */
export function limitWaitLine(h: { until: number; what: string }): string {
  const iso = zoned(h.until).toISOString()
  return `Work waits until your ${h.what} limit resets, at ${iso.slice(0, 10)} ${iso.slice(11, 16)} ${config().timezoneLabel}. Nothing new starts before then.`
}
/** Record a limit hit from a run's answer: everything holds until its reset. Returns the reset time. */
export function noteLimitHit(db: DB, text: string, now = Date.now()): number {
  const until = limitResetAt(text, now)
  const what = text.match(/your ([\w -]{1,30}?) limit/i)?.[1]?.trim() ?? "usage"
  const cur = limitHold(db, now)
  if (config().pacing?.limitCooldown === false) return until // the owner turned the hold off: the run still stops, nothing waits
  if (!cur || cur.until < until) db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-until', ?)").run(`${until}:${what}`)
  return Math.max(until, cur?.until ?? 0)
}

/** A failed run's reason for people: a claude that is not on PATH reads "spawn: spawn claude ENOENT", which says nothing about what to do. The stored reason stays as it is (didNotStart reads it). */
export const plainReason = (reason?: string | null) =>
  /spawn claude ENOENT/.test(reason ?? "") ? "Claude Code is not installed or not on PATH: npm install -g @anthropic-ai/claude-code" : (reason ?? "")

export type DoctorInput = {
  tickets: { id: number; status: string; updated_at: string }[]
  pauses: { text: string; at: number }[] // pauseList(): ms since epoch
  origins: { project: string; base: string; ok: boolean }[] // does origin/<base> resolve in the project's repo (all its worktrees share refs)
  auth: { ok: boolean; reason?: string | null; text?: string }
  stray?: string // config.strayDrafts(): the default config folder holding the project files this isolated install lacks
  scan?: { at: number; todo: number; reviewed: number; skipped: string } // kv review:scan:last, written by each review-scan
  lock?: { projects: { project: string; hosts: string[] }[]; known: string[] } // lockfile hosts installs cannot reach per project; known = config installDomains
}
const STUCK_MS = 2 * 3600_000
const STALE_PAUSE_MS = 7 * 86_400_000
/** `dobby doctor`: one {name, ok, detail} per check. Pure: the caller reads the db rows, runs git and probes claude. */
export function doctor(i: DoctorInput, at = Date.now()) {
  const old = (t: number, ms: number) => at - t > ms
  const stuck = i.tickets.filter((t) => t.status === "running" && old(Date.parse(t.updated_at), STUCK_MS))
  const badOrigin = i.origins.filter((o) => !o.ok)
  const stale = i.pauses.filter((p) => old(p.at, STALE_PAUSE_MS))
  const list = (xs: string[]) => xs.join(", ")
  return [
    {
      name: "stuck tickets",
      ok: !stuck.length,
      detail: stuck.length ? `running over 2 hours: ${list(stuck.map((t) => `#${t.id}`))}` : "none running over 2 hours",
      ...(stuck.length ? { fix: stuck.map((t) => `dobby retry ${t.id}`).join("; ") } : {}),
    },
    {
      name: "origin/base",
      ok: !badOrigin.length,
      detail: badOrigin.length ? `origin/<base> does not resolve: ${list(badOrigin.map((o) => `${o.project} (${o.base})`))}` : i.origins.length ? "resolves in every project" : "no projects yet",
    },
    (() => {
      const bad = (i.lock?.projects ?? []).filter((p) => p.hosts.length)
      const fix = bad.length ? { fix: `dobby config set installDomains ${[...new Set([...(i.lock?.known ?? []), ...bad.flatMap((p) => p.hosts)])].join(",")}` } : {}
      return {
        name: "install hosts",
        ok: !bad.length,
        detail: bad.length ? bad.map((p) => `${p.project}: ${list(p.hosts)}`).join("; ") : i.origins.length ? "every lockfile host is reachable" : "no projects yet",
        ...fix,
      }
    })(),
    ...(i.stray
      ? [
          {
            name: "project files",
            ok: false,
            detail: `none in this install's projects folder, but ${i.stray} has some (an older build wrote them there). Copy them over: cp ${i.stray}/*.md <this install's config folder>/projects/`,
          },
        ]
      : []),
    {
      name: "claude session",
      ok: i.auth.ok,
      detail: i.auth.ok
        ? "signed in"
        : signedOut(i.auth)
          ? "signed out: run `claude`, then `/login`"
          : i.auth.reason === "stalled"
            ? "claude did not answer in 60 s"
            : `claude probe failed: ${plainReason(i.auth.reason) || i.auth.text || "unknown"}`.slice(0, 200),
    },
    { name: "old pauses", ok: !stale.length, detail: stale.length ? `paused over 7 days: ${list(stale.map((p) => p.text))}` : "none older than 7 days" },
    // a skip is a fact to see, not a broken pipeline: ok stays true unless no scan ran for 2 hours (it runs every 15 minutes)
    {
      name: "review scan",
      ok: !i.scan || !old(i.scan.at, STUCK_MS),
      detail: !i.scan
        ? "no scan recorded yet"
        : `last ${new Date(i.scan.at).toISOString().slice(11, 16)} UTC: reviewed ${i.scan.reviewed} of ${i.scan.todo}${i.scan.skipped ? `; skipped the rest: ${i.scan.skipped}` : ""}`,
    },
  ]
}

const authPing = async (text: string) => {
  if (process.env.NODE_TEST_CONTEXT) return // `node --test` child: never post to the real #system-status
  await import("./notify.ts").then((t) => t.notify(text, fetch, undefined, { kind: "health" })).catch(() => {})
}

/**
 * Failure loops (runErrors): the same run error (digits and ids blanked) for the same kind of run `repeat` times in a row (default 5)
 * sends one owner message and stops that kind of run until the config changes or cooldownMin passes (default 360). A success resets it.
 * Returns why the kind is held, or null.
 */
const configStamp = () => createHash("sha1").update(JSON.stringify(config())).digest("hex").slice(0, 12)
const errSig = (reason: string) =>
  reason
    .toLowerCase()
    .replace(/[0-9a-f]{7,}|\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160)
export function runErrorHold(db: DB, kind: string, now = Date.now()): string | null {
  const v = (db.prepare("SELECT v FROM kv WHERE k=?").get(`runerr:hold:${kind}`) as { v: string } | undefined)?.v
  if (!v) return null
  const h = JSON.parse(v) as { until: number; stamp: string; why: string }
  if (h.until > now && h.stamp === configStamp()) return h.why
  db.prepare("DELETE FROM kv WHERE k IN (?, ?)").run(`runerr:hold:${kind}`, `runerr:${kind}`) // cooled down or the config changed: try again
  return null
}
export async function noteRunError(db: DB, kind: string, r: { ok: boolean; reason?: string }, ping: (t: string) => Promise<void>, now = Date.now()) {
  if (r.ok || !r.reason) return void db.prepare("DELETE FROM kv WHERE k=?").run(`runerr:${kind}`)
  const sig = errSig(r.reason),
    key = `runerr:${kind}`
  const was = JSON.parse((db.prepare("SELECT v FROM kv WHERE k=?").get(key) as { v: string } | undefined)?.v ?? "{}") as { sig?: string; n?: number }
  const n = was.sig === sig ? (was.n ?? 0) + 1 : 1
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(key, JSON.stringify({ sig, n }))
  const { repeat = 5, cooldownMin = 360 } = config().runErrors ?? {}
  if (n < repeat) return
  const why = `the ${kind} step failed ${n} times in a row with the same error ("${clip(r.reason, 120)}")`
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`runerr:hold:${kind}`, JSON.stringify({ until: now + cooldownMin * 60_000, stamp: configStamp(), why }))
  await ping(`🛑 Dobby stopped running ${kind} steps for ${Math.round(cooldownMin / 60)}h: ${why}. It starts again after that, or sooner if you change the runErrors setting.`)
}

/**
 * In-the-moment alerts (config usageAlerts, off until enabled): one message when a ticket's cost passes costMultiple (3) times the median
 * of shipped tickets of its size, or buildFails (5) builds fail in a row. Each fires once: the cost alert is remembered per ticket, the streak
 * alert only on the run that makes the streak exactly that long. Call after the run was logged.
 */
export async function usageAlerts(db: DB, o: { kind: string; ticket?: number }, ping: (t: string) => Promise<void>) {
  const { enabled, costMultiple = 3, minTickets = 5, buildFails = 5 } = config().usageAlerts ?? {}
  if (!enabled) return
  if (o.kind === "build") {
    const ok = (
      db
        .prepare("SELECT ok FROM runs WHERE kind='build' AND (reason IS NULL OR (reason NOT LIKE ? AND reason NOT LIKE ? AND reason NOT LIKE ?)) ORDER BY id DESC LIMIT ?")
        .all(`${CEILING}%`, `${HANDOFF}%`, `${LIMIT_HIT}%`, buildFails + 1) as { ok: number }[]
    ).map((r) => r.ok)
    if (ok.length >= buildFails && ok.slice(0, buildFails).every((v) => !v) && (ok.length === buildFails || ok[buildFails]))
      await ping(`🚨 ${buildFails} builds failed in a row. Check the last runs before more tokens go to waste.`)
  }
  if (o.ticket == null) return
  const t = db.prepare("SELECT size FROM tickets WHERE id=?").get(o.ticket) as { size: string } | undefined
  if (!t || db.prepare("SELECT 1 FROM kv WHERE k=?").get(`alert:cost:${o.ticket}`)) return
  const peers = (db.prepare("SELECT id FROM tickets WHERE size=? AND status='shipped' AND id<>?").all(t.size, o.ticket) as { id: number }[])
    .map((p) => ticketUsd(db, p.id))
    .filter((x) => x > 0)
    .sort((a, b) => a - b)
  if (peers.length < minTickets) return
  const med = peers[Math.floor(peers.length / 2)],
    cost = ticketUsd(db, o.ticket)
  if (cost <= costMultiple * med) return
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`alert:cost:${o.ticket}`, String(Date.now()))
  await ping(`💸 Ticket #${o.ticket} has cost $${cost.toFixed(2)}, over ${costMultiple}x the median $${med.toFixed(2)} for a ${t.size} ticket. It may be stuck in a loop.`)
}

/**
 * claude() with one retry when a stall-guarded run hung. Signed out: no retry, and one ping to the owner at most every 6 hours,
 * whichever role hit it (build, check, review, lead...). Callers that loop stop on signedOut(r).
 */
export async function claude(db: DB, o: Parameters<typeof claudeOnce>[1], once = claudeOnce, ping = authPing) {
  return withExperiment(db, o.ticket, o.kind, () => claudeRun(db, o, once, ping)) // an experiment arm's overrides reach this ticket's runs only
}
async function claudeRun(db: DB, o: Parameters<typeof claudeOnce>[1], once: typeof claudeOnce, ping: typeof authPing) {
  // Build cap per ticket across retries (audit #8): no spawn once a ticket has used its builds; the run ends as a failed build
  if (o.kind === "build" && o.ticket != null && buildsUsed(db, o.ticket) >= ticketCap(db, o.ticket))
    return { ok: false, text: "", reason: `build cap: ${ticketCap(db, o.ticket)} builds on this ticket` }
  // Opt-in harness routing (providers.enabled in config, default off; src/agents.ts). Off or absent: agents.ts is never loaded.
  const routed = config().providers?.enabled === true
  if (routed) {
    once = (await import("./agents.ts")).routed(once)
    if (o.system) o = { ...o, prompt: `${o.system}\n\n${o.prompt}`, system: undefined }
  } // other harnesses read one message
  const held = runErrorHold(db, o.kind)
  if (held) return { ok: false, text: "", reason: `held: ${held}` }
  // Every role honours the plan-limit hold (builders, checker, lead, reviews, planners; only the owner's own front-desk question and the doctor probe
  // still answer): no spawn until the reset. The reason reads as out of usage, so callers that stop on stopError() stop. Nothing is logged: not a run.
  const limit = o.kind !== "front-desk" && o.kind !== "doctor" ? limitHold(db) : null
  if (limit) return { ok: false, text: "", reason: limit.why }
  // 100% of a window: no run of any kind continues past it (a ticket's next step, a review), so extra usage is never spent. The owner's own
  // front-desk question and the doctor probe still answer. API-key mode has no plan windows.
  const full = !apiKeyMode() && o.kind !== "front-desk" && o.kind !== "doctor" ? atHardStop(db) : null
  if (full) {
    noteLimitHit(db, full)
    return { ok: false, text: "", reason: full }
  }
  const before = (db.prepare("SELECT COALESCE(MAX(rowid), 0) n FROM runs").get() as { n: number }).n
  const r = await once(db, withProjectSkills(o))
  // A run that ended on the plan limit is not a build attempt or a failure of the work: its row says so (notABuild skips it).
  if (outOfUsage(r))
    db.prepare("UPDATE runs SET ok=0, reason=? || COALESCE(': ' || reason, '') WHERE rowid>? AND kind=? AND project IS ? AND ticket IS ? AND (reason IS NULL OR reason NOT LIKE ?)").run(
      LIMIT_HIT,
      before,
      o.kind,
      o.project,
      o.ticket ?? null,
      `${LIMIT_HIT}%`,
    ) // this run's row only: other runs of the kind finishing meanwhile keep their result
  await usageAlerts(db, o, ping).catch(() => {}) // an alert must never fail the run
  if (!signedOut(r) && !outOfUsage(r) && r.reason !== "stalled") await noteRunError(db, o.kind, r, ping)
  if (signedOut(r)) {
    const last = Number((db.prepare("SELECT v FROM kv WHERE k='auth:ping'").get() as { v: string } | undefined)?.v ?? 0)
    if (Date.now() - last > 6 * 3600_000) {
      db.prepare("INSERT OR REPLACE INTO kv VALUES ('auth:ping', ?)").run(String(Date.now()))
      await ping(
        apiKeyMode()
          ? "🔑 Dobby is stopped: the API key was refused. Check DOBBY_API_KEY in the secrets file and the key's balance. Tickets and reviews are waiting untouched."
          : "🔑 Dobby is stopped: Claude is signed out on the Mac. Open a terminal, run `claude`, then `/login`. Tickets and reviews are waiting untouched.",
      )
    }
    return r
  }
  // Out of usage: not the work's fault. Everything holds until the reset (limitHold, read by the budget gate), the owner hears once per
  // reset, and the run reads as failed with Claude's words as the reason, so callers that only look at ok never take the text as an answer.
  if (outOfUsage(r)) {
    const words = (r.reason || r.text).trim()
    const until = noteLimitHit(db, words)
    const told = db.prepare("SELECT 1 FROM kv WHERE k='usage:limit-told' AND v=?").get(String(until))
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-told', ?)").run(String(until))
    const h = limitHold(db)
    if (!told && h) await ping(`⏳ ${limitWaitLine(h)}`)
    return { ...r, ok: false, text: "", reason: words }
  }
  // A routed run that already fell back to claude (2 agents) is not retried again: at most 2 agents per stall, as before routing.
  if (r.reason !== "stalled" || o.kind === "doctor" || ((r as { agents?: number }).agents ?? 1) >= 2) return r // doctor is a one-shot probe: no retry, no health post
  const r2 = await claudeOnce(db, o)
  // Tell the owner in plain words (#system-status) what froze, and whether the retry fixed it.
  const what = `${o.kind.replace("-week", "")} step for ${o.project}`
  const mins = Math.round((o.stallMs ?? 0) / 60_000)
  const msg =
    r2.reason === "stalled"
      ? `⚠️ The ${what} got stuck twice (${mins} minutes each) and Dobby stopped it both times. It still is not working, so ${o.project} may get no new work until it recovers.`
      : `🔧 The ${what} froze for ${mins} minutes. I killed it and retried, and the retry worked.`
  fixed(db, msg.replace(/^[^ ]+ /, ""))
  return r2
}

/** 👎 on an idea: it is rejected (only from the given statuses) and the answer names it. Undo = undoIdea. */
export function dropIdea(db: DB, id: number, from: string[]) {
  const n = db.prepare(`UPDATE ideas SET status='rejected' WHERE id=? AND status IN (${from.map(() => "?").join(",")})`).run(id, ...from).changes
  const row = n ? (db.prepare("SELECT project, title FROM ideas WHERE id=?").get(id) as { project: string; title: string } | undefined) : undefined
  if (row) askReason(db, { ...row, kind: "idea", ref: id }) // lessons.enabled: one question, why
  return `👎 Dropped "${short(ideaTitle(db, id) ?? "that idea")}"`
}
/** ↩️ Undo on a dropped idea: back to 'new', like a fresh seed. */
export function undoIdea(db: DB, id: number) {
  const n = db.prepare("UPDATE ideas SET status='new' WHERE id=? AND status='rejected'").run(id).changes
  return n ? `↩️ Brought back "${short(ideaTitle(db, id)!)}"` : "Nothing to undo: that idea is not dropped."
}

/** `--repo owner/repo` from the dir's origin remote, so gh never picks an `upstream` remote. Empty when origin is unknown. `upstream` (project file) wins: the original of a fork. */
export function repoArgs(dir: string, git: (args: string[], cwd: string) => { ok: boolean; out: string }, upstream?: string): string[] {
  if (upstream) return ["--repo", upstream] // a fork whose owner sends PRs to the original
  const o = git(["remote", "get-url", "origin"], dir)
  const slug = o.ok ? repoSlug(o.out) : null
  return slug ? ["--repo", slug] : []
}
/**
 * The newest PR on `branch` is MERGED or CLOSED: a fix ticket onto it has nothing left to do. GitHub deletes the
 * branch on merge, but a later push recreates it (23 Oct: #920 merged, ticket #749 kept fixing it), so the branch
 * still existing proves nothing. null = open, no PR, or GitHub unreadable (build as before).
 */
export async function prDone(dir: string, branch: string, run: ARun = netRun): Promise<"MERGED" | "CLOSED" | null> {
  const o = await run("gh", ["pr", "list", ...(await repoArgsAsync(dir)), "--head", branch, "--state", "all", "--json", "state", "-q", ".[0].state"], dir)
  const s = o.ok ? o.out.trim() : ""
  return s === "MERGED" || s === "CLOSED" ? s : null
}

/** repoArgs for the async callers (the ticket graph): the same `--repo` flag, without blocking the event loop. */
export async function repoArgsAsync(dir: string, upstream?: string): Promise<string[]> {
  if (upstream) return ["--repo", upstream]
  const o = await netRun("git", ["remote", "get-url", "origin"], dir)
  const slug = o.ok ? repoSlug(o.out) : null
  return slug ? ["--repo", slug] : []
}

/** The PR head for gh: `branch`, or `forkOwner:branch` when the PR goes to the original of a fork (project file `upstream:`). */
export async function prHead(dir: string, branch: string, upstream?: string): Promise<string> {
  const fork = upstream ? (await repoArgsAsync(dir))[1]?.split("/")[0] : ""
  return fork ? `${fork}:${branch}` : branch
}
