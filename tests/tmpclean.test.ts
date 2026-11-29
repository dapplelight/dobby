// Temp dir leaks (#1815): a step's TMPDIR is removed when it ends, and the hourly sweep deletes only old Dobby-named entries.
import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, mkdirSync, rmSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "foreman-tmpclean-"))
process.env.DOBBY_DIR ??= dir
process.env.DOBBY_SECRETS ??= join(dir, "secrets.env")
process.env.DOBBY_BUILDER_SANDBOX = "off" // plain run: the sandbox itself is not what is tested here
const { stepSh, stepCommand, stepTmpDir } = await import("../src/lib.ts")
const { sandboxTmpDir } = await import("../src/sandbox.ts")
const { sweepTmp, tmpLine } = await import("../src/tmpclean.ts")

const wt = () => mkdtempSync(join(tmpdir(), "foreman-tmpclean-wt-"))
const SHOW = 'echo "TMP=$TMPDIR"; touch "$TMPDIR/leftover"'
const tmpOf = (out: string) => out.match(/TMP=(\S+)/)![1]

test("a passing step gets its own TMPDIR and it is gone afterwards", async () => {
  const w = wt()
  const r = await stepSh(SHOW, w, "verify")
  assert.ok(r.ok, r.out)
  const t = tmpOf(r.out)
  assert.ok(t.startsWith(sandboxTmpDir()), `${t} is inside the sandbox temp dir`)
  assert.equal(existsSync(t), false)
})

test("a failing step's TMPDIR is gone too", async () => {
  const w = wt()
  const r = await stepSh(`${SHOW}; exit 3`, w, "verify")
  assert.equal(r.ok, false)
  assert.equal(existsSync(tmpOf(r.out)), false)
})

test("build.stepTmp shared: the step keeps the machine's TMPDIR", async () => {
  const { setConfig, config } = await import("../src/config.ts")
  const prev = config()
  setConfig({ ...prev, build: { ...prev.build, stepTmp: "shared" } })
  try {
    const r = await stepSh('echo "TMP=$TMPDIR"', wt(), "verify")
    assert.equal(tmpOf(r.out), process.env.TMPDIR ?? "")
  } finally {
    setConfig(undefined)
  }
})

test("the step TMPDIR keeps the sandbox socket path under the unix limit, whatever the project name or ticket id", async () => {
  const w = join(wt(), "a-very-long-project-name-with-many-words-1234567890-ticket-99999999")
  mkdirSync(w)
  const r = await stepSh(`echo "TMP=$TMPDIR"`, w, "verify")
  assert.ok(Buffer.byteLength(`${tmpOf(r.out)}/srt-mux-9999999-0.sock`) < 104, r.out)
  const t = stepTmpDir()
  try {
    assert.ok(Buffer.byteLength(`${t}/srt-mux-9999999-0.sock`) < 104)
  } finally {
    rmSync(t, { recursive: true })
  }
})

test("a temp root that would push the socket path over the limit fails fast with a clear message", () => {
  assert.throws(() => stepTmpDir(join(tmpdir(), "x".repeat(90))), /too long.*socket path.*limit is 103.*sandboxTmpDir/)
})

test("sandboxed steps move TMPDIR inside the sandbox too (the runner sets its own)", () => {
  const c = stepCommand("true", wt(), "verify", true, true, "/s/tmp-x")
  assert.equal(c.env?.TMPDIR, "/s/tmp-x")
  assert.match(c.args.at(-1)!, /export TMPDIR='\/s\/tmp-x'; true$/)
})

test("sweepTmp deletes only old Dobby-named entries, never a running build's", () => {
  const root = mkdtempSync(join(tmpdir(), "foreman-tmpclean-root-")),
    now = Date.now(),
    old = new Date(now - 7 * 3_600_000),
    fresh = new Date(now - 3_600_000)
  const make = (name: string, when: Date) => {
    const p = join(root, name)
    mkdirSync(p)
    writeFileSync(join(p, "f"), "x")
    utimesSync(p, when, when)
  }
  for (const n of ["dobby-detect-a1", "yarn-1234-b2", "dobby-builder-app-7"]) make(n, old)
  for (const n of ["dobby-run-fresh", "other-old", "notdobby-old", "claude-cache"]) make(n, n.endsWith("fresh") ? fresh : old)
  const r = sweepTmp(root, 6, now, (n) => n === "dobby-builder-app-7")
  assert.deepEqual(readdirSync(root).sort(), ["claude-cache", "dobby-builder-app-7", "dobby-run-fresh", "notdobby-old", "other-old"])
  assert.deepEqual(r, { removed: 2, left: 5 })
  assert.equal(sweepTmp(root, 0, now).removed, 0, "0 hours = keep all")
  assert.deepEqual(sweepTmp(join(root, "missing"), 6, now), { removed: 0, left: 0 })
})

test("sweepTmp also takes the folders Dobby's tests make; tmpPrefixes overrides the list", () => {
  const root = mkdtempSync(join(tmpdir(), "foreman-tmpclean-root-")),
    now = Date.now(),
    old = new Date(now - 7 * 3_600_000)
  const names = ["builder-tc-x1", "skip-hooks-x2", "foreman-scout-x3", "foreman-review-x4", "keep-me"]
  for (const n of names) {
    const p = join(root, n)
    mkdirSync(p)
    utimesSync(p, old, old)
  }
  assert.equal(sweepTmp(root, 6, now, undefined, ["keep-"]).removed, 1)
  assert.deepEqual(sweepTmp(root, 6, now), { removed: 4, left: 0 })
})

test("the default sweep covers /tmp/claude and /tmp/claude-<uid>; sandboxTmpDir config (string or list) overrides", async () => {
  const { setConfig, config } = await import("../src/config.ts")
  const { sandboxTmpDirs } = await import("../src/sandbox.ts")
  if (process.platform !== "win32") assert.deepEqual(sandboxTmpDirs(), ["/tmp/claude", `/tmp/claude-${process.getuid!()}`])
  const prev = config()
  try {
    setConfig({ ...prev, sandboxTmpDir: ["/a", "/b"] })
    assert.deepEqual(sandboxTmpDirs(), ["/a", "/b"])
    setConfig({ ...prev, sandboxTmpDir: "/c" })
    assert.deepEqual(sandboxTmpDirs(), ["/c"])
  } finally {
    setConfig(undefined)
  }
})

test("status shows the temp entry count only past 5,000", async () => {
  const { open } = await import("../src/db.ts")
  const db = open()
  const put = (n: number) => db.prepare("INSERT OR REPLACE INTO kv VALUES ('tmp:count', ?)").run(JSON.stringify({ n, dir: "/tmp/claude" }))
  assert.deepEqual(tmpLine(db), [])
  put(5000)
  assert.deepEqual(tmpLine(db), [])
  put(51076)
  assert.match(tmpLine(db)[0], /51,076 entries in \/tmp\/claude/)
})
