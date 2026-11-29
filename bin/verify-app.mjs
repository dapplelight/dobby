#!/usr/bin/env node
// How a builder starts the app while it verifies its change (builderVerify, #1776): `node bin/verify-app.mjs <command> [args...]`.
// The command runs from the current directory (the worktree) as an argument array, no shell, with no Claude login in its environment
// and HOME pointing at a new empty folder, so the app cannot read ~/.claude, ~/.config/gh or ~/.ssh. The folder is removed when it exits.
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const DROP = /^(CLAUDE_CODE_|CLAUDE_API|ANTHROPIC_|OTEL_EXPORTER_OTLP_LOGS_HEADERS$)/
// The same secrets as the builder's environment (src/sandbox.ts DROP, DROP_PREFIX, SECRETISH); a .mjs script run by a builder can't import the .ts file.
const SECRET =
  /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|CLOUDFLARE_API_KEY|NPM_TOKEN|NODE_AUTH_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|OPENAI_API_KEY|JEV_API_KEY|DASHBOARD_TOKEN|DOBBY_API_KEY|DOBBY_SECRETS|SSH_AUTH_SOCK|SSH_AGENT_PID|GIT_ASKPASS|SSH_ASKPASS|CF_.*|AWS_.*|DISCORD_.*|TELEGRAM_.*|GIT_CONFIG_.*)$|TOKEN|SECRET|PASSW|API_?KEY|PRIVATE_KEY|CREDENTIAL|AUTH/i

/** The environment for the app: the caller's, minus every Claude login variable and every secret-like variable, with HOME and USERPROFILE set to `home`. */
export const appEnv = (env, home) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => !DROP.test(k) && !SECRET.test(k))), HOME: home, USERPROFILE: home })

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2)
  if (!cmd) {
    console.error("usage: verify-app.mjs <command> [args...]")
    process.exit(2)
  }
  const home = mkdtempSync(join(tmpdir(), "dobby-verify-home-"))
  const child = spawn(cmd, args, { env: appEnv(process.env, home), stdio: "inherit" })
  const stop = (sig) => () => {
    child.kill(sig)
  }
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, stop(sig))
  child.on("error", (e) => {
    console.error(`verify-app: ${e.message}`)
    rmSync(home, { recursive: true, force: true })
    process.exit(127)
  })
  child.on("exit", (code) => {
    rmSync(home, { recursive: true, force: true })
    process.exit(code ?? 1)
  })
}
