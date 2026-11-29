// The environment every test run gets (scripts/test.ts and scripts/coverage-gate.ts): nothing of the real machine's owner leaks in.
// - HOME is an empty per-run folder, so code that defaults to ~/.claude (transcripts, settings, credentials) reads nothing real.
//   It holds only a git identity, because tests commit.
// - `security` on PATH always answers "not found" (exit 44, as the real one does), so the usage reader cannot take the owner's
//   Claude login from the macOS keychain and call the live usage endpoint with it.
// - Tokens and keys from the shell are dropped.
// - COREPACK_HOME stays on the real cache (downloaded pnpm/yarn only, nothing personal): the sandbox tests run pnpm through corepack,
//   and with an empty cache corepack would try to write a fresh copy inside the sandbox.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const DROP = ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "JEV_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]

export function testEnv(tmp: string): NodeJS.ProcessEnv {
  const home = join(tmp, "home"),
    bin = join(tmp, "bin")
  ;(mkdirSync(home, { recursive: true }), mkdirSync(bin, { recursive: true }))
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Dobby Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n")
  writeFileSync(join(bin, "security"), "#!/bin/sh\necho 'security: The specified item could not be found in the keychain.' >&2\nexit 44\n")
  chmodSync(join(bin, "security"), 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    TZ: "Asia/Kolkata",
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), ".cache/node/corepack"),
  }
  for (const k of DROP) delete env[k]
  return env
}
