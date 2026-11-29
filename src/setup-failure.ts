// Setup failures (config setupFailures): a problem with the machine, a login or a repo's setup is not a problem with the ticket.
// Such a ticket waits (status "waiting"), one 🩺 setup card per cause names the cause and the fix, and the ticket goes back in the queue by itself
// once the cause clears. Off by default (setupFailures.enabled): then every failure is a ticket failure, as before.
import { spawnSync } from "node:child_process"
import { config } from "./config.ts"
import { clip } from "./notify.ts"
import type { DB } from "./db.ts"
import { noteEvent } from "./stats.ts"

export type Cause = { id: string; cause: string; fix: string; cmd?: boolean; repo?: string; quiet?: boolean }
export type Open = { key: string; id: string; cause: string; fix: string; cmd: boolean; repo?: string; since: number; seen: number; tried: number; told: boolean; cleared?: number }
type Gh = (args: string[]) => { ok: boolean; out: string }
const realGh: Gh = (args) => {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 20_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` }
}
const MIN = 60_000

export const setupOn = () => config().setupFailures?.enabled === true
/** The disk floor in GB (setupFailures.diskMinGb, default 15). */
export const diskMinGb = () => config().setupFailures?.diskMinGb ?? 15
const kvGet = (db: DB, k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
const kvSet = (db: DB, k: string, v: string) => void db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(k, v)

/** Which repo a failure text is about: a PR url, or "owner/repo#12" / "owner/repo has no Dobby project". */
const repoIn = (t: string) => t.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/)?.[1] ?? t.match(/([\w.-]+\/[\w.-]+)(?:#\d+| has no Dobby project)/)?.[1]

/** The rule that blocks the merge, read once per repo (kv setup:rule:<repo>): a ruleset's name, else classic branch protection. */
export function blockingRule(db: DB, repo: string, text: string, gh: Gh = realGh): string {
  const hit = kvGet(db, `setup:rule:${repo}`)
  if (hit) return hit
  const pr = text.match(/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/)?.[0]
  const base = (pr && gh(["pr", "view", pr, "--json", "baseRefName", "-q", ".baseRefName"]).out.trim()) || gh(["api", `repos/${repo}`, "--jq", ".default_branch"]).out.trim() || "main"
  let name = ""
  const rules = gh(["api", `repos/${repo}/rules/branches/${base}`])
  try {
    const list = JSON.parse(rules.out || "[]") as { type: string; ruleset_id?: number }[]
    const first = list.find((r) => r.ruleset_id)
    const rs = first && gh(["api", `repos/${repo}/rulesets/${first.ruleset_id}`, "--jq", ".name"])
    name = rs?.ok ? rs.out.trim() : (list[0]?.type ?? "")
  } catch {}
  if (!name && gh(["api", `repos/${repo}/branches/${base}/protection`, "--jq", ".url"]).ok) name = `branch protection on ${base}`
  if (!name) return "the branch rules" // nothing readable (offline, no access): not remembered, the next failure asks again
  kvSet(db, `setup:rule:${repo}`, name)
  return name
}

/** Is this failure text a setup failure? null = a real ticket failure. `gh` reads the repo's rules for a refused merge. */
export function classifySetup(text: string, db?: DB, gh?: Gh): Cause | null {
  const repo = repoIn(text),
    at = repo ?? "this repo"
  if (/failed to copy trust settings of system certificate/i.test(text)) return { id: "cert", cause: "bun could not read the system certificates", fix: "retries by itself", quiet: true }
  if (/credit balance is too low/i.test(text)) return { id: "credits", cause: "The API credit balance is too low.", fix: "add credit at https://console.anthropic.com/settings/billing" }
  if (/base branch policy prohibits/i.test(text)) {
    const rule = repo && db ? blockingRule(db, repo, text, gh) : "the branch rules"
    return { id: "rule", repo, cause: `${at}'s rule "${rule}" blocks Dobby's merge.`, fix: `https://github.com/${at}/rules` }
  }
  // only Dobby's own gh read failure ("Couldn't read owner/repo#1: HTTP 401"): Tester or Builder text that merely mentions a 401 is a ticket failure
  if (/Couldn't read [\w.-]+\/[\w.-]+#\d+:[^\n]*(?:HTTP 401|Bad credentials)/i.test(text))
    return { id: "token", repo, cause: `GitHub rejected the token for ${at} (HTTP 401).`, fix: "dobby review app", cmd: true }
  if (/has no Dobby project/i.test(text))
    return { id: "project", repo, cause: `${at} has no Dobby project on this machine (no dobby.md found for its clone).`, fix: `dobby init ${at.split("/")[1] ?? at}`, cmd: true }
  if (/GitHub never started the checks/i.test(text)) return { id: "ci", repo, cause: `GitHub never started the checks on ${at} (billing or capacity).`, fix: "https://github.com/settings/billing" }
  return null
}

const keyOf = (c: Cause) => `${c.id}:${c.repo ?? ""}`
const rowKey = (key: string) => `setup:open:${key}`
export const openCauses = (db: DB): Open[] => (db.prepare("SELECT v FROM kv WHERE k LIKE 'setup:open:%'").all() as { v: string }[]).map((r) => JSON.parse(r.v) as Open)

/** Tickets waiting on this cause (status waiting, kv setup:ticket:<id> = the cause's key). */
export const waitingOn = (db: DB, key: string) =>
  db.prepare("SELECT t.id, t.project FROM kv JOIN tickets t ON kv.k = 'setup:ticket:' || t.id WHERE kv.v=? AND t.status='waiting'").all(key) as { id: number; project: string }[]

/** Note the cause as open (a card is sent once for it, see setupCards). */
export function openCause(db: DB, c: Cause, now = Date.now()): Open {
  const key = keyOf(c),
    old = kvGet(db, rowKey(key))
  const row: Open = { ...(old ? (JSON.parse(old) as Open) : { since: now, tried: 0, told: false }), key, id: c.id, cause: c.cause, fix: c.fix, cmd: !!c.cmd, repo: c.repo, seen: now }
  kvSet(db, rowKey(key), JSON.stringify(row))
  return row
}

/**
 * A ticket failed with `note`. A setup failure: the ticket waits (a bun certificate error goes straight back to ready, up to setupFailures.certRetries times,
 * then it waits and gets its card) and this returns true; the caller leaves its own failure path. Anything else (or the feature off) returns false.
 */
export function trySetup(db: DB, id: number, note: string, o: { now?: number; gh?: Gh } = {}): boolean {
  if (!setupOn()) return false
  const c = classifySetup(note, db, o.gh)
  if (!c) return false
  const now = o.now ?? Date.now(),
    ts = new Date(now).toISOString()
  if (c.quiet) {
    const n = Number(kvGet(db, `setup:tries:${id}`) ?? 0)
    if (n < (config().setupFailures?.certRetries ?? 2)) {
      kvSet(db, `setup:tries:${id}`, String(n + 1))
      db.prepare("UPDATE tickets SET status='ready', note=?, updated_at=? WHERE id=?").run(`retrying after: ${c.cause} (try ${n + 1})`, ts, id)
      return true
    }
    c.cause = `${c.cause}, still failing after ${n} retries.`
    c.fix = "check the machine's certificate store, then dobby retry"
    c.cmd = false
  }
  openCause(db, c, now)
  noteEvent(db, `setup:${c.id}`, now)
  kvSet(db, `setup:ticket:${id}`, keyOf(c))
  db.prepare("UPDATE tickets SET status='waiting', note=?, updated_at=? WHERE id=?").run(`Waiting on setup: ${clip(c.cause, 160)} Fix: ${c.fix}`, ts, id)
  return true
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
/** One card per cause, never one per ticket: sent once, until the cause clears. */
export async function setupCards(db: DB, say: (text: string) => Promise<unknown>) {
  for (const row of openCauses(db).filter((r) => !r.told)) {
    const w = waitingOn(db, row.key),
      projects = [...new Set(w.map((x) => x.project))].join(", ")
    const text = [
      `🩺 Setup problem: ${clip(row.cause, 160)}`,
      w.length ? `${plural(w.length, "ticket is", "tickets are")} waiting in ${projects}. They start again on their own once this is fixed.` : "",
      `${row.cmd ? "Run" : "Fix"}: ${row.fix}`,
    ]
      .filter(Boolean)
      .join("\n")
    if (
      await say(text).then(
        (r) => r !== false,
        () => false,
      )
    )
      kvSet(db, rowKey(row.key), JSON.stringify({ ...row, told: true }))
  }
}

/** Has the cause cleared? true/false, or undefined when only trying again can tell. */
export type Probe = (row: Open) => boolean | undefined | Promise<boolean | undefined>

/**
 * Put waiting tickets back in the queue once their cause clears: the probe says so, or (probe unknown) setupFailures.retryMinutes (default 60) after the last try.
 * A cause with no waiting ticket left that nothing re-opened for a day is cleared too. A told cause gets one "✅ cleared" line.
 */
export async function releaseSetup(db: DB, o: { probe?: Probe; say?: (text: string) => Promise<unknown>; now?: number } = {}) {
  const now = o.now ?? Date.now(),
    retry = (config().setupFailures?.retryMinutes ?? 60) * MIN
  for (const row of openCauses(db)) {
    const w = waitingOn(db, row.key),
      ok = await o.probe?.(row)
    if (ok === false) continue
    const idle = !w.length && ok === undefined && now - Math.max(row.seen, row.tried) > 24 * 60 * MIN
    if (ok === undefined && !idle && (!w.length || now - Math.max(row.since, row.tried) < retry)) continue
    for (const t of w) {
      db.prepare("UPDATE tickets SET status='ready', updated_at=? WHERE id=? AND status='waiting'").run(new Date(now).toISOString(), t.id)
      db.prepare("DELETE FROM kv WHERE k=?").run(`setup:ticket:${t.id}`)
      noteEvent(db, "setup_fixed", now)
    }
    if (ok === undefined && !idle) {
      kvSet(db, rowKey(row.key), JSON.stringify({ ...row, tried: now }))
      continue
    } // tried again; the row stays so a repeat failure sends no second card
    db.prepare("DELETE FROM kv WHERE k=?").run(rowKey(row.key))
    if (row.told) await o.say?.(`✅ Setup problem fixed: ${clip(row.cause.replace(/\.$/, ""), 160)}${w.length ? `. ${plural(w.length, "ticket is", "tickets are")} back in the queue` : ""}.`)
  }
}

/**
 * Under setupFailures.diskMinGb free: clean Dobby's own worktrees and temp folders first (`clean`), then, if still short, hold new builds.
 * `first` = the hold is new (its card goes out with setupCards). The row is cleared by releaseSetup once the disk is back over the floor.
 */
export function diskSetupHold(db: DB, o: { free: () => number; clean: () => void; min?: number; now?: number }): { why: string; first: boolean } {
  const min = o.min ?? diskMinGb(),
    before = o.free()
  db.prepare("DELETE FROM kv WHERE k='disk:hold'").run()
  if (before >= min) return { why: "", first: false }
  o.clean()
  const after = o.free(),
    cleared = Math.max(0, after - before)
  if (after >= min) return { why: "", first: false }
  const first = !kvGet(db, rowKey("disk:"))
  openCause(
    db,
    {
      id: "disk",
      cause: `${after.toFixed(1)} GB free, under the ${min} GB floor. New builds paused; Dobby cleared ${cleared.toFixed(1)} GB of its own worktrees and temp files.`,
      fix: "free space; builds resume by themselves.",
    },
    o.now,
  )
  return { why: `disk: ${after.toFixed(1)} GB free, under the ${min} GB floor (setupFailures.diskMinGb); new builds paused`, first }
}
