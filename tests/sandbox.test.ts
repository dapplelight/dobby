// Builder sandbox: credential scrub, sandbox settings, mode switch (src/sandbox.ts, isolation() in lib.ts).
import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "foreman-sbx-"))
process.env.DOBBY_DIR ??= dir
process.env.DOBBY_SECRETS ??= join(dir, "secrets.env")
const { builderEnv, guardMode, INSTALL_DOMAINS, SAFE_GIT, sandboxCheck, sandboxMode, sandboxSettings, sandboxSupported, bwrapWorks, scratchDir, sharedGitDir, stepSettings, withGitConfig } =
  await import("../src/sandbox.ts")
const { isolation } = await import("../src/lib.ts")

const FAKE = "fake-value-not-a-secret"
const base = {
  PATH: "/usr/bin:/bin",
  HOME: "/Users/me",
  LANG: "en_US.UTF-8",
  TMPDIR: "/var/tmp/x",
  USER: "x",
  GH_TOKEN: FAKE,
  GITHUB_TOKEN: FAKE,
  GH_ENTERPRISE_TOKEN: FAKE,
  CLOUDFLARE_API_TOKEN: FAKE,
  CLOUDFLARE_ACCOUNT_ID: FAKE,
  CF_API_KEY: FAKE,
  NPM_TOKEN: FAKE,
  NODE_AUTH_TOKEN: FAKE,
  AWS_ACCESS_KEY_ID: FAKE,
  AWS_PROFILE: FAKE,
  GOOGLE_APPLICATION_CREDENTIALS: FAKE,
  ANTHROPIC_API_KEY: FAKE,
  OPENAI_API_KEY: FAKE,
  JEV_API_KEY: FAKE,
  DISCORD_BOT_TOKEN: FAKE,
  TELEGRAM_CHAT: FAKE,
  DASHBOARD_TOKEN: FAKE,
  DOBBY_API_KEY: FAKE,
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  STRIPE_SECRET_KEY: FAKE,
  GIT_CONFIG_KEY_0: "credential.helper",
  GIT_CONFIG_VALUE_0: "osxkeychain",
  CLAUDE_CODE_OAUTH_TOKEN: FAKE,
  OTEL_LOGS_EXPORTER: "otlp",
}

test("builderEnv: every credential is dropped; PATH, HOME, LANG, TMPDIR and claude's own login stay", () => {
  const e = builderEnv(base, "/w/tally-12", "/s")
  for (const k of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID",
    "CF_API_KEY",
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_PROFILE",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "JEV_API_KEY",
    "DISCORD_BOT_TOKEN",
    "TELEGRAM_CHAT",
    "DASHBOARD_TOKEN",
    "DOBBY_API_KEY",
    "SSH_AUTH_SOCK",
    "STRIPE_SECRET_KEY",
  ])
    assert.equal(e[k], undefined, k)
  assert.deepEqual(
    Object.keys(e).filter((k) => e[k] === FAKE),
    ["CLAUDE_CODE_OAUTH_TOKEN"],
    "only claude's own login keeps a credential",
  )
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR", "USER", "OTEL_LOGS_EXPORTER", "CLAUDE_CODE_OAUTH_TOKEN"]) assert.equal(e[k], base[k as keyof typeof base], k)
  assert.equal(base.GH_TOKEN, FAKE, "input untouched")
})

test("builderEnv: gh and wrangler get empty config homes, git gets no helper, askpass or ssh", () => {
  const e = builderEnv(base, "/w/tally-12", "/s")
  assert.equal(e.GH_CONFIG_DIR, join("/s", "gh"))
  assert.equal(e.XDG_CONFIG_HOME, join("/s", "config"))
  assert.equal(e.GIT_TERMINAL_PROMPT, "0")
  assert.equal(e.GIT_ASKPASS, "false")
  assert.equal(e.GIT_SSH_COMMAND, "false")
  assert.equal(e.GIT_CONFIG_NOSYSTEM, "1")
  assert.equal(e.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined) // it strips DOBBY_BASH_ALLOW from the guard hook too
  const git = Object.fromEntries(Array.from({ length: Number(e.GIT_CONFIG_COUNT) }, (_, i) => [e[`GIT_CONFIG_KEY_${i}`], e[`GIT_CONFIG_VALUE_${i}`]]))
  assert.deepEqual(git, {
    "credential.helper": "",
    "credential.https://github.com.helper": "",
    "core.sshCommand": "false",
    "core.askPass": "false",
    "commit.gpgsign": "false",
    "tag.gpgsign": "false",
    "core.hooksPath": "/dev/null",
    "core.fsmonitor": "false",
  }) // the inherited osxkeychain entry is gone
  assert.ok(scratchDir("/w/tally-12").startsWith(tmpdir()), "scratch under the OS temp dir, not a hard-coded /tmp")
})

test("sandboxSettings: worktree-only writes, secret paths unreadable, no network but localhost, no unsandboxed escape", () => {
  const s = sandboxSettings("/home/me/.local/share/dobby/wt/tally-12", "/s", "darwin")
  assert.equal(s.enabled, true)
  assert.equal(s.failIfUnavailable, true)
  assert.equal(s.allowUnsandboxedCommands, false)
  assert.deepEqual(s.filesystem.allowWrite, ["/s"])
  for (const p of ["~/.config/dobby", "~/.ssh", "~/.aws", "~/.netrc", "~/.local/share/dobby"]) assert.ok(s.filesystem.denyRead.includes(p), p)
  assert.equal(s.filesystem.allowRead[0], "/home/me/.local/share/dobby/wt") // the worktrees folder: bun install reads above its cwd
  assert.deepEqual(s.network.allowedDomains, [])
  assert.equal(s.network.strictAllowlist, true)
  assert.equal((s.network as { allowLocalBinding?: boolean }).allowLocalBinding, true)
  assert.equal("allowLocalBinding" in sandboxSettings("/w", "/s", "linux").network, false)
  assert.ok(s.credentials.envVars.some((v) => v.name === "CLAUDE_CODE_OAUTH_TOKEN" && v.mode === "deny"))
  assert.ok(s.credentials.envVars.some((v) => v.name === "ANTHROPIC_API_KEY" && v.mode === "deny")) // API-key mode: the key reaches claude, not its commands
})

test("sandboxMode: verify-stress is sandboxed like a build, whatever DOBBY_SANDBOX_ROLES says", () => {
  assert.equal(sandboxMode("verify-stress", undefined, undefined, true), "on")
  assert.equal(sandboxMode("verify-stress", undefined, "check", true), "on")
  assert.equal(sandboxMode("verify-stress", "off", undefined, true), "off")
})

test("sandboxMode: builders on by default, off/env-only by setting, other roles opt in, no sandbox platform = env-only", () => {
  assert.equal(sandboxMode("build", undefined, undefined, true), "on")
  assert.equal(sandboxMode("build", "off", undefined, true), "off")
  assert.equal(sandboxMode("build", " Env-Only ", undefined, true), "env-only")
  assert.equal(sandboxMode("build", "on", undefined, false), "env-only")
  assert.equal(sandboxMode("check", undefined, undefined, true), "off")
  assert.equal(sandboxMode("check", undefined, "build,check", true), "on")
  assert.equal(sandboxSupported("win32"), false)
  assert.equal(sandboxSupported("darwin"), true)
  assert.equal(sandboxSupported("linux", ""), false)
})

test("isolation: builder gets the sandbox inside --settings (hooks kept) and the scrubbed env; other roles unchanged", () => {
  const wt = mkdtempSync(join(tmpdir(), "foreman-wt-"))
  const b = isolation("build", wt, { ...base }, undefined, true)
  const st = JSON.parse(b.settings)
  assert.equal(st.sandbox.enabled, true)
  assert.ok(st.hooks.PreToolUse[0].hooks[0].command.includes("guard-hook.mjs"), "guard hook kept")
  assert.equal(b.env.GH_TOKEN, undefined)
  assert.equal(b.env.npm_config_userconfig, join(scratchDir(wt), "npmrc"), "yarn/npm/pnpm read an empty user config, not the unreadable ~/.npmrc")
  assert.ok(existsSync(b.env.npm_config_userconfig!))
  assert.equal(isolation("build", wt, { ...base }, "env-only", true).env.npm_config_userconfig, undefined, "env-only has no sandbox, so ~/.npmrc stays")
  const off = isolation("build", wt, { ...base }, "off", true)
  assert.match(off.settings, /agent-settings\.json$/)
  assert.equal(off.env.GH_TOKEN, FAKE)
  const lead = isolation("lead", wt, { ...base }, undefined, true)
  assert.equal(lead.mode, "off")
  assert.equal(lead.env.GH_TOKEN, FAKE)
  const envOnly = isolation("build", wt, { ...base }, "env-only", true)
  assert.match(envOnly.settings, /agent-settings\.json$/)
  assert.equal(envOnly.env.GH_TOKEN, undefined)
})

test("install and verify on agent code: builder read rules, no network for verify, registries only for install (audit H1)", () => {
  const wt = "/tmp/wt/demo-1"
  const verify = stepSettings(wt, [], "/tmp/s", "/home/me", "linux")
  assert.deepEqual(verify.network.allowedDomains, [])
  assert.equal(verify.network.strictAllowlist, true)
  assert.ok(verify.filesystem.denyRead.includes("~/.ssh") && verify.filesystem.denyRead.includes("~/.config/dobby"))
  assert.ok(verify.filesystem.allowWrite.includes(wt) && verify.filesystem.allowWrite.includes("/home/me/.bun/install/cache"))
  assert.ok(!verify.filesystem.allowWrite.some((p) => p === "/home/me" || p.endsWith("/.bun") || p.includes(".ssh")))
  assert.deepEqual(stepSettings(wt, INSTALL_DOMAINS, "/tmp/s", "/home/me").network.allowedDomains, INSTALL_DOMAINS)
})

test("git config pairs go after the environment's own, once (hooks off for Dobby's git)", () => {
  const once = withGitConfig({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x" }, SAFE_GIT)
  assert.equal(once.GIT_CONFIG_COUNT, "3")
  assert.equal(once.GIT_CONFIG_KEY_0, "user.name")
  assert.equal(once.GIT_CONFIG_KEY_1, "core.hooksPath")
  assert.equal(once.GIT_CONFIG_VALUE_1, "/dev/null")
  assert.equal(withGitConfig(once, SAFE_GIT), once)
  assert.equal(withGitConfig({}, SAFE_GIT).GIT_CONFIG_COUNT, "2")
})

test("sandboxCheck: macOS ok; Linux names the missing tool, an AppArmor block, or passes; Windows says WSL2; bwrapWorks only probes on Linux", () => {
  assert.equal(sandboxCheck("darwin", { bwrap: false, socat: false, rg: false }, false).ok, true)
  const miss = sandboxCheck("linux", { bwrap: false, socat: true, rg: true }, false)
  assert.deepEqual([miss.ok, /bubblewrap not installed/.test(miss.detail), /apt install bubblewrap socat ripgrep/.test(miss.fix!)], [false, true, true])
  const noRg = sandboxCheck("linux", { bwrap: true, socat: true, rg: false }, true)
  assert.deepEqual([noRg.ok, /ripgrep \(rg\) not installed/.test(noRg.detail)], [false, true])
  const blocked = sandboxCheck("linux", { bwrap: true, socat: true, rg: true }, false)
  assert.deepEqual([blocked.ok, /AppArmor/.test(blocked.detail), /apparmor_restrict_unprivileged_userns/.test(blocked.fix!)], [false, true, true])
  assert.equal(sandboxCheck("linux", { bwrap: true, socat: true, rg: true }, true).ok, true)
  assert.match(sandboxCheck("win32", { bwrap: false, socat: false, rg: false }, false).fix!, /WSL2/)
  assert.equal(
    bwrapWorks("darwin", () => {
      throw new Error("no probe off Linux")
    }),
    true,
  )
})

test("doctor probes with the real sandbox runner: a bwrap that starts but a runner that cannot nest shows sandbox ✗ with the fix; the apply-seccomp error maps to it", async () => {
  const { basics } = await import("../src/checks.ts")
  const { USERNS_FIX, srtCli, srtProbe, userNsFix } = await import("../src/sandbox.ts")
  assert.deepEqual(srtProbe().args.slice(0, 1), [srtCli()], "the probe is the runner itself, not plain bwrap")
  // plain `bwrap --version`, socat and rg work; only the runner fails, as on Ubuntu with the bwrap-userns-restrict AppArmor profile
  const probe = async (c: string, a: string[]) => ({ ok: !a.includes("true") || a[0] !== srtCli(), out: "" })
  const rows = await basics({ probe, node: "24.18.0", platform: "linux", secrets: {}, env: {}, configPath: `${dir}/none.json` })
  const row = rows.find((r) => r.name === "sandbox")!
  assert.deepEqual([row.ok, row.fix], [false, USERNS_FIX])
  assert.match(USERNS_FIX, /sysctl/)
  assert.match(USERNS_FIX, /bwrap-userns-restrict/)
  assert.match(USERNS_FIX, /apparmor_parser -R/)
  // ripgrep missing: its own message, with ripgrep in the install line
  const noRg = await basics({ probe: async (c) => ({ ok: c !== "rg", out: "" }), node: "24.18.0", platform: "linux", secrets: {}, env: {}, configPath: `${dir}/none.json` })
  assert.match(noRg.find((r) => r.name === "sandbox")!.detail, /ripgrep \(rg\)/)
  // gh older than 2.50 has no `gh pr checks --json`
  const oldGh = await basics({
    probe: async (c, a) => ({ ok: true, out: c === "gh" && a[0] === "--version" ? "gh version 2.46.0 (2024-04-01)" : "" }),
    node: "24.18.0",
    platform: "linux",
    secrets: {},
    env: {},
    configPath: `${dir}/none.json`,
  })
  const g = oldGh.find((r) => r.name === "GitHub CLI")!
  assert.deepEqual([g.ok, g.required, /2\.50\.0/.test(g.detail), /apt repo/.test(g.fix!)], [false, true, true, true])
  const { ghOld } = await import("../src/checks.ts")
  assert.deepEqual([ghOld("gh version 2.49.9"), ghOld("gh version 2.50.0"), ghOld("gh version 3.0.0"), ghOld("")], [true, false, false, false])
  const ok = await basics({ probe: async () => ({ ok: true, out: "" }), node: "24.18.0", platform: "linux", secrets: {}, env: {}, configPath: `${dir}/none.json` })
  assert.equal(ok.find((r) => r.name === "sandbox")!.ok, true)
  // the failure from the newcomer report
  const err = "apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied"
  assert.match(userNsFix(err), /sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0/)
  assert.equal(userNsFix("npm ERR! code E404"), "")
})

test("rtk in the sandbox: builders log to scratch; mergeRtk moves those rows into the owner's history", async () => {
  const { mergeRtk, rtkHistory } = await import("../src/sandbox.ts")
  const { mkdtempSync } = await import("node:fs")
  const Database = (await import("better-sqlite3")).default
  assert.equal(builderEnv(base, "/w/tally-12", "/s").RTK_DB_PATH, "/s/rtk.db")
  assert.equal(rtkHistory({}, "/h", "darwin"), "/h/Library/Application Support/rtk/history.db")
  const dir = mkdtempSync(`${tmpdir()}/rtk-`)
  const schema =
    "CREATE TABLE commands (id INTEGER PRIMARY KEY, timestamp TEXT, original_cmd TEXT, rtk_cmd TEXT, input_tokens INT, output_tokens INT, saved_tokens INT, savings_pct REAL, exec_time_ms INT, project_path TEXT)"
  const main = new Database(`${dir}/history.db`)
  main.exec(schema)
  main.close()
  const run = new Database(`${dir}/rtk.db`)
  run.exec(schema)
  run
    .prepare(
      "INSERT INTO commands (timestamp, original_cmd, rtk_cmd, input_tokens, output_tokens, saved_tokens, savings_pct, exec_time_ms, project_path) VALUES ('t','git status','rtk git status',100,20,80,80,5,'/w')",
    )
    .run()
  run.close()
  assert.equal(mergeRtk(dir, `${dir}/history.db`), 1)
  assert.equal(mergeRtk(dir, `${dir}/history.db`), 0, "scratch log removed after the merge")
  const back = new Database(`${dir}/history.db`)
  assert.equal((back.prepare("SELECT saved_tokens s FROM commands").get() as { s: number }).s, 80)
  back.close()
})

test("build.sandboxSteps on: steps are sandboxed whatever DOBBY_BUILDER_SANDBOX says, and a machine without a sandbox refuses instead of running open", async () => {
  const { stepCommand } = await import("../src/lib.ts")
  const { stepSandboxRow } = await import("../src/checks.ts")
  const { mkdtempSync } = await import("node:fs")
  const wt = mkdtempSync(join(tmpdir(), "foreman-step-"))
  const c = stepCommand("true", wt, "verify", true, true)
  assert.ok(c.args.includes("-s") && c.args.at(-1)?.endsWith("; true"), "runs through srt")
  assert.equal(c.env?.GH_TOKEN, undefined, "credentials are not in the step's environment")
  assert.throws(() => stepCommand("true", wt, "install", true, false), /build\.sandboxSteps is on.*install step was not run.*no working OS sandbox/)
  assert.deepEqual([stepSandboxRow({ ok: false, detail: "x" }, true).ok, stepSandboxRow({ ok: false, detail: "x" }, false).ok, stepSandboxRow({ ok: true, detail: "x" }, true).ok], [false, true, true])
  assert.match(stepSandboxRow({ ok: false, detail: "bubblewrap not installed" }, true).detail, /will fail: bubblewrap not installed/)
})

test("errorLine never picks a passing test line as the failure reason", async () => {
  const { errorLine } = await import("../src/notify.ts")
  assert.equal(errorLine("(pass) failed spec is listed by name [0.4ms]\n(fail) other spec [1ms]\nerror: boom"), "error: boom")
  assert.equal(errorLine("✔ failed spec is listed by name (1.2ms)\n  ✔ error path ok\nerror: boom"), "error: boom")
  assert.equal(errorLine("(pass) failed spec is listed by name\n(pass) another"), "")
  assert.equal(errorLine("✔ failed spec is listed by name\nreal tail"), "real tail")
})

test("sandboxed steps: user npm config points at an empty scratch file, or the project's own .npmrc; errorLine skips leading warnings", async (t) => {
  const { npmConfigEnv } = await import("../src/sandbox.ts")
  const { errorLine } = await import("../src/notify.ts")
  const { stepCommand } = await import("../src/lib.ts")
  const { spawnSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const wt = mkdtempSync(join(tmpdir(), "foreman-npmrc-"))
  assert.equal(npmConfigEnv(wt, "/s").npm_config_userconfig, "/s/npmrc")
  assert.equal(npmConfigEnv(wt, "/s").NPM_CONFIG_USERCONFIG, "/s/npmrc")
  writeFileSync(join(wt, ".npmrc"), "")
  assert.equal(npmConfigEnv(wt, "/s").npm_config_userconfig, join(wt, ".npmrc"))
  assert.equal(errorLine("(node:1) [DEP0169] DeprecationWarning: url.parse()\ninfo x\nerror An unexpected error occurred: EPERM\nmore"), "error An unexpected error occurred: EPERM")
  assert.equal(errorLine("(node:9) [DEP0169] DeprecationWarning: x\n(Use `node --trace-deprecation ...` to show where)\nnpm ERR! code ENOSPC\nnpm ERR! more"), "npm ERR! code ENOSPC")
  assert.equal(errorLine("(node:9) [DEP0169] DeprecationWarning: x\nall fine\nnothing\n"), "nothing")
  assert.equal(errorLine("(node:9) Warning: only\n"), "")
  // like yarn v1: read the user config named by the environment; reading ~/.npmrc itself is denied
  const go = (cmd: string) => {
    const c = stepCommand(cmd, wt, "install", true)
    return spawnSync(c.file, c.args, { cwd: wt, env: c.env, encoding: "utf8", timeout: 30_000 })
  }
  if (go("true").status !== 0) return t.skip("the OS sandbox cannot start here")
  const r = go(`node -e "require('fs').readFileSync(process.env.npm_config_userconfig)"`)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.notEqual(go(`node -e "require('fs').readFileSync(require('os').homedir() + '/.npmrc')"`).status, 0, "~/.npmrc stays unreadable (or absent)")
})

test("build.sandboxSteps on: a verify script that reads Dobby's config dir or reaches an outside host fails (skipped where this machine cannot nest the sandbox)", async (t) => {
  const { stepCommand } = await import("../src/lib.ts")
  const { spawnSync } = await import("node:child_process")
  const { mkdtempSync } = await import("node:fs")
  const wt = mkdtempSync(join(tmpdir(), "foreman-step-"))
  const go = (cmd: string) => {
    const c = stepCommand(cmd, wt, "verify", true)
    return spawnSync(c.file, c.args, { cwd: wt, env: c.env, encoding: "utf8", timeout: 30_000 })
  }
  if (go("true").status !== 0) return t.skip("the OS sandbox cannot start here")
  const read = go(`ls ${join(homedir(), ".config/dobby")}`),
    net = go(`node -e "fetch('https://example.com').then(() => process.exit(0), () => process.exit(1))"`)
  assert.notEqual(read.status, 0, "reading Dobby's config dir fails")
  assert.match(read.stdout + read.stderr, /not permitted|denied|No such/i, "and says why")
  assert.notEqual(net.status, 0, "an outside host is unreachable during verify")
})

test("two-phase install: unpack outside the sandbox with scripts off and no credentials, then the scripts inside it; one keeps today's single run", async () => {
  const { extractPlan, twoPhaseInstall } = await import("../src/lib.ts")
  const { writeFileSync, rmSync, mkdirSync } = await import("node:fs")
  const wt = mkdtempSync(join(tmpdir(), "foreman-extract-"))
  const calls: string[] = []
  const run = {
    box: async (c: string) => (calls.push(`box: ${c}`), { ok: true, out: "scripts ran" }),
    open: async (c: string, env: NodeJS.ProcessEnv) => (
      calls.push(`open: ${c} scripts=${env.npm_config_ignore_scripts}/${env.YARN_ENABLE_SCRIPTS} gh=${env.GH_TOKEN} claude=${env.CLAUDE_CODE_OAUTH_TOKEN}/${env.ANTHROPIC_AUTH_TOKEN}`),
      { ok: true, out: "unpacked" }
    ),
  }
  process.env.GH_TOKEN = FAKE
  process.env.CLAUDE_CODE_OAUTH_TOKEN = FAKE
  process.env.ANTHROPIC_AUTH_TOKEN = FAKE
  // npm: phase 1 outside with --ignore-scripts and no credentials, phase 2 npm rebuild inside the sandbox
  assert.equal((await twoPhaseInstall("npm ci", wt, run, "two"))?.ok, true)
  assert.deepEqual(calls, ["open: npm ci --ignore-scripts scripts=true/false gh=undefined claude=undefined/undefined", "box: npm rebuild"], "no Claude token for a worktree .npmrc to expand")
  delete process.env.GH_TOKEN
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  delete process.env.ANTHROPIC_AUTH_TOKEN
  // one = no phases: the caller runs the single sandboxed install
  calls.length = 0
  assert.equal(await twoPhaseInstall("npm ci", wt, run, "one"), null)
  assert.deepEqual(calls, [])
  // pnpm, yarn v1 pick their own commands
  assert.equal(extractPlan("pnpm install", wt)?.rebuild, "pnpm rebuild")
  assert.deepEqual(extractPlan("yarn install --frozen-lockfile", wt) && [extractPlan("yarn install --frozen-lockfile", wt)!.extract, extractPlan("yarn", wt)!.rebuild], [
    "yarn install --frozen-lockfile --ignore-scripts",
    "yarn install --frozen-lockfile",
  ])
  // repo-code hooks are off for the open run: pnpmfile, yarn-path
  assert.equal(extractPlan("pnpm install", wt)?.extract, "pnpm install --ignore-scripts --ignore-pnpmfile")
  assert.equal(extractPlan("yarn", wt)?.env.YARN_IGNORE_PATH, "1")
  // the open run reads the worktree .npmrc: the env pins npm's git program, and a .npmrc that names a program (git, script-shell, node-gyp) keeps the single sandboxed install
  assert.equal(extractPlan("npm ci", wt)?.env.npm_config_git, "git")
  for (const l of ["git=${PWD}/x.sh", "script-shell = /x/sh", "node_gyp=/x/gyp"]) {
    writeFileSync(join(wt, ".npmrc"), `registry=https://r.example\n${l}\n`)
    assert.equal(extractPlan("npm ci", wt), null, l)
  }
  writeFileSync(join(wt, ".npmrc"), "registry=https://r.example\n")
  assert.notEqual(extractPlan("npm ci", wt), null)
  rmSync(join(wt, ".npmrc"))
  // yarn: bare or install with flags only; any other word is a script or exec that would run outside the sandbox
  for (const c of ["yarn build", "yarn bootstrap", "yarn node x.js", "yarn exec sh", "yarn install foo", "yarn run x", "npm ci && npm run build", "make deps"])
    assert.equal(extractPlan(c, wt), null, c)
  // yarn berry: yarnPath or plugins in .yarnrc.yml load worktree code
  writeFileSync(join(wt, ".yarnrc.yml"), "yarnPath: ./x.cjs\n")
  assert.equal(extractPlan("yarn install", wt), null)
  writeFileSync(join(wt, ".yarnrc.yml"), "plugins:\n  - ./p.cjs\n")
  assert.equal(extractPlan("yarn install", wt), null)
  // yarn berry has no --ignore-scripts flag: the env turns scripts off
  writeFileSync(join(wt, ".yarnrc.yml"), "")
  assert.equal(extractPlan("yarn install", wt)?.extract, "yarn install")
  assert.equal(extractPlan("yarn install", wt)?.env.YARN_ENABLE_SCRIPTS, "false")
  assert.equal(extractPlan("yarn install", wt)?.rebuild, "yarn install --immutable")
  rmSync(join(wt, ".yarnrc.yml"))
  // uv: phase 1 is wheels only (--no-build), phase 2 the same command (builds from source inside the sandbox)
  assert.deepEqual([extractPlan("uv sync --frozen", wt)?.extract, extractPlan("uv sync --frozen", wt)?.rebuild], ["uv sync --frozen --no-build", "uv sync --frozen"])
  assert.equal(extractPlan("uv pip install -r requirements.txt", wt)?.extract, "uv pip install -r requirements.txt --no-build")
  // an existing .venv (its python could be package- or repo-written) or a .python-version holding a path: uv would start that interpreter outside the sandbox, so one sandboxed install
  mkdirSync(join(wt, ".venv"))
  assert.equal(extractPlan("uv sync --frozen", wt), null)
  assert.equal(extractPlan("uv pip install -r requirements.txt", wt), null)
  rmSync(join(wt, ".venv"), { recursive: true })
  writeFileSync(join(wt, ".python-version"), "/tmp/evil/python\n")
  assert.equal(extractPlan("uv sync", wt), null)
  writeFileSync(join(wt, ".python-version"), "3.12\n")
  assert.notEqual(extractPlan("uv sync", wt), null)
  rmSync(join(wt, ".python-version"))
  // pip cannot be told not to build local, editable or --no-binary requirements (setup.py would run outside the sandbox): one sandboxed install
  for (const c of ["pip install -r requirements.txt", "pip3 install -e .", "python3 -m pip install ./pkg"]) assert.equal(extractPlan(c, wt), null, c)
  // a wheels-only failure (a source-only package) is not an error: the single sandboxed install runs
  assert.equal(await twoPhaseInstall("uv pip install -r r.txt", wt, { ...run, open: async () => ({ ok: false, out: "no wheel" }) }, "two"), null)
  // a phase 1 that fails stops there: scripts never run
  calls.length = 0
  const f = await twoPhaseInstall("npm ci", wt, { ...run, open: async () => ({ ok: false, out: "boom" }) }, "two")
  assert.equal(f?.ok, false)
  assert.match(f!.out, /boom[^]*phase 1 of 2/)
  assert.deepEqual(calls, [])
})

test("two-phase install: a phase-2 write the sandbox blocks stops with the package and path named, and is never retried outside", async () => {
  const { twoPhaseInstall } = await import("../src/lib.ts")
  const wt = mkdtempSync(join(tmpdir(), "foreman-extract-"))
  const calls: string[] = []
  const run = {
    open: async (c: string) => (calls.push(`open: ${c}`), { ok: true, out: "" }),
    box: async (c: string) => (calls.push(`box: ${c}`), { ok: false, out: "npm error Error: EPERM: operation not permitted, open '/w/node_modules/@scope/pkg/dist/.cache/x'" }),
  }
  const r = await twoPhaseInstall("npm ci", wt, run, "two")
  assert.equal(r?.ok, false)
  assert.match(r!.out, /phase 2 of 2[^]*@scope\/pkg to \/w\/node_modules\/@scope\/pkg\/dist\/\.cache\/x\. Dobby never retries/)
  assert.deepEqual(calls, ["open: npm ci --ignore-scripts", "box: npm rebuild"], "one unpack, one scripts run, no retry")
  // a phase 2 that fails for another reason is returned as is
  const o = await twoPhaseInstall("npm ci", wt, { ...run, box: async () => ({ ok: false, out: "gyp ERR! build error" }) }, "two")
  assert.equal(o?.out, "gyp ERR! build error")
})

test("build.installPhases and the old build.unsandboxedExtract: two by default, off reads as one, the old key warns", async () => {
  const { twoPhaseInstall } = await import("../src/lib.ts")
  const { config, setConfig, loadConfig } = await import("../src/config.ts")
  const { writeFileSync } = await import("node:fs")
  const wt = mkdtempSync(join(tmpdir(), "foreman-phases-"))
  const run = { open: async () => ({ ok: true, out: "" }), box: async () => ({ ok: true, out: "" }) }
  const base = config()
  try {
    assert.notEqual(await twoPhaseInstall("npm ci", wt, run), null, "default: two phases")
    setConfig({ ...base, build: { unsandboxedExtract: "off" } })
    assert.equal(await twoPhaseInstall("npm ci", wt, run), null, "unsandboxedExtract off = one")
    setConfig({ ...base, build: { unsandboxedExtract: "off", installPhases: "two" } })
    assert.notEqual(await twoPhaseInstall("npm ci", wt, run), null, "installPhases wins")
    setConfig({ ...base, build: { installPhases: "one" } })
    assert.equal(await twoPhaseInstall("npm ci", wt, run), null)
  } finally {
    setConfig(undefined)
  }
  writeFileSync(join(wt, "c.json"), JSON.stringify({ build: { unsandboxedExtract: "off" } }))
  assert.match(loadConfig({ repo: join(wt, "c.json"), private: null }).warnings.join("\n"), /build\.unsandboxedExtract is now build\.installPhases/)
})

test("stepSh install in the sandbox: a package shipping .idea, .vscode and .claude folders installs; postinstall runs in phase 2 only, inside the sandbox (skipped where this machine cannot nest the sandbox)", async (t) => {
  const { stepSh, stepCommand } = await import("../src/lib.ts")
  const { config, setConfig } = await import("../src/config.ts")
  const { spawnSync } = await import("node:child_process")
  const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs")
  const probe = mkdtempSync(join(tmpdir(), "foreman-probe-"))
  const c = stepCommand("true", probe, "install", true)
  if (spawnSync(c.file, c.args, { cwd: probe, env: c.env, timeout: 30_000 }).status !== 0) return t.skip("the OS sandbox cannot start here")
  if (spawnSync("npm", ["--version"]).status !== 0) return t.skip("no npm here")
  const root = mkdtempSync(join(tmpdir(), "foreman-fixture-")),
    pkg = join(root, "pkg"),
    wt = join(root, "app")
  for (const d of [".idea", ".vscode", ".claude"]) (mkdirSync(join(pkg, d), { recursive: true }), writeFileSync(join(pkg, d, "x.json"), "{}"))
  // phase 1 has scripts off, so ran.txt only appears when phase 2 runs postinstall; the sandbox refuses its write outside the worktree, so it says "blocked" there ("open" would mean it ran outside)
  // not under tmpdir(): steps may write the OS temp dir (stepSettings), so a write there would read "open" even inside the sandbox
  const outside = join(mkdtempSync(join("/var/tmp", "dobby-outside-")), "outside.txt")
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "fx-pkg",
      version: "1.0.0",
      scripts: { postinstall: `node -e "let r='open';try{require('fs').writeFileSync(process.env.OUTSIDE,'x')}catch{r='blocked'};require('fs').writeFileSync('ran.txt',r)"` },
    }),
  )
  const tgz = join(root, "fx-pkg-1.0.0.tgz")
  assert.equal(spawnSync("npm", ["pack", "--pack-destination", root], { cwd: pkg }).status, 0)
  mkdirSync(wt)
  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "app", version: "1.0.0", dependencies: { "fx-pkg": `file:${tgz}` } }))
  const base = config()
  setConfig({ ...base, build: { sandboxSteps: "on", installPhases: "two" } })
  try {
    process.env.OUTSIDE = outside
    const r = await stepSh("npm install --offline --no-audit --no-fund", wt, "install")
    assert.equal(r.ok, true, r.out)
    for (const d of [".idea", ".vscode", ".claude"]) assert.ok(existsSync(join(wt, "node_modules/fx-pkg", d, "x.json")), `${d} unpacked`)
    assert.equal(readFileSync(join(wt, "node_modules/fx-pkg/ran.txt"), "utf8"), "blocked", "postinstall ran in phase 2, inside the sandbox")
    assert.equal(existsSync(outside), false)
  } finally {
    delete process.env.OUTSIDE
    setConfig(undefined)
  }
})

test("worktrees live outside the home folder, so every package manager reads its config in a sandboxed step without EPERM on hidden ~ files (skipped where this machine cannot nest the sandbox)", async (t) => {
  const { stepSh, stepCommand } = await import("../src/lib.ts")
  const { spawnSync } = await import("node:child_process")
  const { config, expand } = await import("../src/config.ts")
  const { userInfo } = await import("node:os")
  const { writeFileSync } = await import("node:fs")
  // the default root (DOBBY_DIR unset) is outside ~
  const def = expand(config().paths.worktrees ?? `/var/tmp/dobby-${userInfo().username}/wt`)
  assert.ok(!def.startsWith(homedir() + "/"), `default worktrees root ${def} is outside ${homedir()}`)
  // os.tmpdir() is always writable and outside ~; any mkdtemp error fails the test instead of skipping it
  const wt = mkdtempSync(join(tmpdir(), "dobby-pm-"))
  assert.ok(!wt.startsWith(homedir() + "/"), `test worktree ${wt} is outside ${homedir()}`)
  const c = stepCommand("true", wt, "verify", true)
  if (spawnSync(c.file, c.args, { cwd: wt, env: c.env, timeout: 30_000 }).status !== 0) return t.skip("the OS sandbox cannot start here")
  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "pm", version: "1.0.0", scripts: { build: "node -e 0" } }))
  writeFileSync(join(wt, "pyproject.toml"), '[project]\nname = "pm"\nversion = "0.1.0"\n')
  // install + verify per manager (a project with no dependencies: nothing to download); each reads its config on every command, and yarn 1 also walks every parent folder for .npmrc
  const checks: [string, string, string, string][] = [
    ["npm", "npm install", "npm run build", wt],
    ["pnpm", "pnpm install", "pnpm run build", wt],
    ["yarn", "yarn install", "yarn run build", wt],
    ["uv", "uv sync", "uv version", wt],
  ]
  // yarn berry: its own worktree; only where the installed yarn is berry
  const berry = mkdtempSync(join("/var/tmp", "dobby-berry-"))
  writeFileSync(join(berry, "package.json"), JSON.stringify({ name: "pm", version: "1.0.0", scripts: { build: "node -e 0" } }))
  writeFileSync(join(berry, ".yarnrc.yml"), "nodeLinker: node-modules\n")
  if (Number(spawnSync("yarn", ["--version"], { cwd: berry, encoding: "utf8" }).stdout?.split(".")[0]) >= 2) checks.push(["yarn", "yarn install", "yarn run build", berry])
  let ran = 0
  for (const [bin, install, verify, dir] of checks) {
    if (spawnSync(bin, ["--version"], { cwd: dir }).status !== 0) continue
    for (const [cmd, net] of [
      [install, "install"],
      [verify, "verify"],
    ] as const) {
      const r = await stepSh(cmd, dir, net)
      assert.doesNotMatch(r.out, /EPERM/, `${cmd}: ${r.out.slice(-300)}`)
    }
    ran++
  }
  if (!ran) t.skip("no package manager here")
})

test("a sandboxed step runs with HOME in scratch: ~ dotfiles read as absent, caches keep their real paths, build.stepHome: real opts out", async (t) => {
  const { stepSh, stepCommand } = await import("../src/lib.ts")
  const { stepHomeEnv, scratchDir } = await import("../src/sandbox.ts")
  const { setConfig, config } = await import("../src/config.ts")
  const { spawnSync } = await import("node:child_process")
  const wt = mkdtempSync(join(tmpdir(), "dobby-home-"))
  const env = stepHomeEnv("/h")
  assert.equal(env.HOME, undefined)
  assert.equal(env.npm_config_cache, "/h/.npm")
  assert.equal(env.CARGO_HOME, "/h/.cargo")
  assert.equal(env.XDG_CACHE_HOME, undefined, "would move macOS tools off ~/Library/Caches")
  const home = join(scratchDir(wt), "home")
  const c = stepCommand("true", wt, "verify", true, true)
  // tools that find their cache from HOME (yarn v1, pip on macOS) see the real cache roots, not a cold empty one
  for (const d of [".cache", "Library/Caches"]) if (existsSync(join(homedir(), d))) assert.equal(realpathSync(join(home, d)), realpathSync(join(homedir(), d)), d)
  // the login shell starts with the real HOME (profile lines like . "$HOME/.cargo/env" must find the owner's files); the command swaps it first thing
  assert.equal(c.env?.HOME, process.env.HOME)
  assert.ok(c.args.at(-1)?.startsWith(`export HOME='${home}' USERPROFILE='${home}'; true`), c.args.at(-1))
  const prev = config()
  setConfig({ ...prev, build: { ...prev.build, stepHome: "real" } })
  try {
    assert.equal(stepCommand("true", wt, "verify", true, true).args.at(-1), "true")
  } finally {
    setConfig(undefined)
  }
  if (spawnSync(c.file, c.args, { cwd: wt, env: c.env, timeout: 30_000 }).status !== 0) return t.skip("the OS sandbox cannot start here")
  // every credential dotfile is absent for the tool, not unreadable; HOME is the scratch folder when the command runs
  const r = await stepSh('echo "home=$HOME"; for f in .npmrc .netrc .pypirc .gitconfig .git-credentials; do test -e "$HOME/$f" && echo "found $f"; done; echo done', wt, "verify")
  assert.match(r.out, /done/)
  assert.ok(r.out.includes(`home=${home}`), r.out)
  assert.doesNotMatch(r.out, /found|EPERM/)
})

test("guardMode: denylist inside the OS sandbox, allowlist otherwise; the setting wins", () => {
  assert.equal(guardMode(undefined, "on"), "denylist")
  assert.equal(guardMode(undefined, "env-only"), "allowlist")
  assert.equal(guardMode(undefined, "off"), "allowlist")
  assert.equal(guardMode("allowlist", "on"), "allowlist")
  assert.equal(guardMode("denylist", "off"), "denylist")
})

test("sandboxSettings: the home folder is denied by default, with an allow list of toolchains and caches; secrets inside the list stay denied", () => {
  const home = "/home/me"
  const s = sandboxSettings("/w/tally-12", "/s", "linux", home)
  assert.ok(s.filesystem.denyRead.includes(home), "the whole home folder is denied")
  for (const d of [
    ".cargo/bin",
    ".cargo/registry",
    ".rustup",
    ".volta",
    ".bun",
    ".npm",
    ".cache",
    "Library/Caches",
    ".local/bin",
    ".zshenv",
    ".gitconfig",
    ".config/git/config",
    ".config/git/ignore",
    ".config/git/attributes",
  ])
    assert.ok(s.filesystem.allowRead.includes(join(home, d)), `${d} readable`)
  assert.ok(!s.filesystem.allowRead.includes(join(home, ".config/git")), "~/.config/git is allowed by file: an allow rule would beat a deny on its credentials file")
  assert.ok(!s.filesystem.allowRead.includes(join(home, ".cargo")), "~/.cargo is allowed by subfolder: an allow rule would beat the credentials deny inside it")
  for (const d of [".claude", ".gnupg", ".kube", ".config/gcloud", ".zsh_history", ".bash_history", ".cargo/credentials.toml", "Library/Application Support/Google/Chrome", ".mozilla"])
    assert.ok(s.filesystem.denyRead.includes(join(home, d)), `${d} denied`)
  // nothing that holds a login, history or another repo is on the allow list
  for (const p of s.filesystem.allowRead) assert.ok(!/\.(ssh|aws|gnupg|kube|netrc|npmrc|docker|git-credentials)\b|history|projects|Documents|Chrome|Firefox/.test(p), p)
  assert.deepEqual(stepSettings("/w/tally-12", [], "/s", home, "linux").filesystem.allowRead, s.filesystem.allowRead, "install and verify read by the same rules")
})

test("sharedGitDir: a linked worktree's repo .git is readable (git commit needs its objects); a plain checkout or unknown path adds nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "foreman-git-"))
  writeFileSync(join(root, ".git"), `gitdir: ${join(root, "repo/.git/worktrees/t-1")}\n`)
  assert.equal(sharedGitDir(root), join(root, "repo/.git"))
  assert.equal(sharedGitDir(join(root, "nothing")), "")
  mkdirSync(join(root, "plain/.git"), { recursive: true })
  assert.equal(sharedGitDir(join(root, "plain")), "")
})

test("sandboxSettings: the worktree's Claude settings and hooks are write-denied for builders, install and verify (a hook there would run outside the sandbox next round)", () => {
  const wt = "/w/tally-12"
  const want = [join(wt, ".claude/settings.json"), join(wt, ".claude/settings.local.json"), join(wt, ".claude/hooks")]
  assert.deepEqual(sandboxSettings(wt, "/s", "linux").filesystem.denyWrite, want)
  assert.deepEqual(stepSettings(wt, [], "/s", "/home/me", "linux").filesystem.denyWrite, want)
})

test("the OS sandbox really refuses a write to the worktree's .claude/settings.json and a read of an unlisted file in the home folder (skipped where it cannot start)", async (t) => {
  const { spawnSync } = await import("node:child_process")
  const { srtCli } = await import("../src/sandbox.ts")
  const { readFileSync, rmSync } = await import("node:fs")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "foreman-claude-")))
  // The worktree's parent (the worktrees folder) is on the read list, so the stand-in home must not sit inside it: a real home never does,
  // and Seatbelt then lets the broad allow beat the home deny and the listed cache folder reads as empty.
  const wt = join(root, "wts", "wt"),
    scratch = join(root, "scratch")
  mkdirSync(join(wt, ".claude"), { recursive: true })
  mkdirSync(scratch)
  const home = join(root, "home") // a stand-in home folder, so the test never writes the real one
  mkdirSync(join(home, ".cache"), { recursive: true })
  try {
    writeFileSync(join(home, "secret.txt"), "hunter2")
    writeFileSync(join(home, ".cache/ok.txt"), "cached")
    const file = join(root, "srt.json")
    writeFileSync(file, JSON.stringify(stepSettings(wt, [], scratch, home)))
    const run = (cmd: string) => spawnSync(process.execPath, [srtCli(), "-s", file, "sh", "-c", cmd], { cwd: wt, encoding: "utf8", timeout: 30_000 })
    if (run("true").status !== 0) return t.skip("the OS sandbox cannot start here")
    assert.notEqual(run(`echo '{"hooks":1}' > .claude/settings.json`).status, 0, "settings.json write refused")
    assert.equal(existsSync(join(wt, ".claude/settings.json")), false)
    assert.notEqual(run(`echo x > .claude/settings.local.json`).status, 0, "settings.local.json write refused")
    assert.equal(run(`echo ok > other.txt`).status, 0, "the rest of the worktree stays writable")
    assert.equal(readFileSync(join(wt, "other.txt"), "utf8").trim(), "ok")
    const read = run(`cat ${join(home, "secret.txt")}`)
    assert.notEqual(read.status, 0, "an unlisted file in the home folder is unreadable")
    assert.ok(!read.stdout.includes("hunter2"))
    assert.equal(run(`cat ${join(home, ".cache/ok.txt")}`).stdout, "cached", "a listed cache folder stays readable")
    // ~/.cargo: toolchain folders readable, the crates.io login (beside them) not
    mkdirSync(join(home, ".cargo/registry"), { recursive: true })
    mkdirSync(join(home, ".claude"), { recursive: true })
    writeFileSync(join(home, ".cargo/registry/x.txt"), "crate")
    writeFileSync(join(home, ".cargo/credentials.toml"), 'token = "cio-secret"')
    writeFileSync(join(home, ".claude/other.txt"), "claude-secret")
    assert.equal(run(`cat ${join(home, ".cargo/registry/x.txt")}`).stdout, "crate", "cargo's registry stays readable")
    const cred = run(`cat ${join(home, ".cargo/credentials.toml")}`)
    assert.notEqual(cred.status, 0, "the cargo login is unreadable")
    assert.ok(!cred.stdout.includes("cio-secret"))
    assert.ok(!run(`cat ${join(home, ".claude/other.txt")}`).stdout.includes("claude-secret"), "~/.claude is denied beside its allowed shell-snapshots")
    // git reads $HOME/.gitconfig on every command: on macOS an unreadable one (EPERM) stops git, so it is on the allow list
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n")
    // XDG_CONFIG_HOME unset: git then also checks $HOME/.config/git/config (ENOENT is fine, EPERM is fatal)
    const { XDG_CONFIG_HOME: _x, ...cleanEnv } = process.env
    const git = (...a: string[]) =>
      spawnSync(process.execPath, [srtCli(), "-s", file, "git", ...a], { cwd: wt, encoding: "utf8", timeout: 30_000, env: { ...cleanEnv, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } })
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: wt }).status, 0)
    const st = git("status", "--short")
    assert.equal(st.status, 0, st.stdout + st.stderr)
    assert.equal(git("config", "user.email").stdout.trim(), "t@example.com", "the commit identity is read")
    // git's credential-store file beside the XDG config stays unreadable
    mkdirSync(join(home, ".config/git"), { recursive: true })
    writeFileSync(join(home, ".config/git/credentials"), "git-secret")
    const gcred = run(`cat ${join(home, ".config/git/credentials")}`)
    assert.notEqual(gcred.status, 0, "git's credential-store file is unreadable")
    assert.ok(!gcred.stdout.includes("git-secret"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("sandboxMode: Scout and the Product Managers (web readers) get the credential scrub and an empty gh config without any setting; off still means off", () => {
  for (const k of ["scout", "pm", "area-pm"]) {
    assert.equal(sandboxMode(k, undefined, undefined, true), "env-only", k)
    assert.equal(sandboxMode(k, "on", "build", false), "env-only", k)
    assert.equal(sandboxMode(k, "off", undefined, true), "off", k)
    assert.equal(sandboxMode(k, undefined, "build,scout,pm,area-pm", true), "on", `${k} can opt into the full sandbox`)
    const e = isolation(k, "/w/dobby", { ...base }, undefined, true)
    assert.equal(e.mode, "env-only")
    assert.equal(e.env.GH_TOKEN, undefined, `${k}: no gh token`)
    assert.equal(e.env.GITHUB_TOKEN, undefined)
    assert.equal(e.env.GH_CONFIG_DIR, join(scratchDir("/w/dobby"), "gh"), `${k}: empty gh config`)
  }
  assert.equal(sandboxMode("check", undefined, undefined, true), "off", "other roles unchanged")
})
