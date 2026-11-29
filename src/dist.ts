// A checkout that runs from dist/ (bin/dobby picks dist/cli.js when it exists) keeps running old code after main moves on.
// The tick rebuilds when src/ on main differs from the commit dist/ was built from, then exits so the supervisor starts it fresh.
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import type { DB } from "./db.ts"
import { ROOT } from "./lib.ts"
import { isCheckout } from "./update.ts"

type Run = (cmd: string, args: string[], cwd: string) => { ok: boolean; out: string }
const sh: Run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 600_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() }
}
const HOUR = 3_600_000

const MARK = "dist/.built-from" // main's commit hash at the start of the last fully successful build

/**
 * When the newest src/ commit on main was made (ms), if src/ on main differs from what dist/ was built from; else null
 * (no dist = runs src/, nothing to rebuild). Compares commits, not times: a commit merged on GitHub before the last build
 * but pulled after it still counts. A missing marker (never built by the tick, or the last build failed) counts as stale.
 */
export function staleSrc(root = ROOT, run: Run = sh): number | null {
  if (!existsSync(`${root}dist/cli.js`) || !isCheckout(root)) return null // an npm install has dist/ but no git or src/: never rebuilds
  let built = ""
  try {
    built = readFileSync(`${root}${MARK}`, "utf8").trim()
  } catch {}
  if (built && run("git", ["diff", "--quiet", built, "main", "--", "src"], root).ok) return null
  const r = run("git", ["log", "-1", "--format=%ct", "main", "--", "src"], root)
  return (r.ok ? Number(r.out) * 1000 : 0) || Date.now()
}

/**
 * When the newest src/ commit on the checked-out HEAD was made (ms), if dist/cli.js was written before it; else null (no dist, not a
 * checkout, or dist is newer). bin/dobby runs src/ in a checkout, but a leftover dist/ is a trap for anything that runs it directly.
 */
export function distBehind(root = ROOT, run: Run = sh): number | null {
  if (!isCheckout(root)) return null
  let built = 0
  try {
    built = statSync(`${root}dist/cli.js`).mtimeMs
  } catch {
    return null
  }
  const r = run("git", ["log", "-1", "--format=%ct", "HEAD", "--", "src"], root)
  const at = r.ok ? Number(r.out) * 1000 : 0
  return at > built ? at : null
}

/**
 * Dobby merges its own PRs on GitHub, but nothing pulled them into this checkout, so dist/ only went stale after a hand pull.
 * Every 5 min: fetch origin main and fast-forward local main. Only when main is checked out (dist/ builds the working tree)
 * and only fast-forward, so local commits or edits that clash are left alone.
 */
export function pullMain(db: DB, root = ROOT, now = Date.now(), run: Run = sh) {
  if (!existsSync(`${root}dist/cli.js`) || !isCheckout(root)) return
  const at = Number((db.prepare("SELECT v FROM kv WHERE k='dist:pulled'").get() as { v: string } | undefined)?.v ?? 0)
  if (now - at < 5 * 60_000) return
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('dist:pulled', ?)").run(String(now))
  if (run("git", ["rev-parse", "--abbrev-ref", "HEAD"], root).out !== "main") return
  if (run("git", ["fetch", "-q", "origin", "main"], root).ok) run("git", ["merge", "-q", "--ff-only", "origin/main"], root) // not FETCH_HEAD: worktree fetches share .git and overwrite it with other branches
}

/** Builders stop taking tickets so the run drains and the next tick rebuilds; not while a failed build waits its hour (it would stall every builder). */
export function rebuildDue(db: DB, root = ROOT, now = Date.now(), run: Run = sh) {
  const tried = Number((db.prepare("SELECT v FROM kv WHERE k='dist:tried'").get() as { v: string } | undefined)?.v ?? 0)
  if (now - tried < HOUR || staleSrc(root, run) === null) return false
  const failed = (db.prepare("SELECT v FROM kv WHERE k='dist:failed-head'").get() as { v: string } | undefined)?.v
  return !failed || run("git", ["rev-parse", "main"], root).out !== failed // a commit that already failed to build does not stall builders again every hour
}

/** After a rebuild: the always-on listener and dashboard still hold the old code in memory, so restart them too (the tick restarts by exiting). */
export function restartServices(run: Run = sh, platform = process.platform, uid = process.getuid?.() ?? 0) {
  // telegram: the listener's name before the rename; service: `dobby service install` runs listener + ticks in one process. Not loaded = a silent no-op.
  for (const name of ["listener", "dashboard", "telegram", "service"]) {
    if (platform === "darwin") run("launchctl", ["kickstart", "-k", `gui/${uid}/com.dobby.${name}`], ROOT)
    else if (platform === "linux") run("systemctl", ["--user", "try-restart", name === "service" ? "dobby.service" : `dobby-${name}.service`], ROOT)
  }
}

/**
 * Tick start: rebuild when dist/ is stale and no ticket is building (never mid-build). Returns a log line when the tick must now
 * exit so it restarts on the new build, else "". A failed build is tried again after an hour, not every tick.
 */
export function distCheck(db: DB, o: { root?: string; now?: number; run?: Run } = {}): { line: string; restart: boolean } {
  const root = o.root ?? ROOT,
    now = o.now ?? Date.now(),
    run = o.run ?? sh
  pullMain(db, root, now, run)
  if (staleSrc(root, run) === null) return { line: "", restart: false }
  const busy = (db.prepare("SELECT count(*) n FROM tickets WHERE status='running'").get() as { n: number }).n
  if (busy) return { line: "", restart: false }
  const tried = Number((db.prepare("SELECT v FROM kv WHERE k='dist:tried'").get() as { v: string } | undefined)?.v ?? 0)
  if (now - tried < HOUR) return { line: "", restart: false }
  const head = run("git", ["rev-parse", "main"], root) // read before building: a commit pulled mid-build stays stale
  let built = ""
  try {
    built = readFileSync(`${root}${MARK}`, "utf8").trim()
  } catch {}
  // a merge that adds a dependency needs it installed before tsc, or dist/ imports a package that is not there
  const deps = !built || !run("git", ["diff", "--quiet", built, "main", "--", "package.json", "package-lock.json"], root).ok
  const inst = deps ? run("npm", ["install", "--no-audit", "--no-fund"], root) : { ok: true, out: "" }
  // tsc emits even on errors: keep the last good dist/ and put it back when the build fails, so no process starts on half-built code
  const keep = `${root}dist.prev`
  rmSync(keep, { recursive: true, force: true })
  cpSync(`${root}dist`, keep, { recursive: true })
  const b = inst.ok ? run("npm", ["run", "build"], root) : inst
  if (!b.ok || !head.ok) {
    rmSync(`${root}dist`, { recursive: true, force: true })
    cpSync(keep, `${root}dist`, { recursive: true })
    rmSync(keep, { recursive: true, force: true })
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('dist:tried', ?)").run(String(now)) // only a failure waits an hour: a second merge soon after a good rebuild builds at once
    if (head.ok) db.prepare("INSERT OR REPLACE INTO kv VALUES ('dist:failed-head', ?)").run(head.out)
    return { line: `dist: rebuild failed: ${(b.ok ? head : b).out.slice(-200)}`, restart: false }
  }
  rmSync(keep, { recursive: true, force: true })
  writeFileSync(`${root}${MARK}`, head.out) // tsc emits even on type errors, so only a fully successful build marks dist fresh
  return { line: "dist: rebuilt after main changed; restarting the tick on the new build", restart: true }
}
