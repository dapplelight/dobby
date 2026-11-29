// Why install or test failed in setup's clean copy: one of five kinds, each with its own fix. "Tests off" is never one of them.
export type FailKind = "service" | "env" | "command" | "timeout" | "tests"
export type FailInfo = {
  kind: FailKind
  /** one plain sentence for the owner */ why: string
  /** what to do, first choice first */ fixes: string[]
  /** the env var named in the output, when there is one */ envVar?: string
}

const TIMEOUT = /\(timed out after \d+ s: stopped\)/ // the harness's own note (src/lib.ts runAsync), never a test's own words
const COMMAND =
  /command not found|^(?:ba)?sh:.*: not found\b|\bis not installed\b|spawn \S+ ENOENT|Missing script|Unknown command|not recognized as an internal or external command|No such file or directory.*\b(sh|bash|node|python3?)\b|ERR_PNPM_NO_SCRIPT|error: no such command|could not determine executable to run/im
const SERVICE =
  /ECONNREFUSED|connection refused|could not connect to (server|redis)|Can't reach database server|ENOTFOUND|EAI_AGAIN|getaddrinfo|Connection to .* refused|Name or service not known|(?:redis|postgres|mysql|mongo\w*|rabbitmq|kafka|elasticsearch)\b.{0,60}(?:unavailable|not running|failed to connect)/i
const ENV_VAR = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[A-Z]{4,})\b[^\n]{0,40}\b(?:is not set|is required|is missing|is undefined|not defined|must be set)/
const ENV_AFTER = /(?:missing|required|undefined|not set|must set|set the)[^\n]{0,30}(?:env(?:ironment)?(?: variable)?s?)[^\n]{0,20}?\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)/i
const ENV_ANY =
  /missing (?:required )?env(?:ironment)?|env(?:ironment)? variables? (?:is|are) (?:not set|missing|required)|process\.env\.\w+ is undefined|Invalid environment variables|MissingEnvVarsError/i

/** `step` = which command failed; `out` = its output (the timeout note is part of it). */
export function failKind(step: "install" | "test", out: string): FailInfo {
  const cmd = step === "install" ? "install" : "test"
  if (TIMEOUT.test(out) || (step === "install" && /ETIMEDOUT/.test(out)))
    return {
      kind: "timeout",
      why: `The ${cmd} command did not finish in time.`,
      fixes: ["Check again with a longer time limit (30 minutes).", `If it never finishes, change the ${cmd} command so it ends on its own.`],
    }
  if (COMMAND.test(out))
    return {
      kind: "command",
      why: `The ${cmd} command could not run: a program or script it needs is missing.`,
      fixes: [`Set the ${cmd} command to one that exists in this repo.`, "Install the missing program, then check again."],
    }
  const envVar = ENV_VAR.exec(out)?.[1] ?? ENV_AFTER.exec(out)?.[1]
  if (envVar || ENV_ANY.test(out))
    return {
      kind: "env",
      envVar,
      why: `The ${cmd} needs an environment variable${envVar ? ` (${envVar})` : ""}. Builds never get your .env file.`,
      fixes: [`Put a harmless test value in the command: ${envVar ?? "NAME"}=test <command>.`, "Or make the tests run without it (a test default or a .env.example the command loads)."],
    }
  if (SERVICE.test(out))
    return {
      kind: "service",
      why: `The ${cmd} needs a service (a database, a cache, or the network) that is not reachable in a clean copy. Tests run without network.`,
      fixes: ["Run only the tests that need no service: set the test command to that subset.", "Or start the service on this machine and check again."],
    }
  if (step === "install")
    return { kind: "command", why: "The install command failed.", fixes: ["Set an install command that works on a fresh checkout.", "Read the output above for the first error."] }
  return {
    kind: "tests",
    why: "The tests themselves fail on the base branch.",
    fixes: ["Fix the failing tests in the repo, then check again.", "Or set a test command that skips the known failures."],
  }
}

type Pick = "retry" | "slow" | "set" | "ask" | "skip" | "anyway"
/** The select options for each kind, kind-specific first; "tests off" is always the last one. `helpLabel` = the Ask Claude label, when that is available. */
export function failOptions(kind: FailKind, helpLabel?: string): { value: Pick; label: string; hint?: string }[] {
  const retry = { value: "retry" as Pick, label: "Check again", hint: "after you fixed it" },
    set = { value: "set" as Pick, label: "Set the command", hint: "type it, then it is checked again" }
  const lead = kind === "timeout" ? [{ value: "slow" as Pick, label: "Check again with a 30 minute limit" }, set] : kind === "tests" ? [retry, set] : [set, retry]
  return [
    ...lead,
    ...(helpLabel ? [{ value: "ask" as Pick, label: helpLabel }] : []),
    { value: "skip", label: "Skip this repo" },
    { value: "anyway", label: "Add anyway with tests off (last resort)", hint: "the project file gets verify: true; nothing is checked until you set it" },
  ]
}
