// Frontmatter check for a project file (projects/<name>.md or <repo>/dobby.md). loadProjects ignores what it does not know, so a
// misspelled key (overlapWait for overlap_wait) used to do nothing, silently. This lists every unknown key (with the nearest valid
// one) and every value of the wrong type. Where each key is read: loadProjects (src/lib.ts), doneOverrides, deviceOf, projectGates, projectApp.
import { didYouMean, gatesSchema } from "./config.ts"
import { KEYS as APP_KEYS, projectApp } from "./appcheck.ts"
import { projectGates } from "./gates.ts"

const onOff = { allowed: "on, off, true or false", ok: (v: string) => /^(on|off|true|false)$/.test(v) }
const num = (lo: number, hi: number) => ({ allowed: `a whole number from ${lo} to ${hi}`, ok: (v: string) => /^\d+$/.test(v) && +v >= lo && +v <= hi })
const oneOf = (...xs: string[]) => ({ allowed: xs.join(", "), ok: (v: string) => xs.includes(v) })
const free = { allowed: "", ok: () => true }

/** Every plain key a project file may carry, with what its value may be. */
const PLAIN: Record<string, { allowed: string; ok: (v: string) => boolean }> = {
  repo: free,
  base: free,
  upstream: free,
  install: free,
  verify: free,
  deploy: free,
  deploy_dir: free,
  deploy_copy: free,
  migrations: free,
  areas: free,
  related_repos: free,
  scoped_verify: onOff,
  build_skip_hooks: free,
  builder_commands: free,
  done_when_model: free,
  confirmed: oneOf("true", "false"),
  paused: oneOf("true", "false"),
  priority: { allowed: "a number", ok: (v) => v !== "" && Number.isFinite(Number(v)) },
  jev: onOff,
  jev_model: oneOf("on", "off"),
  owner_words: onOff,
  auto_promote: onOff,
  overlap_wait: onOff,
  proof_on_pr: onOff,
  proof_in_notification: onOff,
  scout_merge: oneOf("auto", "ask"),
  share_deps: oneOf("clone", "off"),
  verify_rebase_first: oneOf("true", "false"),
  cache_ttl: oneOf("5m", "default"),
  done_when_required: oneOf("off", "draft", "block"),
  too_vague_action: oneOf("needs-you", "start-anyway"),
  split_max_parts: num(0, 1e6),
  feature_map_to_tester: num(0, 100),
  check_output_max: num(500, 50_000),
  health_url: { allowed: "an http(s) address", ok: (v) => /^https?:\/\/\S+$/.test(v) },
  errors: free,
  smoke: free,
  on_call: onOff,
  watch_look: onOff,
  device_build: free,
  device_apk: free,
  device_package: free,
  device_serial: free,
  budget_share: free,
  backlog: free,
  jobs: free, // older files carry these; nothing reads them now, so they are not a typo
}
const PREFIXES = ["size_", "skills_", "appEnv_", "area_"] // size_<name>, skills_<role>, appEnv_<NAME>, area_<package> (path | test command): the part after the prefix is free

/** One line per problem in a project file's frontmatter; [] when it is clean. */
export function metaIssues(meta: Record<string, string>): string[] {
  // built here, not at load: appcheck.ts and this file import each other through notify/lib, so APP_KEYS is not set yet at load
  const gateNames = Object.keys(gatesSchema.shape),
    known = [...Object.keys(PLAIN), ...Object.keys(APP_KEYS), ...gateNames.map((g) => `gates_${g}`)]
  const out: string[] = []
  for (const [k, v] of Object.entries(meta)) {
    const wrong = (allowed: string) => out.push(`${k}: got ${JSON.stringify(v)}${allowed ? `; allowed: ${allowed}` : ""}`)
    if (PREFIXES.some((p) => k.startsWith(p))) continue
    if (k in PLAIN) {
      if (!PLAIN[k].ok(v)) wrong(PLAIN[k].allowed)
      continue
    }
    if (k in APP_KEYS) {
      if (v && !projectApp({ [k]: v })) wrong("see the setting of the same name in dobby config show")
      continue
    }
    if (k.startsWith("gates_")) {
      if (!gateNames.includes(k.slice(6))) out.push(`unknown key ${k}${didYouMean(k, known, "")}`)
      else if (v && !projectGates({ [k]: v }, gatesSchema)) wrong("see gates in dobby config show")
      continue
    }
    out.push(`unknown key ${k} (ignored)${didYouMean(k, known, "")}`)
  }
  return out
}
