// After an update (#2605): a setting the owner has NOT set whose default changed in the new version keeps its OLD value until the owner says yes.
// Each release ships defaults.json (scripts/gen-defaults.ts, from config.ts at build). The tick compares the last version's snapshot (kept in the
// database) with the shipped one. Old values are kept in the database (kv defaults:keep) and applied under the config files (config.ts setDefaultPins),
// so a setting the owner did set is never touched and nothing is written to their config file. `dobby update defaults accept` is the yes.
import { existsSync, readFileSync } from "node:fs"
import { kvGet, kvSet, readPins, type DB } from "./db.ts"
import { setDefaultPins } from "./config.ts"
import { configView, readPrivate, valueAt } from "./config-edit.ts"
import { privateConfigPath, repoPath } from "./config.ts"
import { ROOT } from "./lib.ts"
import { installedVersion } from "./update.ts"

export type Snapshot = Record<string, unknown>
export type Change = { key: string; was: unknown; now: unknown }

/** Defaults that depend on the machine (zone, folders), not on the release: never a change. */
const MACHINE = /^(timezone|timezoneLabel|paths\.)/
/** Defaults that follow another setting (everyMerge follows safety.preset): keeping one would pin a value over the setting it follows. */
const DEPENDENT = /^safety\.everyMerge$/

/** Every setting with a default, dotted key -> default, as this code has it (no config file read). */
export function snapshot(): Snapshot {
  const none = "/nonexistent/dobby-config.json"
  return Object.fromEntries(
    configView({ file: none, repo: none, secrets: {}, env: {} })
      .keys.filter((k) => k.default !== null && !MACHINE.test(k.key) && !DEPENDENT.test(k.key))
      .map((k) => [k.key, k.default]),
  )
}
/** The snapshot this release shipped (defaults.json at the package root); a checkout has none and reads its own code. */
export function shipped(root = ROOT): Snapshot {
  try {
    if (existsSync(`${root}defaults.json`)) return JSON.parse(readFileSync(`${root}defaults.json`, "utf8")) as Snapshot
  } catch {}
  return snapshot()
}

/** Settings the owner has set (private file or the repo's checked-in file). */
function ownerSet(): (key: string) => boolean {
  const raw = (f: string) => {
    try {
      return readPrivate(f)
    } catch {
      return {}
    }
  }
  const files = [raw(privateConfigPath()), raw(repoPath())]
  return (key) => files.some((f) => valueAt(f, key.split(".")) !== undefined)
}

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v))

/**
 * Compare the last seen defaults with the shipped ones, once per installed version. Returns the settings whose old value is now kept for the
 * owner (new pins only). First run, or the same version: nothing to compare. A setting new in this version has no old behaviour to keep.
 */
export function defaultsCheck(db: DB, o: { version?: string; now?: Snapshot; set?: (key: string) => boolean } = {}): Change[] {
  const version = o.version ?? installedVersion()
  if (kvGet(db, "defaults:version") === version) return []
  const now = o.now ?? shipped(),
    prev = kvGet(db, "defaults:seen")
  kvSet(db, "defaults:version", version)
  kvSet(db, "defaults:seen", JSON.stringify(now))
  if (!prev) return []
  const old = JSON.parse(prev) as Snapshot,
    set = o.set ?? ownerSet(),
    keep = readPins(db),
    changes: Change[] = []
  for (const k of Object.keys(keep)) if (set(k)) delete keep[k] // the owner set it since: their value wins, nothing to keep
  for (const key of Object.keys(now)) {
    if (!(key in old) || JSON.stringify(old[key]) === JSON.stringify(now[key]) || set(key) || key in keep) continue
    keep[key] = old[key]
    changes.push({ key, was: old[key], now: now[key] })
  }
  kvSet(db, "defaults:keep", Object.keys(keep).length ? JSON.stringify(keep) : null)
  setDefaultPins(keep)
  return changes
}

/** The note for the owner, in plain words. */
export function changeNote(changes: Change[], version = installedVersion()): string {
  const desc = new Map(configView({ file: "/nonexistent/dobby-config.json", repo: "/nonexistent/dobby-config.json", secrets: {}, env: {} }).keys.map((k) => [k.key, k.desc.split(/(?<=\.) /)[0]]))
  return [
    `Dobby ${version} changed ${changes.length === 1 ? "a default" : `${changes.length} defaults`} you have not set. Dobby keeps the old behaviour until you say yes.`,
    ...changes.map((c) => `• ${c.key}: was ${show(c.was)}, now ${show(c.now)}${desc.get(c.key) ? `. ${desc.get(c.key)}` : ""}`),
    "To switch to the new defaults: `dobby update defaults accept` (all) or `dobby update defaults accept <setting>`. To stay on the old ones, do nothing.",
  ].join("\n")
}

/** The owner's yes: drop the kept old values (all, or the named settings). Returns the settings switched to the new default. */
export function acceptDefaults(db: DB, keys: string[] = []): string[] {
  const keep = readPins(db),
    take = keys.length ? keys : Object.keys(keep)
  const unknown = take.filter((k) => !(k in keep))
  if (unknown.length) throw new Error(`${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not waiting for a yes. \`dobby update defaults\` lists what is.`)
  for (const k of take) delete keep[k]
  kvSet(db, "defaults:keep", Object.keys(keep).length ? JSON.stringify(keep) : null)
  setDefaultPins(keep)
  return take
}

/** What waits for the owner's yes, one line each (empty when nothing). */
export function pendingDefaults(db: DB): string[] {
  const now = shipped()
  return Object.entries(readPins(db)).map(([k, v]) => `${k}: keeping ${show(v)} (new default ${show(now[k])})`)
}
