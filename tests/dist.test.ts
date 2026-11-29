// Stale dist/: one rebuild and one restart, never mid-build, a failed build waits an hour, health warns after an hour.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-dist-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { distBehind, distCheck, staleSrc, pullMain, rebuildDue, restartServices } = await import("../src/dist.ts")
const { pipelineChecks } = await import("../src/health.ts")

const NOW = 1e12,
  SRC = NOW - 3 * 3_600_000
/** A checkout with dist/cli.js, built from commit `from` (no marker when null). */
const checkout = (from: string | null, git = true) => {
  const root = `${mkdtempSync(`${tmpdir()}/dobby-root-`)}/`
  mkdirSync(`${root}dist`)
  writeFileSync(`${root}dist/cli.js`, "")
  if (git) mkdirSync(`${root}.git`)
  if (from) writeFileSync(`${root}dist/.built-from`, from)
  return root
}
/** A fake git whose main is at `st.main` (src differs from any other commit); a failed build still emits dist/cli.js, like tsc. */
const fake =
  (calls: string[], st = { main: "bbb" }, buildOk = true) =>
  (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(" ")}`)
    if (cmd === "npm") return args[0] === "install" ? { ok: true, out: "" } : { ok: buildOk, out: buildOk ? "" : "tsc error" }
    if (args[0] === "rev-parse") return { ok: true, out: st.main }
    if (args[0] === "diff") return { ok: args[2] === st.main, out: "" }
    return { ok: true, out: String(SRC / 1000) }
  }
const builds = (calls: string[]) => calls.filter((c) => c.startsWith("npm run build")).length

test("stale dist: one rebuild and one restart; the next tick (marker = main) does nothing", () => {
  const db = open(":memory:"),
    root = checkout("aaa"),
    calls: string[] = []
  const r = distCheck(db, { root, now: NOW, run: fake(calls) })
  assert.equal(r.restart, true)
  assert.equal(readFileSync(`${root}dist/.built-from`, "utf8"), "bbb")
  assert.deepEqual(distCheck(db, { root, now: NOW + 60_000, run: fake(calls) }), { line: "", restart: false })
  assert.equal(builds(calls), 1, "built once")
})

test("no dist/ (runs src/) or a dist built from main: nothing to do", () => {
  const db = open(":memory:"),
    calls: string[] = []
  assert.equal(staleSrc(`${mkdtempSync(`${tmpdir()}/dobby-none-`)}/`, fake(calls)), null)
  assert.equal(distCheck(db, { root: checkout("bbb"), now: NOW, run: fake(calls) }).restart, false)
  assert.equal(builds(calls), 0)
})

test("npm install (dist/ but no .git, no marker): never stale, never rebuilds", () => {
  const db = open(":memory:"),
    calls: string[] = [],
    root = checkout(null, false)
  assert.equal(staleSrc(root, fake(calls)), null)
  assert.equal(distCheck(db, { root, now: NOW, run: fake(calls) }).restart, false)
  assert.deepEqual(calls, [])
})

test("a commit merged before the last build but pulled after it still counts as stale", () => {
  // Built from A at 10:00 while B (committed 9:30) was not pulled yet; main is now at B.
  const root = checkout("aaa")
  assert.equal(staleSrc(root, fake([], { main: "bbb" })), SRC)
})

test("never mid-build: a running ticket holds the rebuild", () => {
  const db = open(":memory:"),
    calls: string[] = []
  db.prepare("INSERT INTO tickets (project, title, status, created_at, updated_at) VALUES ('p', 't', 'running', '', '')").run()
  assert.equal(distCheck(db, { root: checkout("aaa"), now: NOW, run: fake(calls) }).restart, false)
  assert.equal(builds(calls), 0)
})

test("a failed build leaves dist stale (tsc still emitted), is not retried for an hour and does not restart", () => {
  const db = open(":memory:"),
    root = checkout("aaa"),
    calls: string[] = []
  const a = distCheck(db, { root, now: NOW, run: fake(calls, { main: "bbb" }, false) })
  assert.equal(a.restart, false)
  assert.match(a.line, /rebuild failed: tsc error/)
  assert.equal(staleSrc(root, fake(calls)), SRC, "still stale after the failed build")
  distCheck(db, { root, now: NOW + 60_000, run: fake(calls, { main: "bbb" }, false) })
  assert.equal(builds(calls), 1)
  distCheck(db, { root, now: NOW + 3_600_000, run: fake(calls, { main: "bbb" }, false) })
  assert.equal(builds(calls), 2)
})

test("a dist without a marker counts as stale", () => {
  assert.equal(staleSrc(checkout(null), fake([])), SRC)
})

test("health warns only when dist has been stale over 1 hour", () => {
  const db = open(":memory:"),
    env = { now: NOW, dir, claudeFound: () => true, freeGb: () => 100, persist: false }
  const dist = (staleSrc: () => number | null) => pipelineChecks(db, { ...env, staleSrc }).find((h) => h.check === "dist")!
  assert.equal(dist(() => null).ok, true)
  assert.equal(dist(() => NOW - 30 * 60_000).ok, true)
  const bad = dist(() => SRC)
  assert.equal(bad.ok, false)
  assert.match(bad.text, /over 3 hour/)
})

test("distBehind: a checkout whose dist/ predates the newest src commit is behind; a newer dist/, no dist/ or no .git is not", () => {
  const log = (sec: number) => (_cmd: string, args: string[]) => ({ ok: true, out: args[0] === "log" ? String(sec) : "" })
  const root = checkout(null),
    built = Math.floor(statSync(`${root}dist/cli.js`).mtimeMs / 1000)
  assert.equal(distBehind(root, log(built + 3600)), (built + 3600) * 1000)
  assert.equal(distBehind(root, log(built - 3600)), null, "dist is newer")
  assert.equal(distBehind(checkout(null, false), log(9e9)), null, "an npm install has no .git")
  const bare = `${mkdtempSync(`${tmpdir()}/dobby-root-`)}/`
  mkdirSync(`${bare}.git`)
  assert.equal(distBehind(bare, log(9e9)), null, "no dist/")
})

test("health warns when dist/ is older than the checkout's newest src commit", () => {
  const db = open(":memory:"),
    env = { now: NOW, dir, claudeFound: () => true, freeGb: () => 100, persist: false, staleSrc: () => null }
  const check = (distBehind: () => number | null) => pipelineChecks(db, { ...env, distBehind }).find((h) => h.check === "dist build")!
  assert.equal(check(() => null).ok, true)
  assert.equal(check(() => NOW - 1_800_000).ok, true, "a fresh merge gets the 1-hour grace the tick needs to rebuild")
  const bad = check(() => SRC)
  assert.equal(bad.ok, false)
  assert.match(bad.text, /npm run build/)
})

test("pullMain: fast-forwards main from origin at most every 5 min, never off main", () => {
  const db = open(":memory:"),
    root = checkout("aaa"),
    calls: string[] = []
  const run = (branch: string) => (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(" ")}`)
    return { ok: true, out: args[0] === "rev-parse" ? branch : "" }
  }
  pullMain(db, root, NOW, run("main"))
  assert.ok(calls.includes("git merge -q --ff-only origin/main"))
  calls.length = 0
  pullMain(db, root, NOW + 60_000, run("main"))
  assert.equal(calls.length, 0, "throttled")
  pullMain(db, root, NOW + 6 * 60_000, run("feat/x"))
  assert.ok(!calls.some((c) => c.includes("merge")), "a checkout on another branch is left alone")
})

test("a good rebuild does not hold the next one for an hour; rebuildDue stops builders only when a rebuild can run", () => {
  const db = open(":memory:"),
    root = checkout("aaa"),
    calls: string[] = [],
    st = { main: "bbb" }
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('dist:pulled', ?)").run(String(NOW + 1e9)) // no pulls in this test
  assert.equal(rebuildDue(db, root, NOW, fake(calls, st)), true)
  assert.equal(distCheck(db, { root, now: NOW, run: fake(calls, st) }).restart, true)
  assert.equal(rebuildDue(db, root, NOW, fake(calls, st)), false, "fresh after the build")
  st.main = "ccc" // another merge a minute later
  assert.equal(distCheck(db, { root, now: NOW + 60_000, run: fake(calls, st) }).restart, true)
  const failRoot = checkout("aaa")
  distCheck(db, { root: failRoot, now: NOW, run: fake(calls, st, false) })
  assert.equal(rebuildDue(db, failRoot, NOW + 60_000, fake(calls, st)), false, "a failed build does not stall builders for its hour")
})

test("restartServices: kickstarts listener and dashboard on macOS, try-restarts on Linux", () => {
  const calls: string[] = [],
    run = (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`)
      return { ok: true, out: "" }
    }
  restartServices(run, "darwin", 501)
  restartServices(run, "linux", 1000)
  assert.ok(calls.includes("launchctl kickstart -k gui/501/com.dobby.listener") && calls.includes("launchctl kickstart -k gui/501/com.dobby.dashboard"))
  assert.ok(calls.includes("launchctl kickstart -k gui/501/com.dobby.service"), "the dobby service runs the listener in its own process")
  assert.ok(calls.includes("launchctl kickstart -k gui/501/com.dobby.telegram"), "old installs: the listener's name before the rename")
  assert.ok(calls.includes("systemctl --user try-restart dobby-listener.service") && calls.includes("systemctl --user try-restart dobby.service"))
})

test("a failed build puts the last good dist/ back and a commit that failed does not stall builders again", () => {
  const db = open(":memory:"),
    root = checkout("aaa"),
    calls: string[] = [],
    st = { main: "bbb" }
  writeFileSync(`${root}dist/cli.js`, "good")
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('dist:pulled', ?)").run(String(NOW + 1e9))
  const halfBuilt = (cmd: string, args: string[]) => {
    if (cmd === "npm" && args[0] === "run") writeFileSync(`${root}dist/cli.js`, "half")
    return fake(calls, st, false)(cmd, args)
  }
  assert.equal(distCheck(db, { root, now: NOW, run: halfBuilt }).restart, false)
  assert.equal(readFileSync(`${root}dist/cli.js`, "utf8"), "good")
  assert.equal(rebuildDue(db, root, NOW + 2 * 3_600_000, fake(calls, st)), false, "same failed head")
  st.main = "ccc"
  assert.equal(rebuildDue(db, root, NOW + 2 * 3_600_000, fake(calls, st)), true, "a new commit may fix it")
})

test("dependencies install only when package.json or the lockfile changed, and a failed install is a failed build", () => {
  const db = open(":memory:"),
    calls: string[] = []
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('dist:pulled', ?)").run(String(NOW + 1e9))
  const run =
    (pkgChanged: boolean, installOk = true) =>
    (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`)
      if (cmd === "npm" && args[0] === "install") return { ok: installOk, out: installOk ? "" : "npm ERR" }
      if (args[0] === "diff" && args.includes("package.json")) return { ok: !pkgChanged, out: "" }
      return fake([], { main: "bbb" })(cmd, args)
    }
  distCheck(db, { root: checkout("aaa"), now: NOW, run: run(false) })
  assert.ok(!calls.some((c) => c.startsWith("npm install")))
  calls.length = 0
  const r = distCheck(db, { root: checkout("aaa"), now: NOW, run: run(true, false) })
  assert.match(r.line, /rebuild failed: npm ERR/)
  assert.equal(builds(calls), 0, "no build after a failed install")
})
