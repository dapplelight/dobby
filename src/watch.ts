// Watch after deploy, and on-call outside deploys. Settings: a project's health_url / errors / smoke lines (src/watch-config.ts) and config `watch`.
// After a good deploy: errors before vs after, the health URL, each read-only smoke script. Two hard failures open a revert PR and tell the owner (Merge revert / Keep it);
// one is only logged. An AI look at the changed page only warns. A source that cannot be read (URL down before the deploy, Sentry refusing the token) is a doctor note, never a failure.
// On-call (watch.onCall, default off): a production error spike or a failing health check files one fix ticket with the error and logs, and tells the owner.
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { config, mergeFlags } from "./config.ts"
import { DATA, kvGet, kvSet, type DB } from "./db.ts"
import { addTicket, claude, home, loadProjects, runAsync, setTicket, shAsync, timeoutMs, type Out, type Project } from "./lib.ts"
import { clip, notify, readSecrets } from "./notify.ts"
import { detailsBlock } from "./chat/common.ts"
import { platform } from "./chat/platform.ts"
import { landPr } from "./merge.ts"
import { paused } from "./pause.ts"
import { smallest } from "./sizes.ts"
import { watchOn } from "./watch-config.ts"
import { WatchMerge, type WatchPage } from "./api-schema.ts"

type Run = (cmd: string, args: string[], cwd?: string) => Out | Promise<Out>
/** Everything the watch reaches outside the db for; tests stand in for each. */
export type WatchDeps = {
  fetcher?: typeof fetch
  run?: Run
  notify?: typeof notify
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  secrets?: Record<string, string>
  logs?: (cmd: string, cwd: string, minutes: number) => Promise<Out> // the project's `errors:` log command
  smoke?: (script: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<Out> // a read-only smoke script, run as a program
  look?: (page: { path: string; html: string }) => Promise<string | null> // the AI look: one line on what looks wrong, null = fine
}
export type Snap = { errors?: number; at: number }
type Check = { name: string; ok: boolean; detail: string }
type Broke = { head: string; checks: string[]; at: number; pr?: number; repo?: string; url?: string; why?: string }

const cfg = () => config().watch ?? {}
const realRun: Run = (cmd, args, cwd) => runAsync(cmd, args, { cwd, timeoutMs: timeoutMs("git") })
const realLogs = (cmd: string, cwd: string, minutes: number) => shAsync(cmd, cwd, 1_000_000, { timeoutMs: 60_000, env: { ...process.env, DOBBY_WATCH_MINUTES: String(minutes) } })
// Smoke scripts get no secrets: PATH, a locale, the health URL and a read-only marker. They are told to only read; Dobby cannot enforce it beyond that.
const realSmoke = (script: string, cwd: string, env: NodeJS.ProcessEnv) => runAsync(join(cwd, script), [], { cwd, env, timeoutMs: 120_000, keep: 2000 })
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`)
const note = (db: DB, name: string, why: string | null) => kvSet(db, `watch:note:${name}`, why)

// ---- the history the dashboard reads (GET /api/watch) --------------------------------------------------------------------------------------
const HISTORY = 20
const histKey = (name: string) => `watch:history:${name}`
const readHistory = (db: DB, name: string): WatchMerge[] => {
  try {
    return JSON.parse(kvGet(db, histKey(name)) ?? "[]") as WatchMerge[]
  } catch {
    return []
  }
}
/** Newest first, the last 20 kept per project. */
function remember(db: DB, name: string, m: WatchMerge) {
  kvSet(db, histKey(name), JSON.stringify([m, ...readHistory(db, name).filter((x) => x.head !== m.head)].slice(0, HISTORY)))
}
/** The owner kept a change that had a revert PR, or the AI look warned on a clean one: the stored outcome follows. */
function reword(db: DB, name: string, head: string, outcome: WatchMerge["outcome"], from: WatchMerge["outcome"]) {
  const all = readHistory(db, name),
    m = all.find((x) => x.head === head)
  if (m && m.outcome === from) {
    m.outcome = outcome
    kvSet(db, histKey(name), JSON.stringify(all))
  }
}
/** The last 20 checked merges per project. Rows that do not fit the schema (older shapes) are left out, never guessed. */
export function watchHistory(db: DB, now: number): WatchPage {
  const projects: WatchPage["projects"] = {}
  for (const { k } of db.prepare("SELECT k FROM kv WHERE k LIKE 'watch:history:%'").all() as { k: string }[]) {
    const rows = readHistory(db, k.slice("watch:history:".length))
      .flatMap((m) => {
        const r = WatchMerge.safeParse(m)
        return r.success ? [r.data] : []
      })
      .slice(0, HISTORY)
    if (rows.length) projects[k.slice("watch:history:".length)] = rows
  }
  return { at: now, projects }
}

// ---- the sources ---------------------------------------------------------------------------------------------------------------------

async function health(url: string, fetcher: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  try {
    const r = await fetcher(url, { signal: AbortSignal.timeout(10_000) })
    return { ok: r.status < 400, detail: `answered ${r.status}` }
  } catch (e) {
    return { ok: false, detail: `no answer: ${(e as Error).message}` }
  }
}

/** Errors in the last `minutes` minutes from the project's `errors:` source, plus a few sample lines. Throws when the source cannot be read. */
async function errorsIn(p: Pick<Project, "repo" | "deploy_dir" | "watch">, minutes: number, d: WatchDeps = {}): Promise<{ n: number; sample: string[] }> {
  const src = p.watch?.errors ?? ""
  const sentry = /^sentry:([\w.-]+)\/([\w.-]+)$/.exec(src)
  if (!sentry) {
    const r = await (d.logs ?? realLogs)(src, home(p.deploy_dir ?? p.repo), minutes)
    if (!r.ok) throw new Error(`the log command failed: ${clip(r.out, 120)}`)
    const lines = r.out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    return { n: lines.length, sample: lines.slice(-3) }
  }
  const token = (d.secrets ?? readSecrets()).SENTRY_AUTH_TOKEN || process.env.SENTRY_AUTH_TOKEN
  if (!token) throw new Error("SENTRY_AUTH_TOKEN is not in the secrets file")
  const base = `${(process.env.SENTRY_URL || "https://sentry.io").replace(/\/$/, "")}/api/0/projects/${sentry[1]}/${sentry[2]}`
  const get = async (path: string) => {
    const r = await (d.fetcher ?? fetch)(`${base}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`Sentry answered ${r.status}${r.status === 401 || r.status === 403 ? " (check SENTRY_AUTH_TOKEN)" : ""}`)
    return r.json() as Promise<unknown>
  }
  const until = Math.floor((d.now?.() ?? Date.now()) / 1000)
  const stats = (await get(`/stats/?stat=received&resolution=10s&since=${until - minutes * 60}&until=${until}`)) as [number, number][]
  const n = stats.reduce((a, [, c]) => a + c, 0)
  const sample = n
    ? await (get("/issues/?query=is%3Aunresolved&sort=date&limit=3") as Promise<{ title: string }[]>).then(
        (x) => x.map((i) => i.title),
        () => [],
      )
    : []
  return { n, sample }
}

// ---- before and after a deploy --------------------------------------------------------------------------------------------------------

/** Take the "before" reading just ahead of the deploy. null = the watch cannot run (a doctor note says why); the deploy goes on. */
export async function watchBefore(db: DB, name: string, p: Project, d: WatchDeps = {}): Promise<Snap | null> {
  const w = p.watch!,
    at = (d.now ?? Date.now)()
  if (w.healthUrl) {
    const h = await health(w.healthUrl, d.fetcher)
    if (!h.ok) {
      note(db, name, `the health URL had no good answer before the deploy (${h.detail})`)
      return null
    }
  }
  if (!w.errors) {
    note(db, name, null)
    return { at }
  }
  try {
    const e = await errorsIn(p, 10, d)
    note(db, name, null)
    return { errors: e.n, at }
  } catch (e) {
    note(db, name, `the error source could not be read: ${(e as Error).message}`)
    return null
  }
}

/** Pages a deploy changed, by framework folder convention (Next app/ and pages/ routes; dynamic routes skipped). */
export function pagePath(files: string[]): string | null {
  for (const f of files) {
    const app = /^(?:src\/)?app\/(.*?)\/?page\.(?:tsx|jsx|ts|js|mdx)$/.exec(f),
      pg = /^(?:src\/)?pages\/(.+)\.(?:tsx|jsx|ts|js|mdx)$/.exec(f)
    const raw = app ? app[1] : pg && !/^(_|api\/)/.test(pg[1]) ? pg[1].replace(/(^|\/)index$/, "") : null
    if (raw === null || /[[\]]/.test(raw)) continue
    return `/${raw
      .split("/")
      .filter((s) => s && !/^\(.*\)$/.test(s))
      .join("/")}`
  }
  return null
}
const realLook = (db: DB, name: string) => async (page: { path: string; html: string }) => {
  const r = await claude(db, {
    project: name,
    kind: "watch",
    model: "haiku",
    prompt: `This is the HTML a web page returned right after a deploy (${page.path}). If it shows an error page, an empty screen or a crash message, answer with one short line saying what looks wrong. If it looks like a normal page, answer exactly: OK\n\n${clip(page.html, 6000)}`,
    args: [],
    cwd: tmpdir(),
    stallMs: 60_000,
  })
  const t = (r.text ?? "").trim().split("\n")[0]
  return r.ok && t && !/^ok\b/i.test(t) ? clip(t, 160) : null
}

/** After a good deploy: compare, then act on the hard failures. Never throws into the deploy: the caller catches. */
export async function watchAfter(db: DB, name: string, p: Project, c: { head: string; prev: string; dir: string; before: Snap; deployedAt: number }, d: WatchDeps = {}): Promise<string> {
  const w = p.watch!,
    say = d.notify ?? notify,
    now = d.now ?? Date.now
  await (d.sleep ?? sleepReal)((cfg().settleSeconds ?? 120) * 1000)
  const checks: Check[] = []
  let healthRow: WatchMerge["health"] = null,
    errorsRow: WatchMerge["errors"] = null,
    smokePassed = 0,
    smokeTotal = 0
  if (w.healthUrl) {
    const t0 = now(),
      h = await health(w.healthUrl, d.fetcher)
    healthRow = { ok: h.ok, ms: Math.max(0, now() - t0), detail: h.detail }
    checks.push({ name: "health check", ok: h.ok, detail: h.detail })
  }
  let sample: string[] = []
  if (w.errors && c.before.errors !== undefined) {
    const mins = Math.max(1, Math.ceil((now() - c.deployedAt) / 60_000))
    try {
      const e = await errorsIn(p, mins, d)
      const per10 = Math.round((e.n * 10) / mins),
        limit = Math.max(cfg().minErrors ?? 5, (cfg().errorRise ?? 3) * c.before.errors)
      sample = e.sample
      errorsRow = { before: c.before.errors, after: per10 }
      checks.push({ name: "error count", ok: per10 < limit, detail: `errors per 10 min: ${c.before.errors} before, ${per10} after` })
    } catch (e) {
      note(db, name, `the error source could not be read after the deploy: ${(e as Error).message}`)
    }
  }
  for (const s of w.smoke) {
    if (!existsSync(join(c.dir, s))) {
      note(db, name, `smoke script ${s} is not in the repo`)
      continue
    }
    const r = await (d.smoke ?? realSmoke)(s, c.dir, { PATH: process.env.PATH, LANG: process.env.LANG, DOBBY_READ_ONLY: "1", ...(w.healthUrl ? { HEALTH_URL: w.healthUrl } : {}) })
    smokeTotal++
    if (r.ok) smokePassed++
    checks.push({ name: `smoke check ${s}`, ok: r.ok, detail: r.out.trim().split("\n").filter(Boolean).at(-1) ?? (r.ok ? "passed" : "failed") })
  }
  const hard = checks.filter((x) => !x.ok)
  const key = `watch:${name}`
  // The title is the head commit's subject (a squash merge carries the PR title); the short sha when git cannot say.
  const title =
    (
      await Promise.resolve((d.run ?? realRun)("git", ["log", "-1", "--format=%s", c.head], c.dir)).then(
        (r) => r.out,
        () => "",
      )
    )
      .trim()
      .split("\n")[0] || c.head
  const store = (outcome: WatchMerge["outcome"]) => {
    if (checks.length) remember(db, name, { at: now(), head: c.head, title, errors: errorsRow, health: healthRow, smoke: smokeTotal ? { passed: smokePassed, total: smokeTotal } : null, outcome })
  }
  if (!hard.length) {
    store("clean")
    kvSet(db, `watch:broke:${name}`, null)
    return `${name}: watch passed (${checks.length} check${checks.length === 1 ? "" : "s"})`
  }
  if (hard.length === 1) {
    store("warned")
    return `${name}: watch: ${hard[0].name} failed after ${c.head}: ${hard[0].detail} (one failure is only logged)`
  }
  const why = [...hard.map((x) => `${x.name}: ${x.detail}`), ...(checks.some((x) => x.name === "error count") && sample.length ? sample : [])]
  const rev = c.prev
    ? await openRevert(
        name,
        p,
        c.prev,
        c.head,
        hard.map((x) => x.name),
        d,
      )
    : { ok: false as const, why: "no earlier live version is known" }
  const broke: Broke = { head: c.head, checks: hard.map((x) => x.name), at: now(), ...(rev.ok ? { pr: rev.pr, repo: rev.repo, url: rev.url } : { why: rev.why }) }
  kvSet(db, `watch:broke:${name}`, JSON.stringify(broke))
  store(rev.ok ? "reverted" : "warned") // no revert PR could be opened: nothing was reverted, the owner was told
  await say(
    `🔴 Deploy broke production · ${name}\n${list(broke.checks)} failed after deploying ${c.head}. ${rev.ok ? `Revert PR #${rev.pr} is open. “Merge revert” puts the old version back; “Keep it” leaves the new one live.` : `No revert PR could be opened: ${rev.why}.`}\n${detailsBlock(why.join("\n"))}`,
    fetch,
    rev.ok
      ? [
          { text: "↩️ Merge revert", data: `watchrevert ${name}` },
          { text: "Keep it", data: `watchkeep ${name}` },
        ]
      : undefined,
    { kind: "approval", key },
  )
  return `${name}: watch: ${list(broke.checks)} failed after ${c.head}; ${rev.ok ? `revert PR #${rev.pr} opened` : `no revert PR (${rev.why})`}`
}

/** The AI look at the page a deploy changed (watch.look or the project's watch_look). Warns only, never reverts. */
export async function watchLook(db: DB, name: string, p: Project, c: { prev: string; head: string; dir: string }, d: WatchDeps = {}): Promise<string> {
  const on = p.watch?.look ?? cfg().look ?? false
  if (!on || !p.watch?.healthUrl || !c.prev) return ""
  const run = d.run ?? realRun
  const files = await run("git", ["diff", "--name-only", c.prev, c.head], c.dir)
  const path = files.ok
    ? pagePath(
        files.out
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
      )
    : null
  if (!path) return ""
  const res = await (d.fetcher ?? fetch)(new URL(path, p.watch.healthUrl).toString(), { signal: AbortSignal.timeout(15_000) }).catch(() => null)
  if (!res) return ""
  const bad = await (d.look ?? realLook(db, name))({ path, html: await res.text().catch(() => "") }).catch(() => null)
  if (!bad) return ""
  reword(db, name, c.head, "warned", "clean")
  await (d.notify ?? notify)(`🟡 ${name} may look wrong after the deploy\n${bad} (page ${path}). Open it and check. Dobby changed nothing.`, fetch, undefined, {
    kind: "health",
    key: `watch:look:${name}`,
  })
  return `${name}: the page ${path} looks off: ${bad}`
}

// ---- the revert PR --------------------------------------------------------------------------------------------------------------------

/** A branch off origin/<base> that reverts prev..head, pushed, and a PR for it. Fails closed with the reason (a conflict, a refused push). */
async function openRevert(
  name: string,
  p: Project,
  prev: string,
  head: string,
  failed: string[],
  d: WatchDeps = {},
): Promise<{ ok: true; pr: number; repo: string; url: string } | { ok: false; why: string }> {
  const run = d.run ?? realRun,
    repo = home(p.repo),
    dir = `${DATA}/revert-wt/${name}-${(d.now ?? Date.now)()}`,
    branch = `dobby/revert-${head}`
  const step = async (args: string[], cwd = dir) => {
    const r = await run(args[0], args.slice(1), cwd)
    return r.ok ? null : `${args.slice(0, 2).join(" ")}: ${clip(r.out, 160)}`
  }
  const bad = (await step(["git", "fetch", "-q", "origin", p.base], repo)) ?? (await step(["git", "worktree", "add", "-q", "-B", branch, dir, `origin/${p.base}`], repo))
  if (bad) return { ok: false, why: bad }
  try {
    const err =
      (await step(["git", "revert", "--no-commit", `${prev}..${head}`])) ??
      (await step(["git", "commit", "-q", "-m", `Revert ${prev.slice(0, 7)}..${head}: ${list(failed)} failed after the deploy`])) ??
      (await step(["git", "push", "-q", "origin", `HEAD:${branch}`]))
    if (err) return { ok: false, why: err }
    const body = `Dobby opened this because ${list(failed)} failed after deploying ${head}. Merging it puts the code back to ${prev.slice(0, 7)} and the normal deploy follows. Closing it keeps the change live.`
    const pr = await run("gh", ["pr", "create", "--base", p.base, "--head", branch, "--title", `Revert ${name} deploy ${head}`, "--body", body], dir)
    const m = pr.ok ? /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(pr.out) : null
    return m ? { ok: true, repo: m[1], pr: Number(m[2]), url: m[0] } : { ok: false, why: `gh pr create: ${clip(pr.out, 160)}` }
  } finally {
    await run("git", ["worktree", "remove", "--force", dir], repo)
  }
}

const cardText = (db: DB, key: string, text: string, fetcher?: typeof fetch) =>
  platform()
    .then((pl) => pl.upsert(db, key, { kind: "approval" }, text, [], fetcher))
    .catch(() => "")

/** The "↩️ Merge revert" button: land the revert PR (checks wait, pauses respected), mark the card Reverted, then the normal deploy follows. */
export async function mergeRevert(db: DB, name: string, d: WatchDeps & { deploy?: (db: DB, name: string) => Promise<string> } = {}): Promise<string> {
  const raw = kvGet(db, `watch:broke:${name}`),
    b = raw ? (JSON.parse(raw) as Broke) : null
  if (!b?.pr || !b.repo) return `${name}: no revert PR is waiting`
  const held = paused(db, { kind: "merges", project: name })
  if (held) return `${name}: merges ${held}; tap Merge revert again after resume`
  const run = d.run ?? realRun
  const view = await run("gh", ["pr", "view", String(b.pr), "-R", b.repo, "--json", "headRefOid", "-q", ".headRefOid"])
  if (!view.ok || !view.out.trim()) return `${name}: could not read revert PR #${b.pr}: ${clip(view.out, 120)}`
  const m = await landPr(run, {
    repo: b.repo,
    pr: b.pr,
    sha: view.out.trim(),
    merge: ["pr", "merge", String(b.pr), "-R", b.repo, ...mergeFlags()],
    rebase: () => ({ ok: false, out: "a revert branch is never rebased" }),
    sleep: d.sleep,
    held: () => paused(db, { kind: "merges", project: name }),
  })
  if (!m.ok) return `${name}: revert PR #${b.pr} did not merge: ${clip(m.out, 160)}`
  kvSet(db, `watch:broke:${name}`, null)
  await cardText(db, `watch:${name}`, `✅ Reverted · ${name}\nRevert PR #${b.pr} is merged; the normal deploy follows.`, d.fetcher)
  return `${name}: reverted (PR #${b.pr}). ${await (d.deploy ?? ((x, n) => import("./deploy.ts").then((m) => m.deployProject(x, n, { tapped: true }))))(db, name)}`
}

/** The "Keep it" button: the change stays live, the buttons go. The revert PR is left open for the owner to close. */
export async function keepBroken(db: DB, name: string, d: WatchDeps = {}): Promise<string> {
  const raw = kvGet(db, `watch:broke:${name}`),
    b = raw ? (JSON.parse(raw) as Broke) : null
  kvSet(db, `watch:broke:${name}`, null)
  if (b?.head) reword(db, name, b.head, "warned", "reverted")
  await cardText(db, `watch:${name}`, `🔴 Deploy broke production · ${name}\nKept by you. ${b?.head ?? "The change"} stays live${b?.pr ? `; revert PR #${b.pr} stays open` : ""}.`, d.fetcher)
  return `${name}: kept ${b?.head ?? "the change"} live`
}

// ---- on-call ---------------------------------------------------------------------------------------------------------------------------

const STOP = "'shipped','declined','failed','split'"
type State = { since: number; fails: number; text: string; fix?: number }
/** Outside deploys: every 5 minutes per project with on-call on, a spike in errors (this 10 minutes vs the usual) or a failing health check files one fix ticket and edits one card. Returns log lines. */
export async function onCall(db: DB, d: WatchDeps = {}, projects: Record<string, Project> = loadProjects()): Promise<string[]> {
  const out: string[] = [],
    now = (d.now ?? Date.now)(),
    say = d.notify ?? notify
  for (const [name, p] of Object.entries(projects)) {
    if (!watchOn(p) || !(p.watch?.onCall ?? cfg().onCall ?? false) || p.paused) continue
    if (now - Number(kvGet(db, `oncall:at:${name}`) ?? 0) < 5 * 60_000) continue
    kvSet(db, `oncall:at:${name}`, String(now))
    const key = `oncall:${name}`,
      prev: State | null = JSON.parse(kvGet(db, `oncall:state:${name}`) ?? "null")
    let line = "",
      logs = "",
      n = -1,
      usual = 0
    const w = p.watch!
    const h = w.healthUrl ? await health(w.healthUrl, d.fetcher) : null
    const fails = h && !h.ok ? (prev?.fails ?? 0) + 1 : 0 // one miss is a blip; the second in a row wakes Dobby
    if (fails >= 2) {
      const since = prev?.fails ? prev.since : now
      line = `Health check failing since ${new Date(since).toLocaleTimeString("en-GB", { timeZone: config().timezone, hour: "2-digit", minute: "2-digit" })}`
      logs = `health check: ${h!.detail}`
    }
    if (w.errors) {
      try {
        const e = await errorsIn(p, 10, d)
        n = e.n
        const base = kvGet(db, `oncall:base:${name}`) // no row yet: the first reading is the usual count, never a spike
        usual = Math.round(Number(base ?? e.n))
        const spike = base != null && e.n >= (cfg().spikeMin ?? 10) && e.n >= (cfg().spikeFactor ?? 3) * Math.max(usual, 1)
        if (!spike) kvSet(db, `oncall:base:${name}`, String(Number(base ?? e.n) * 0.9 + e.n * 0.1)) // the usual count follows quiet readings only
        else {
          line = line || `${e.n} errors in 10 min (usually ${usual})`
          logs = [logs, ...e.sample].filter(Boolean).join("\n")
        }
      } catch (e) {
        note(db, name, `the error source could not be read: ${(e as Error).message}`)
      }
    }
    if (!line) {
      kvSet(db, `oncall:state:${name}`, fails ? JSON.stringify({ since: prev?.fails ? prev.since : now, fails, text: "" } satisfies State) : null)
      if (prev?.text) {
        await say(`✅ Production healthy · ${name}`, fetch, undefined, { kind: "approval", key })
        out.push(`${name}: on-call: healthy again`)
      }
      continue
    }
    const open = prev?.fix && db.prepare(`SELECT 1 FROM tickets WHERE id=? AND status NOT IN (${STOP})`).get(prev.fix) ? prev.fix : 0
    // No "deploy"/"production" in the title: the ship rule would hold the ticket for the owner (src/policy.ts, src/safety.ts).
    const fix =
      open ||
      addTicket(db, {
        project: name,
        title: h && fails >= 2 && n < 0 ? "Fix the running app: its health check fails" : "Fix the running app: errors are spiking",
        done_when: `Find and fix the cause. ${line}.\nWhat was seen:\n${clip(logs, 1500)}`,
        size: smallest(),
        priority: 100,
      }).id
    if (!open) setTicket(db, fix, { status: "ready" })
    const text = `🔴 Production errors · ${name}\n${line}\nA fix ticket (#${fix}) is first in the queue, so Dobby builds it next.\n${detailsBlock(logs)}`
    kvSet(db, `oncall:state:${name}`, JSON.stringify({ since: prev?.since ?? now, fails, text: line, fix } satisfies State))
    if (prev?.text !== line || !open) await say(text, fetch, undefined, { kind: "approval", key }) // edited on repeat, only when it changed
    out.push(`${name}: on-call: ${line}; fix #${fix}`)
  }
  return out
}
