// The real boundary for agents that run arbitrary code (Builders: node -e, bun scripts, tests). Command rules (guard hook) can't
// stop a prompt-injected builder from pushing, deploying or sending data out, so its `claude -p` gets (1) no credentials in its
// environment and (2) Claude Code's OS sandbox around every Bash command: writes only in its worktree and a scratch dir, no reads
// of Dobby's data or credential files, no network except localhost. Dobby's own steps (prepare installs, verify, push, merge)
// run in Dobby's shell, outside the agent, with network and credentials as before.
// Docs: https://code.claude.com/docs/en/sandboxing (Seatbelt on macOS, bubblewrap + socat on Linux/WSL2, none on native Windows).
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import Database from "better-sqlite3"
import { homedir, tmpdir } from "node:os"
import { config, configDir } from "./config.ts"
import { basename, delimiter, dirname, join, resolve } from "node:path"

export type SandboxMode = "on" | "env-only" | "off"

/** Run kinds that read the open web: Coach's weekly skill search (WebSearch, WebFetch, gh api) and the Product Managers (WebSearch). */
export const WEB_KINDS = ["coach-skills", "scout", "pm", "area-pm"] // scout: the old kind name, kept for old runs

/** Run kinds that work inside a builder's worktree after the build: the merge-conflict resolve step and the phone check. */
export const SEALED_KINDS = ["resolve", "device"]

/** Variables a builder never gets (exact names, then prefixes). */
const DROP = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_KEY",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "JEV_API_KEY",
  "DASHBOARD_TOKEN",
  "DOBBY_API_KEY",
  "DOBBY_SECRETS",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
])
const DROP_PREFIX = ["CF_", "AWS_", "DISCORD_", "TELEGRAM_", "GIT_CONFIG_"]
// Anything else that looks like a credential by name. Claude's own login variables are kept (claude needs them) and hidden from
// its Bash commands by the sandbox's credentials deny list instead. Not CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: live check 20 Oct, it also
// stripped DOBBY_BASH_ALLOW from the guard hook's environment, so every builder command was denied ("this role has no shell").
const SECRETISH = /TOKEN|SECRET|PASSW|API_?KEY|PRIVATE_KEY|CREDENTIAL|AUTH/i
export const CLAUDE_AUTH = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES", "ANTHROPIC_AUTH_TOKEN"]

/** The folder Dobby's temp housekeeping cleans, and where each install/verify step makes its short TMPDIR (config sandboxTmpDir). */
export const sandboxTmpDir = () => sandboxTmpDirs()[0]

/**
 * Every folder the hourly sweep cleans. Config sandboxTmpDir (a string or a list) replaces the default: /tmp/claude plus
 * /tmp/claude-<uid>, which is where Claude Code's own sandbox puts its temp (60k leaked entries on one machine); on Windows a claude folder in the OS temp dir.
 */
export function sandboxTmpDirs(): string[] {
  const c = config().sandboxTmpDir
  if (c) return Array.isArray(c) ? c : [c]
  if (process.platform === "win32") return [join(tmpdir(), "claude")]
  const uid = process.getuid?.()
  return uid === undefined ? ["/tmp/claude"] : ["/tmp/claude", `/tmp/claude-${uid}`]
}

/** Per-worktree scratch dir under the OS temp dir: empty gh and XDG config homes (no gh / wrangler login). */
export const scratchDir = (worktree: string) => join(tmpdir(), `dobby-builder-${basename(worktree)}`)

/**
 * The environment for a builder's `claude -p`: credentials dropped, gh and wrangler pointed at empty config dirs, git with no
 * credential helper, no askpass, no ssh. PATH, HOME, LANG, TMPDIR and claude's own login stay. Pure (the caller makes `scratch`).
 */
export function builderEnv(baseEnv: NodeJS.ProcessEnv, worktree: string, scratch = scratchDir(worktree)): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || DROP.has(k) || DROP_PREFIX.some((p) => k.startsWith(p))) continue
    if (SECRETISH.test(k) && !CLAUDE_AUTH.includes(k)) continue
    out[k] = v
  }
  const git: [string, string][] = [["credential.helper", ""], ["credential.https://github.com.helper", ""], ["core.sshCommand", "false"], ["core.askPass", "false"], ...NO_SIGNING, ...SAFE_GIT]
  return {
    ...out,
    // rtk logs its savings in its own data folder, which the sandbox can't write (audit 31 Oct: builder savings never showed in
    // `rtk gain`): log in scratch instead; mergeRtk copies the rows to the owner's rtk history after the run.
    RTK_DB_PATH: join(scratch, "rtk.db"),
    RTK_TEE_DIR: join(scratch, "rtk-tee"),
    GH_CONFIG_DIR: join(scratch, "gh"),
    XDG_CONFIG_HOME: join(scratch, "config"),
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS: "false",
    GIT_SSH_COMMAND: "false",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: String(git.length),
    ...Object.fromEntries(
      git.flatMap(([k, v], i) => [
        [`GIT_CONFIG_KEY_${i}`, k],
        [`GIT_CONFIG_VALUE_${i}`, v],
      ]),
    ),
  }
}

/**
 * npm, yarn and pnpm read ~/.npmrc, which the sandbox hides (yarn v1 dies with EPERM instead of skipping it): point their user config at
 * the project's own .npmrc when it has one, else an empty file in scratch. The caller makes that file (see isolation in lib.ts).
 */
export function npmConfigEnv(worktree: string, scratch = scratchDir(worktree)): NodeJS.ProcessEnv {
  const rc = existsSync(join(worktree, ".npmrc")) ? join(worktree, ".npmrc") : join(scratch, "npmrc")
  return { npm_config_userconfig: rc, NPM_CONFIG_USERCONFIG: rc }
}

/**
 * HOME for a sandboxed step is an empty folder in scratch, so a tool that reads a $HOME dotfile (~/.npmrc, ~/.netrc, ~/.pypirc, ~/.gitconfig...)
 * finds nothing instead of the sandbox's unreadable stand-in (EPERM). The real caches and toolchains stay where they are, named by the
 * variables each tool uses for them (they are the folders stepSettings makes writable). HOME itself is not in this env: the login shell must
 * load the owner's profile (~/.zshenv, ~/.cargo/env, mise, volta) with the real HOME, so stepHomeExport swaps it just before the command.
 * XDG_CACHE_HOME is not set: on macOS it would move yarn v1, pip and others off ~/Library/Caches (a cold cache, a full relink that trips
 * the sandbox's .idea/.vscode block). linkHomeCaches gives the scratch home the real cache roots instead.
 */
export function stepHomeEnv(home = homedir()): NodeJS.ProcessEnv {
  return {
    npm_config_cache: join(home, ".npm"),
    YARN_GLOBAL_FOLDER: join(home, ".yarn/berry"),
    BUN_INSTALL_CACHE_DIR: join(home, ".bun/install/cache"),
    CARGO_HOME: join(home, ".cargo"),
    RUSTUP_HOME: join(home, ".rustup"),
    GOPATH: join(home, "go"),
  }
}
/** The scratch home gets links to the real generic cache roots, so a tool that finds its cache from HOME finds the same one as outside. */
export function linkHomeCaches(scratchHome: string, home = homedir()) {
  for (const d of [".cache", "Library/Caches"]) {
    const at = join(scratchHome, d)
    if (!existsSync(join(home, d)) || lstatOk(at)) continue
    mkdirSync(dirname(at), { recursive: true })
    symlinkSync(join(home, d), at)
  }
}
const lstatOk = (p: string) => {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}
/** `cmd` behind a line that points HOME at the scratch home: it runs after the login shell has loaded the real profile. */
export function stepHomeExport(scratch: string, cmd: string): string {
  const h = `'${join(scratch, "home").replaceAll("'", "'\\''")}'`
  return `export HOME=${h} USERPROFILE=${h}; ${cmd}`
}

/**
 * Git settings for every git Dobby starts: no hooks and no fsmonitor command. A builder can write `.husky/*` or other hook files in its
 * worktree, and Dobby's own commit, rebase, worktree add and push run outside the sandbox with credentials (audit 24 Oct).
 */
/** Builders commit unsigned: the signing agent (1Password, Secretive, gpg pinentry) is unreachable in the sandbox, so a signed commit fails or hangs. GitHub signs the squash merge. */
const NO_SIGNING: [string, string][] = [
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
]
export const SAFE_GIT: [string, string][] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
]
/** `env` plus git `-c` pairs via GIT_CONFIG_COUNT, after any the environment already has. Unchanged when the first pair is already set. */
export function withGitConfig(env: NodeJS.ProcessEnv, pairs: [string, string][]): NodeJS.ProcessEnv {
  const n = Number(env.GIT_CONFIG_COUNT) || 0
  if (Array.from({ length: n }, (_, i) => env[`GIT_CONFIG_KEY_${i}`]).includes(pairs[0][0])) return env
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + pairs.length),
    ...Object.fromEntries(
      pairs.flatMap(([k, v], i) => [
        [`GIT_CONFIG_KEY_${n + i}`, k],
        [`GIT_CONFIG_VALUE_${n + i}`, v],
      ]),
    ),
  }
}

/** Package registries an install may reach from inside the sandbox; verify gets none. Extra hosts: config `installDomains`. */
export const INSTALL_DOMAINS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
]

/**
 * srt settings (@anthropic-ai/sandbox-runtime, the engine behind Claude Code's sandbox) for Dobby's own run of code an agent or a PR
 * wrote: install and verify. The builder's read rules; writes to the worktree, scratch, temp and the package caches; network only to
 * `domains` (plus localhost on macOS, for tests that start servers).
 */
export function stepSettings(worktree: string, domains: string[], scratch = scratchDir(worktree), home = homedir(), platform = process.platform, tmp?: string) {
  const s = sandboxSettings(worktree, scratch, platform, home)
  const caches = [".bun/install/cache", ".npm", ".cache", "Library/Caches", ".cargo/registry", "go/pkg/mod", ".node-gyp", ".yarn/berry/cache"].map((d) => join(home, d))
  return {
    filesystem: { ...s.filesystem, allowWrite: [worktree, scratch, tmpdir(), ...(tmp ? [tmp] : []), ...caches], denyWrite: settingsFiles(worktree) },
    network: { ...s.network, allowedDomains: domains, deniedDomains: [] as string[] },
  }
}

/**
 * What a builder's commands may read under the home folder (everything else there is denied): toolchains, package caches and the
 * login-shell profile files the step shell loads. Each name is relative to home. ~/.gitconfig and the ~/.config/git files git reads (config, ignore, attributes): builders keep their real HOME, so git reads
 * them on every command (commit identity; the XDG ones when XDG_CONFIG_HOME is unset); without them macOS answers EPERM and git stops. ~/.cargo and ~/.config/git are listed by subfolder/file, never whole: an allow
 * rule beats a deny rule inside it, so ~/.cargo/credentials.toml and ~/.config/git/credentials (git's credential-store) would stay readable.
 */
const HOME_READ_ALLOW = [
  ".cargo/bin",
  ".cargo/registry",
  ".cargo/git",
  ".cargo/env",
  ".cargo/config.toml",
  ".cargo/config",
  ".gitconfig",
  ".config/git/config",
  ".config/git/ignore",
  ".config/git/attributes",
  ".rustup",
  ".volta",
  ".nvm",
  ".fnm",
  ".asdf",
  ".mise",
  ".pyenv",
  ".rbenv",
  ".sdkman",
  ".deno",
  ".gem",
  ".gradle",
  ".m2",
  ".bun",
  ".npm",
  ".yarn",
  ".pnpm-store",
  ".node-gyp",
  ".cache",
  "Library/Caches",
  "Library/pnpm",
  "Library/Python",
  "go",
  ".local/bin",
  ".local/lib",
  ".local/pipx",
  ".local/share/pnpm",
  ".local/share/mise",
  ".local/share/fnm",
  ".local/share/uv",
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".profile",
  ".bash_profile",
  ".bash_login",
  ".bashrc",
  ".claude/shell-snapshots",
]
/** Denied explicitly under the home folder (they are not on the allow list; ~/.claude is denied beside its allowed shell-snapshots). */
const HOME_READ_DENY = [
  ".claude",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  ".config/gh",
  ".zsh_history",
  ".bash_history",
  ".local/share/fish/fish_history",
  ".python_history",
  ".node_repl_history",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Firefox",
  "Library/Application Support/Arc",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Safari",
  "Library/Keychains",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
  ".mozilla",
]

/** A linked worktree's shared git folder (<repo>/.git): git commit in the worktree reads its objects and config. "" for a plain checkout or a path that is no worktree. */
export function sharedGitDir(worktree: string): string {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(worktree, ".git"), "utf8"))
    if (!m) return ""
    const dir = resolve(worktree, m[1].trim()) // <repo>/.git/worktrees/<name>
    return basename(dirname(dir)) === "worktrees" ? dirname(dirname(dir)) : ""
  } catch {
    return ""
  }
}

/**
 * The files in the worktree that load as Claude Code settings or run as hooks. Builders load the project's settings (--setting-sources project),
 * so a hook written there would run outside the sandbox on the next round. Claude Code protects its own settings files too; this makes it
 * Dobby's own rule, for the builder and for install/verify steps alike.
 */
export const settingsFiles = (worktree: string) => [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks"].map((f) => join(worktree, f))

/** The `sandbox` block of the builder's settings (passed with --settings, so a repo's .claude/settings.json can't loosen it). */
export function sandboxSettings(worktree: string, scratch = scratchDir(worktree), platform = process.platform, home = homedir()) {
  return {
    enabled: true,
    failIfUnavailable: true, // a sandbox that can't start stops the run instead of running the builder unsandboxed
    allowUnsandboxedCommands: false, // no dangerouslyDisableSandbox retry; also makes the sandbox admin-required (repo settings can't widen it)
    autoAllowBashIfSandboxed: false, // the role allowlist + guard hook still decide which commands run
    filesystem: {
      // Writes: the worktree (cwd; git's shared .git of a linked worktree is allowed by Claude Code itself) + the per-user temp dir + scratch.
      allowWrite: [scratch],
      // Deny by default: the whole home folder, then an allow list (toolchains, caches, shell profile). Other repos' .env files, ~/.claude,
      // ~/.gnupg, ~/.kube, cloud logins, shell history and browser profiles are all inside it. The explicit denies repeat the ones that matter.
      denyRead: [
        home,
        "~/.config/dobby",
        ...(process.env.DOBBY_CONFIG ? [configDir()] : []),
        "~/.config/gh",
        "~/.ssh",
        "~/.aws",
        "~/.netrc",
        "~/.npmrc",
        "~/.git-credentials",
        "~/.docker",
        "~/.wrangler",
        "~/Library/Preferences/.wrangler",
        config().paths.data,
        ...HOME_READ_DENY.map((d) => join(home, d)),
      ],
      // The worktrees folder (~/.local/share/dobby/wt) stays readable, not just this worktree (narrower rule wins): bun install
      // walks up from its cwd and stops with CouldntReadCurrentDirectory when the parent is denied. The db and secrets sit outside wt/.
      // The repo's shared .git too: a linked worktree's git commit reads its objects there.
      allowRead: [dirname(worktree), ...HOME_READ_ALLOW.map((d) => join(home, d)), ...[sharedGitDir(worktree)].filter(Boolean)],
      denyWrite: settingsFiles(worktree), // see settingsFiles
    },
    network: {
      allowedDomains: [] as string[],
      strictAllowlist: true, // any host not listed is refused, never prompted
      // Tests reach local servers and DBs. macOS: lets commands listen on and connect to localhost ports (any local service, see NOTES).
      // Linux: a sandboxed command's localhost is private to it, so this has no effect there.
      ...(platform === "darwin" ? { allowLocalBinding: true } : {}),
    },
    credentials: { envVars: [...CLAUDE_AUTH, "ANTHROPIC_API_KEY", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"].map((name) => ({ name, mode: "deny" })) }, // the API key and telemetry nonce reach claude, not its commands
  }
}

/** Can Claude Code sandbox here? macOS always (Seatbelt); Linux/WSL2 with bubblewrap, socat and ripgrep on PATH; native Windows never. */
export function sandboxSupported(platform = process.platform, path = process.env.PATH ?? ""): boolean {
  if (platform === "darwin") return true
  if (platform !== "linux") return false
  const has = (bin: string) => path.split(delimiter).some((d) => d && existsSync(join(d, bin)))
  return has("bwrap") && has("socat") && has("rg")
}

/** The srt runner (@anthropic-ai/sandbox-runtime), found the way node finds it: under npx, bunx and pnpm dlx it is hoisted above ROOT, not in ROOT/node_modules/.bin. */
export function srtCli(from = import.meta.url): string {
  return join(dirname(createRequire(from).resolve("@anthropic-ai/sandbox-runtime/package.json")), "dist/cli.js")
}

let probeSettings: string | undefined
/**
 * The probe: the real sandbox runner (srt, the thing every sandboxed step and builder goes through) running `true`. A plain `bwrap ... true`
 * is not enough: Ubuntu's AppArmor profile bwrap-userns-restrict lets bwrap start (even with apparmor_restrict_unprivileged_userns=0) but
 * refuses the nested user namespace the runner's apply-seccomp makes, so only the runner shows it. It also reports a missing rg or socat.
 * Throws when the runner is not installed (the doctor "sandbox runner" row says that).
 */
export function srtProbe(): { file: string; args: string[] } {
  if (!probeSettings) {
    const dir = mkdtempSync(join(tmpdir(), "dobby-probe-"))
    process.once("exit", () => rmSync(dir, { recursive: true, force: true })) // one folder per process, gone when it ends
    probeSettings = join(dir, "srt.json")
    writeFileSync(probeSettings, JSON.stringify({ network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] } }))
  }
  return { file: process.execPath, args: [srtCli(), "-s", probeSettings, "true"] }
}

/** How to unblock bubblewrap when the OS refuses user namespaces. Both ways need admin rights. */
export const USERNS_FIX =
  "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (add it to /etc/sysctl.d/ to keep it). On Ubuntu 25.04 and later (26.04 too) that is not enough: also turn off Ubuntu's AppArmor profile bwrap-userns-restrict with sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/ && sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict (see Install on Linux: install-linux.md#install-the-sandbox)"

/** Output of a failed sandboxed command that means "the OS refused a user namespace" -> the fix, else "". */
export const userNsFix = (out: string): string =>
  /apply-seccomp|\/proc\/self\/(setgroups|uid_map)|setting up uid map|nested userns|unprivileged_userns|bwrap: .*(Permission denied|Operation not permitted)|unshare: .*(Operation not permitted|Permission denied)/i.test(
    out,
  )
    ? `The OS sandbox cannot start: this system blocks user namespaces for bubblewrap (Ubuntu 24.04+ AppArmor). Fix: ${USERNS_FIX}. Check with dobby doctor.`
    : ""

let bwrapProbe: boolean | undefined
/** Linux only: does the real sandbox runner start here? Ubuntu 24.04+ AppArmor blocks it for unprivileged users even when bubblewrap is installed. Cached. */
export function bwrapWorks(
  platform = process.platform,
  run = () => {
    try {
      const p = srtProbe()
      return spawnSync(p.file, p.args, { stdio: "ignore", timeout: 20_000 }).status === 0
    } catch {
      return false
    }
  },
): boolean {
  if (platform !== "linux") return true
  return (bwrapProbe ??= run())
}

/** The doctor row for the OS sandbox. `have`: bwrap, socat and rg found; `works`: the real runner probe passed. */
export function sandboxCheck(platform: string, have: { bwrap: boolean; socat: boolean; rg: boolean }, works: boolean): { ok: boolean; detail: string; fix?: string } {
  if (platform === "darwin") return { ok: true, detail: "macOS sandbox (builders run with limited files and network)" }
  if (platform !== "linux") return { ok: false, detail: "not available on native Windows: builders get the credential scrub only", fix: "run Dobby in WSL2" }
  const missing = [!have.bwrap && "bubblewrap", !have.socat && "socat", !have.rg && "ripgrep (rg)"].filter(Boolean)
  if (missing.length)
    return {
      ok: false,
      detail: `${missing.join(" and ")} not installed: builders get the credential scrub only`,
      fix: "sudo apt install bubblewrap socat ripgrep (Fedora: sudo dnf install bubblewrap socat ripgrep)",
    }
  if (!works) return { ok: false, detail: "bubblewrap is installed but blocked (Ubuntu 24.04+ AppArmor restricts user namespaces): builders get the credential scrub only", fix: USERNS_FIX }
  return { ok: true, detail: "bubblewrap (builders run with limited files and network)" }
}

/**
 * Which protection a role's run gets. `setting` = DOBBY_BUILDER_SANDBOX (on | off | env-only; default on); `roles` = the run kinds
 * it covers (DOBBY_SANDBOX_ROLES, comma list, default "build": checker, reviewer etc. opt in by adding their kind). `on` on a platform
 * without a sandbox falls back to env-only (the caller logs it).
 */
export function sandboxMode(kind: string, setting?: string, roles = "build", supported = sandboxSupported() && bwrapWorks()): SandboxMode {
  // Roles that read the open web (WebSearch, WebFetch, gh api) take in text an attacker can write: they always run with the credential scrub
  // and an empty gh config (env-only), unless the owner names them in DOBBY_SANDBOX_ROLES (full sandbox) or turns the setting off.
  if (
    WEB_KINDS.includes(kind) &&
    !roles
      .split(",")
      .map((r) => r.trim())
      .includes(kind)
  )
    return (setting ?? "").trim().toLowerCase() === "off" ? "off" : "env-only"
  // The conflict resolve and the device check read or run what a builder wrote in its worktree, with Dobby's own login. They are never unsealed:
  // not even DOBBY_BUILDER_SANDBOX=off gives them the GitHub token (env-only at least); naming them in DOBBY_SANDBOX_ROLES gives the full sandbox.
  if (
    SEALED_KINDS.includes(kind) &&
    !roles
      .split(",")
      .map((r) => r.trim())
      .includes(kind)
  )
    return "env-only"
  // verify-stress (the monthly verify-skill run) drives an app from the repo, and a custom role (role:<name>, src/custom-roles.ts) is the
  // owner's own prompt: both are sandboxed like a build whatever DOBBY_SANDBOX_ROLES says
  if (
    kind !== "verify-stress" &&
    !kind.startsWith("role:") &&
    !roles
      .split(",")
      .map((r) => r.trim())
      .includes(kind)
  )
    return "off"
  const s = (setting ?? "on").trim().toLowerCase()
  if (s === "off" || s === "env-only") return s
  return supported ? "on" : "env-only"
}

/**
 * Which guard (bin/guard-hook.mjs) a run gets. allowlist = every command must match the role's Bash list; denylist = only the deny rules
 * (push, deploy, network, secrets, paths) apply, because the OS sandbox already fences files and network. `setting` = config guardMode;
 * unset = denylist when the run is OS-sandboxed (mode "on"), allowlist otherwise (env-only, off).
 */
export const guardMode = (setting: "allowlist" | "denylist" | undefined, mode: SandboxMode): "allowlist" | "denylist" => setting ?? (mode === "on" ? "denylist" : "allowlist")

/** The owner's rtk history (rtk's own default path, or RTK_DB_PATH of Dobby's process). */
export const rtkHistory = (env = process.env, home = homedir(), platform = process.platform) =>
  env.RTK_DB_PATH || (platform === "darwin" ? join(home, "Library/Application Support/rtk/history.db") : join(env.XDG_DATA_HOME || join(home, ".local/share"), "rtk/history.db"))

/** Move a sandboxed run's rtk rows (scratch/rtk.db) into the owner's rtk history, so `rtk gain` counts builders too. Never throws. */
export function mergeRtk(scratch: string, to = rtkHistory()) {
  const from = join(scratch, "rtk.db")
  if (!existsSync(from) || !existsSync(to) || from === to) return 0
  try {
    const db = new Database(to, { timeout: 5000 })
    try {
      db.prepare("ATTACH DATABASE ? AS run").run(from)
      const cols = "timestamp, original_cmd, rtk_cmd, input_tokens, output_tokens, saved_tokens, savings_pct, exec_time_ms, project_path"
      const n = db.prepare(`INSERT INTO commands (${cols}) SELECT ${cols} FROM run.commands`).run().changes
      db.prepare("DETACH DATABASE run").run()
      rmSync(from, { force: true })
      return n
    } finally {
      db.close()
    }
  } catch {
    return 0
  } // a schema change in rtk or a locked db only loses the stats, never the run
}

/**
 * The sandbox setting for a custom role (kind role:<name>) that pins an emulator (ANDROID_SERIAL): env-only, like the device check, because
 * the OS sandbox hides the Android SDK, ~/.android and ~/.maestro and (Linux) gives a private localhost, so adb and maestro cannot work in it.
 * `off` stays off. Other runs keep `setting`.
 */
export const deviceRoleSetting = (kind: string, pins: Record<string, string> | undefined, setting?: string): string | undefined =>
  kind.startsWith("role:") && pins?.ANDROID_SERIAL ? ((setting ?? "").trim().toLowerCase() === "off" ? "off" : "env-only") : setting
