// `dobby migrate`: write the owner's private config from the setup that runs today, so behaviour stays identical when the
// built-in defaults later turn generic. Never overwrites; --dry-run prints instead. Secrets: key NAMES only, never values.
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { CHAT_LEGACY, draftDirs, isProjectDraft, loadConfig, privatePath, Schema, type Config } from "./config.ts"
import { DATA } from "./db.ts"
import { redact, secretsFile } from "./notify.ts"

type Opts = { path?: string; drafts?: string; secrets?: string; db?: string; launchAgents?: string; now?: Date }

/** What the current setup says, as a full config (the private file pins every value, defaults included). */
export function current(o: Opts = {}): Config {
  const base = structuredClone(loadConfig({ private: null }).config)
  const dirs = o.drafts ? [o.drafts].filter((d) => existsSync(d)) : draftDirs()
  const projects = [
    ...new Set(
      dirs.flatMap((d) =>
        readdirSync(d)
          .filter(isProjectDraft)
          .map((f) => f.slice(0, -3)),
      ),
    ),
  ].sort()
  for (const p of projects) base.discord.apps[p] ??= { label: p.toUpperCase(), ideas: true }
  // today's setup runs Coach (the old Scout) nightly and merges its skill and rule PRs after the strict review (projects/dobby.md used to say scout_merge: auto);
  // a new install has Coach off, asks for a tap and has no skill source until these are set
  base.coach = { enabled: true, merge: "auto", ...base.coach }
  const sf = o.secrets ?? secretsFile()
  const secretKeys = existsSync(sf) ? [...readFileSync(sf, "utf8").matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)=/gm)].map((m) => m[1]) : []
  const discord: Record<string, string> = {}
  const dbPath = o.db ?? `${DATA}/dobby.db`
  if (existsSync(dbPath)) {
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      // ids only: webhook rows (discord:wh:*) hold tokens and stay out
      for (const r of db.prepare("SELECT k, v FROM kv WHERE k IN ('discord:guild', 'discord:owner') OR k LIKE 'discord:ch:%'").all() as { k: string; v: string }[])
        if (/^\d+$/.test(r.v)) discord[r.k.slice("discord:".length)] = r.v
      db.close()
    } catch {} // no kv table yet
  }
  const la = o.launchAgents ?? `${homedir()}/Library/LaunchAgents`
  const launchdJobs = existsSync(la)
    ? readdirSync(la)
        .filter((f) => /^com\.(dobby|foreman)\..+\.plist$/.test(f))
        .map((f) => f.slice(0, -6))
        .sort()
    : []
  return Schema.parse({ ...base, chat: { ...CHAT_LEGACY, ...base.chat }, migrated: { at: (o.now ?? new Date()).toISOString(), projects, secretKeys, discord, launchdJobs } })
}

/**
 * The quota-safety defaults (#2214) as they were before: an older setup that runs `dobby migrate` pins these, so it keeps today's behaviour.
 * Only keys it has not set are added. New installs never need them: setup writes the safe values.
 */
export const LEGACY_CLIENT_WORDS = ["couple", "rsvp", "invite"] // what the built-in client-work check matched before clientWords became config
export const LEGACY_PACING = { weekCap: 95, nearResetMax: 100, unconfirmed: "fallback", fivePerBuild: 0 } as const
const LEGACY_USD_PER_WEEK_POINT = 26

/** The chat.* keys a file from before them lacks, with the values that keep its messages as they were. {} = nothing to add. */
export const missingChat = (file: { chat?: Record<string, unknown> }) => Object.fromEntries(Object.entries(CHAT_LEGACY).filter(([k]) => file.chat?.[k] === undefined))

/** Writes the private config when none exists. An existing file keeps every value it has; only the chat.* keys and pre-#2214 pacing values it lacks are added. */
export function migrate(o: Opts & { dryRun?: boolean } = {}): string {
  const path = o.path ?? privatePath()
  if (existsSync(path)) {
    const have = JSON.parse(readFileSync(path, "utf8")) as {
      clientProjects?: string[]
      clientWords?: string[]
      chat?: Record<string, unknown>
      pacing?: Record<string, unknown>
      ticketBudget?: Record<string, unknown>
    }
    const chat = missingChat(have)
    const add = Object.entries(LEGACY_PACING).filter(([k]) => have.pacing?.[k] === undefined)
    const usd = have.ticketBudget?.usdPerWeekPoint === undefined && have.pacing?.plan === undefined
    const words = !!have.clientProjects?.length && have.clientWords === undefined // client rules were on: keep matching the old words
    if (!add.length && !usd && !words && !Object.keys(chat).length) return `${path} already exists; left as it is (dobby config show prints what is in force)`
    const next = {
      ...have,
      ...(words ? { clientWords: [...LEGACY_CLIENT_WORDS] } : {}),
      ...(Object.keys(chat).length ? { chat: { ...have.chat, ...chat } } : {}),
      pacing: { ...have.pacing, ...Object.fromEntries(add) },
      ...(usd ? { ticketBudget: { ...have.ticketBudget, usdPerWeekPoint: LEGACY_USD_PER_WEEK_POINT } } : {}),
    }
    const what = [
      ...(words ? [`clientWords ${LEGACY_CLIENT_WORDS.join(", ")}`] : []),
      ...Object.keys(chat).map((k) => `chat.${k}`),
      ...add.map(([k, v]) => `pacing.${k} ${v}`),
      ...(usd ? [`ticketBudget.usdPerWeekPoint ${LEGACY_USD_PER_WEEK_POINT}`] : []),
    ].join(", ")
    if (o.dryRun) return `would keep today's behaviour in ${path}: ${what}`
    writeFileSync(path, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 })
    return `kept today's behaviour in ${path}: ${what} (your other values are unchanged)`
  }
  const c = current(o)
  c.pacing = { ...LEGACY_PACING, ...c.pacing } // the setup being migrated ran with these
  if (c.ticketBudget?.usdPerWeekPoint === undefined && c.pacing.plan === undefined) c.ticketBudget = { ...c.ticketBudget, usdPerWeekPoint: LEGACY_USD_PER_WEEK_POINT }
  const text = JSON.stringify(c, null, 2) + "\n"
  if (o.dryRun) return `would write ${path}:\n${redact(text)}`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { flag: "wx", mode: 0o600 })
  return `wrote ${path}`
}

/** `dobby config show|path|check` (check: config warnings plus unknown or wrong-typed keys in project files). */
export async function configCmd(sub = "show"): Promise<string> {
  if (sub === "check") {
    const l = loadConfig(),
      { projectIssues } = await import("./lib.ts"),
      p = projectIssues().map((i) => `warning: project file ${i}`)
    return [...l.warnings.map((w) => `warning: ${w}`), ...p].join("\n") || "config and project files: ok"
  }
  if (sub === "path")
    return `${privatePath()}${existsSync(privatePath()) ? "" : " (not there yet: dobby init or dobby config set creates it)"}\nrepo: ${fileURLToPath(new URL("../dobby.config.json", import.meta.url))}\ndata: ${(await import("./db.ts")).DATA} (the database is dobby.db in this folder)`
  const l = loadConfig()
  return [...l.warnings.map((w) => `warning: ${w}`), `sources: ${l.sources.join(" < ")}`, redact(JSON.stringify(l.config, null, 2))].join("\n")
}
