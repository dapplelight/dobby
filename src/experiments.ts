// Experiments, part 1 (#1798): define arms and assign tickets. An experiment (config `experiments`, or `dobby experiment add`) has 2+ arms and an
// optional scope. A ticket in scope gets one arm by a stable hash of its ticket id, kept balanced and stored on the ticket (tickets.experiment; one arm of each
// experiment when their scope.roles do not overlap), so every retry gets the same arms. withExperiment() applies the arm's overrides to that ticket's runs only, and logRun stores the label in runs.experiment.
import { createHash } from "node:crypto"
import { copyFileSync, existsSync } from "node:fs"
import { baseConfig, expand, experimentSchema, privatePath, Schema, withConfig, type Config, type Experiment } from "./config.ts"
import { readPrivate, resolve, setAt, writeAtomic, ConfigError } from "./config-edit.ts"
import { experimentScope, kvGet, kvSet, type DB } from "./db.ts"
import { watchRows } from "./experiment-watch.ts"
import { firstExperiments, flowsEnforceExperiment, jevMergeFloorExperiment, oracleCheckExperiment, sizeSignalsExperiment } from "./experiments-first.ts"

type Arm = Experiment["arms"][number]

/** Safety stop (src/experiment-stop.ts): a stopped arm is a kv row, so it works for an experiment from any config file. The value says why. */
const stopKey = (label: string) => `expstop:${label}`
export const armStoppedWhy = (db: DB, label: string) => kvGet(db, stopKey(label))
export const stopArm = (db: DB, label: string, why: string) => kvSet(db, stopKey(label), why)

/** Config keys an arm may only touch when its experiment says allowProtected: the builder sandbox, the guard and safety rules, secrets and credentials, merge rules. */
export const PROTECTED =
  /^(build|builder|installDomains|harnessInstall|worktrees|safety|guardMode|clientNames|clientProjects|frontDeskDenyMcp|mcp|app|billing|api|providers|paths|stats|usageSource|github|merge|mergeChecks|gates\.requireCheck|review\.(requireCheck|provider)|experiments)(\.|$)/

const hash = (s: string) => createHash("sha256").update(s).digest().readUInt32BE(0)

/** `cfg` with the arm's `set` keys applied. Throws on an unknown key or a value the config would not accept. Never changes `cfg`. */
export function applySet(cfg: Config, set: Record<string, unknown>): Config {
  const out = structuredClone(cfg) as Record<string, unknown>
  for (const [key, value] of Object.entries(set)) {
    const r = resolve(key)
    if ("error" in r) throw new Error(r.error)
    const leaf = r.schema.safeParse(value)
    if (!leaf.success) throw new Error(`${key}: ${leaf.error.issues[0]?.message ?? "not allowed"}`)
    setAt(out, key.split("."), leaf.data)
  }
  for (const top of new Set(Object.keys(set).map((k) => k.split(".")[0]))) {
    const r = Schema.shape[top as keyof Config].safeParse(out[top])
    if (!r.success) throw new Error(`${top}: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`)
  }
  return out as Config
}

/** Why this experiment cannot run (a protected key without the flag, an unknown key, a bad value, a missing role file), or null. */
export function refusal(e: Experiment, cfg: Config = baseConfig()): string | null {
  for (const a of e.arms) {
    const keys = Object.keys(a.set ?? {})
    const prot = keys.filter((k) => PROTECTED.test(k))
    if (prot.length && !e.allowProtected) return `arm ${a.name} sets protected ${prot.length > 1 ? "keys" : "key"} ${prot.join(", ")}: needs allowProtected`
    try {
      if (keys.length) applySet(cfg, a.set!)
    } catch (err) {
      return `arm ${a.name}: ${(err as Error).message}`
    }
    for (const f of Object.values(a.roles ?? {})) if (!existsSync(expand(f))) return `arm ${a.name}: role file ${f} not found`
  }
  return null
}

const inScope = (e: Experiment, t: { project: string; size: string; onto: string | null }) => {
  const s = e.scope ?? {}
  return (!s.projects?.length || s.projects.includes(t.project)) && (!s.sizes?.length || s.sizes.includes(t.size)) && (!s.kinds?.length || s.kinds.includes(t.onto ? "fix" : "ticket"))
}

/**
 * The arm for a ticket id, or null when it takes no part (scope.percent). `counts` = tickets already in each arm: the arm with the fewest wins,
 * the hash of the id breaks ties, so arms never differ by more than one ticket; with no counts it is the plain hash. The same id and counts always give the same arm.
 */
export function pickArm(e: Experiment, id: number, counts: Record<string, number> = {}): string | null {
  const pct = e.scope?.percent
  if (pct !== undefined && hash(`${e.name}|percent|${id}`) % 10_000 >= pct * 100) return null
  const n = (a: Arm) => counts[a.name] ?? 0
  const fewest = Math.min(...e.arms.map(n))
  const tied = e.arms.filter((a) => n(a) === fewest)
  return tied[hash(`${e.name}|arm|${id}`) % tied.length].name
}

export type Assignment = { exp: Experiment; arm: Arm; label: string }
/** The roles an experiment reaches: scope.roles, or null = every role. */
const rolesOf = (e: Experiment) => (e.scope?.roles?.length ? e.scope.roles : null)
const overlap = (a: Experiment, b: Experiment) => {
  const x = rolesOf(a),
    y = rolesOf(b)
  return !x || !y || x.some((r) => y.includes(r))
}
/** The labels stored on a ticket (tickets.experiment: "<experiment>/<arm>", comma-separated when it holds one arm of each of several experiments). */
export const labelsOf = (stored: string | null) => (stored ? stored.split(",") : [])

/**
 * The experiment arms of a ticket: the stored ones, plus one arm of each further running experiment whose scope fits, whose draw includes it and whose
 * scope.roles do not overlap those of an experiment the ticket already holds (no scope.roles = every role, so it overlaps all). New ones are stored
 * at once, so retries and later config edits keep them. A stopped, removed or refused experiment gives nothing: the ticket runs unchanged for it.
 */
export function assignments(db: DB, id: number, cfg: Config = baseConfig(), role?: string): Assignment[] {
  const t = db.prepare("SELECT project, size, onto, experiment FROM tickets WHERE id=?").get(id) as { project: string; size: string; onto: string | null; experiment: string | null } | undefined
  const live = (cfg.experiments ?? []).filter((e) => !e.stopped && !refusal(e, cfg))
  if (!t || !live.length) return []
  const find = (label: string): Assignment | null => {
    const i = label.lastIndexOf("/"),
      exp = live.find((e) => e.name === label.slice(0, i)),
      arm = exp?.arms.find((a) => a.name === label.slice(i + 1))
    return exp && arm ? { exp, arm, label } : null
  }
  const out: Assignment[] = []
  for (const l of labelsOf(t.experiment)) {
    const a = find(l)
    // a stopped arm's tickets run the first arm (the control); the ticket keeps its own label for the report
    if (a && armStoppedWhy(db, a.label)) {
      const c = a.exp.arms[0]
      out.push({ exp: a.exp, arm: c, label: `${a.exp.name}/${c.name}` })
    } else if (a) out.push(a)
  }
  let stored: string[] | undefined
  let have = t.experiment
  for (const e of live) {
    if (out.some((a) => a.exp === e) || !inScope(e, t) || out.some((a) => overlap(a.exp, e))) continue
    if (rolesOf(e)?.every((r) => r === "intake") && role !== "intake") continue // intake-only: only a ticket being added takes a slot, never a queued ticket or a follow-up on a later run
    stored ??= (db.prepare("SELECT experiment FROM tickets WHERE experiment IS NOT NULL").all() as { experiment: string }[]).flatMap((r) => labelsOf(r.experiment))
    const counts: Record<string, number> = {}
    for (const s of stored) if (s.startsWith(`${e.name}/`)) counts[s.slice(e.name.length + 1)] = (counts[s.slice(e.name.length + 1)] ?? 0) + 1
    const open = e.arms.filter((a) => !armStoppedWhy(db, `${e.name}/${a.name}`))
    if (e.ticketsPerArm && open.every((a) => (counts[a.name] ?? 0) >= e.ticketsPerArm!)) continue // every arm has its tickets: this one runs unchanged
    const arm = pickArm({ ...e, arms: open }, id, counts)
    if (!arm) continue
    const next = have ? `${have},${e.name}/${arm}` : `${e.name}/${arm}`
    if (!db.prepare("UPDATE tickets SET experiment=? WHERE id=? AND experiment IS ?").run(next, id, have).changes) return assignments(db, id, cfg, role) // another writer got there first: read it again
    have = next
    stored.push(`${e.name}/${arm}`)
    out.push(find(`${e.name}/${arm}`)!)
  }
  return out
}

/** The first arm of the ticket (see assignments), or null. */
export const assigned = (db: DB, id: number, cfg: Config = baseConfig()): Assignment | null => assignments(db, id, cfg)[0] ?? null

/**
 * Run `fn` for a ticket with its arm applied: the arm's config `set` overrides (only for runs of the kinds in scope.roles, when given) and its role swaps,
 * and the label on every run row logged inside. A ticket with no arm: `fn` as it is. `role` = the run kind (build, check...); omit it for ticket-wide work.
 * A ticket holding several arms (experiments with separate scope.roles) uses the one whose roles include `role`; with none, the work runs unchanged.
 * With scope.roles, `set` applies only inside work that names its role: the ticket graph's design, build (also the builder's rebase-and-resume inside ship, not ship's review or merge) and check nodes
 * and the PR review graph's nodes (role "review"). Work that names no role (the rest of the tick) sees the base config.
 */
export function withExperiment<T>(db: DB, ticket: number | undefined, role: string | undefined, fn: () => T): T {
  const all = ticket == null ? [] : assignments(db, ticket, baseConfig(), role)
  const a =
    all.find((x) => {
      const r = rolesOf(x.exp)
      return !r || (role && r.includes(role))
    }) ?? (all.length === 1 ? all[0] : undefined)
  if (!a || ticket == null) return fn()
  const only = a.exp.scope?.roles
  const cfg = a.arm.set && Object.keys(a.arm.set).length && (!only?.length || (role && only.includes(role))) ? applySet(baseConfig(), a.arm.set) : undefined
  const run = () => experimentScope.run({ ticket, label: a.label, arm: { roles: a.arm.roles, prompt: a.arm.prompt } }, fn)
  return cfg ? withConfig(cfg, run) : run()
}

/** What loadRole must change for the active arm: another role file, and text replaced in the prompt. Nothing outside an experiment. */
export function roleSwap(name: string): { file?: string; edits: { find: string; replace: string }[] } {
  const arm = experimentScope.getStore()?.arm
  const file = arm?.roles?.[name]
  return { file: file && expand(file), edits: arm?.prompt?.[name] ?? [] }
}

// ---- dobby experiment add | list | stop | promote ---------------------------------------------------------------------------------------------

const file = (f?: string) => f ?? (process.env.NODE_TEST_CONTEXT && !process.env.DOBBY_CONFIG ? "" : privatePath())
const mine = (priv: Record<string, unknown>) => (Array.isArray(priv.experiments) ? (priv.experiments as Experiment[]) : [])

/** `dobby experiment add '<json>' [--allow-protected]`: checks the experiment like the config would, then saves it to the private config. Returns the line to show. */
export function addExperiment(json: string, o: { allowProtected?: boolean; file?: string } = {}): string {
  const f = file(o.file)
  if (!f) throw new ConfigError("Under tests a config file has to be named (DOBBY_CONFIG); the owner's real one is never written.")
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new ConfigError(`usage: dobby experiment add '{"name":"...","arms":[{"name":"a","set":{"key":"value"}},{"name":"b"}],"scope":{"percent":50}}' [--allow-protected]`)
  }
  const r = experimentSchema.safeParse(o.allowProtected && raw && typeof raw === "object" ? { ...raw, allowProtected: true } : raw)
  if (!r.success) throw new ConfigError(r.error.issues.map((i) => `${i.path.join(".") || "experiment"}: ${i.message}`).join("; "))
  const priv = readPrivate(f),
    list = mine(priv)
  if ([...list, ...(baseConfig().experiments ?? [])].some((e) => e.name === r.data.name)) throw new ConfigError(`an experiment called ${r.data.name} already exists`)
  const why = refusal(r.data)
  if (why) throw new ConfigError(why)
  writeAtomic(f, { ...priv, experiments: [...list, r.data] })
  return `experiment ${r.data.name} added: ${r.data.arms.length} arms (${r.data.arms.map((a) => a.name).join(", ")}). New tickets in scope are assigned from now on; running ones keep their runs unchanged.`
}

/** `dobby experiment first`: adds the first six experiments (src/experiments-first.ts) that are not in the config yet. Nothing runs before a ticket takes part, and nothing is promoted. */
export function addFirstExperiments(designerEffort?: string, o: { file?: string } = {}): string {
  const f = file(o.file)
  if (!f) throw new ConfigError("Under tests a config file has to be named (DOBBY_CONFIG); the owner's real one is never written.")
  const have = new Set([...mine(readPrivate(f)), ...(baseConfig().experiments ?? [])].map((e) => e.name))
  const lines = firstExperiments(baseConfig(), designerEffort).map((e) => (have.has(e.name) ? `experiment ${e.name} is already there.` : addExperiment(JSON.stringify(e), { file: f })))
  return `${lines.join("\n")}\nReport: dobby experiment report <name>. Promote only with: dobby experiment promote <name> <arm>.`
}

/** `dobby gates experiment <project>`: adds the flows-enforce A/B for that project (observe vs enforce, 20 tickets per arm) to the private config. Nothing is promoted. */
export const addFlowsEnforce = (project: string, o: { file?: string } = {}) =>
  `${addExperiment(JSON.stringify(flowsEnforceExperiment(project)), o)}\nReport to the owner before promoting: dobby experiment report flows-enforce-${project}`

/** `dobby experiment oracle`: adds the oracle-check A/B (review.oracleCheck off vs enforce, 20 tickets per arm) to the private config. Nothing is promoted. */
export const addOracleCheck = (o: { file?: string } = {}) => `${addExperiment(JSON.stringify(oracleCheckExperiment()), o)}\nReport to the owner before promoting: dobby experiment report oracle-check`

/** `dobby experiment jev-floor`: adds the jev-merge-floor A/B (0.95 vs 0.85 for the merge-size question, 20 tickets per arm) to the private config. Nothing is promoted. */
export const addJevMergeFloor = (o: { file?: string } = {}) =>
  `${addExperiment(JSON.stringify(jevMergeFloorExperiment()), o)}\nReport to the owner before promoting: dobby experiment report jev-merge-floor`

/** `dobby experiment size-signals`: adds the size-signals A/B (Jev unsure: default size vs size from the ticket's words, 20 tickets per arm) to the private config. Nothing is promoted. */
export const addSizeSignals = (o: { file?: string } = {}) => `${addExperiment(JSON.stringify(sizeSignalsExperiment()), o)}\nReport to the owner before promoting: dobby experiment report size-signals`

/** `dobby experiment stop <name>`: no new assignments, and its tickets run unchanged from their next run. */
export function stopExperiment(name: string, o: { file?: string } = {}): string {
  const f = file(o.file)
  if (!f) throw new ConfigError("Under tests a config file has to be named (DOBBY_CONFIG); the owner's real one is never written.")
  const priv = readPrivate(f),
    list = mine(priv),
    i = list.findIndex((e) => e.name === name)
  if (i < 0) throw new ConfigError(`no experiment ${name} in ${f}${(baseConfig().experiments ?? []).some((e) => e.name === name) ? " (it comes from another config file: stop it there)" : ""}`)
  if (list[i].stopped) return `experiment ${name} was already stopped.`
  writeAtomic(f, { ...priv, experiments: list.map((e, j) => (j === i ? { ...e, stopped: true } : e)) })
  return `experiment ${name} stopped.`
}

/**
 * `dobby experiment promote <name> <arm>`: writes the arm's `set` overrides into the private config as ordinary settings, after copying the file to `<file>.bak-<time>`.
 * Only the owner runs this; no stop or report ever promotes. Role files and prompt edits are not config keys, so they are not promoted (the text says so).
 */
export function promoteExperiment(name: string, armName: string, o: { file?: string; now?: Date } = {}): string {
  const f = file(o.file)
  if (!f) throw new ConfigError("Under tests a config file has to be named (DOBBY_CONFIG); the owner's real one is never written.")
  const priv = readPrivate(f)
  const e = [...mine(priv), ...(baseConfig().experiments ?? [])].find((x) => x.name === name)
  if (!e) throw new ConfigError(`no experiment ${name}`)
  const arm = e.arms.find((a) => a.name === armName)
  if (!arm) throw new ConfigError(`experiment ${name} has no arm ${armName} (arms: ${e.arms.map((a) => a.name).join(", ")})`)
  const set = arm.set ?? {},
    keys = Object.keys(set)
  if (!keys.length) throw new ConfigError(`arm ${armName} has no config overrides to promote${arm.roles || arm.prompt ? " (role files and prompt edits are not config keys: copy them by hand)" : ""}`)
  const why = refusal(e)
  if (why) throw new ConfigError(why)
  const next = structuredClone(priv)
  for (const k of keys) setAt(next, k.split("."), set[k])
  const backup = existsSync(f) ? `${f}.bak-${(o.now ?? new Date()).toISOString().replace(/[:.]/g, "-")}` : ""
  if (backup) copyFileSync(f, backup)
  writeAtomic(f, next)
  const skipped = [arm.roles && "role files", arm.prompt && "prompt edits"].filter(Boolean)
  return `promoted ${name}/${armName}: ${keys.map((k) => `${k}=${JSON.stringify(set[k])}`).join(", ")} written to ${f}${backup ? ` (backup ${backup})` : ""}.${skipped.length ? ` Not promoted: ${skipped.join(" and ")}.` : ""} Stop the experiment when you are done: dobby experiment stop ${name}`
}

/** `dobby experiment list`: each experiment, its state and how many tickets are in each arm. A running one with no ticket in the last 24 hours while tickets were built gets a warning. */
export function listExperiments(db: DB, cfg: Config = baseConfig(), now = new Date()): string {
  const all = cfg.experiments ?? [],
    watches = watchRows(db, now)
  if (!all.length && !watches.length) return "No experiments. Add one with: dobby experiment add '<json>' (docs: config key experiments)."
  const n: Record<string, number> = {}
  for (const r of db.prepare("SELECT experiment FROM tickets WHERE experiment IS NOT NULL").all() as { experiment: string }[]) for (const l of labelsOf(r.experiment)) n[l] = (n[l] ?? 0) + 1
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString()
  const built = (db.prepare("SELECT COUNT(DISTINCT ticket) n FROM runs WHERE kind='build' AND ticket IS NOT NULL AND at>=?").get(since) as { n: number }).n
  return all
    .map((e) => {
      const why = e.stopped ? "stopped" : refusal(e, cfg)
      const arms = e.arms.map((a) => `${a.name} ${n[`${e.name}/${a.name}`] ?? 0}`).join(", ")
      const s = e.scope ?? {},
        scope = Object.entries(s)
          .filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))
          .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("|") : v}`)
          .join(" ")
      const idle = !why && built && !db.prepare("SELECT 1 FROM runs WHERE experiment LIKE ? ESCAPE '\\' AND at>=? LIMIT 1").get(`${e.name.replace(/[\\%_]/g, "\\$&")}/%`, since)
      return `${e.name}  ${why ? (e.stopped ? "stopped" : `refused: ${why}`) : "running"}  tickets: ${arms}${scope ? `  scope: ${scope}` : ""}${idle ? `\n  ⚠ no ticket joined in the last 24 hours while ${built} ${built === 1 ? "ticket was" : "tickets were"} built: check its scope, or an experiment with overlapping roles ahead of it` : ""}`
    })
    .concat(watches)
    .join("\n")
}
