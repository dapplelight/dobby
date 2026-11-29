// After an update (#2605): a changed default for a setting the owner has not set keeps its old value until they say yes; autoUpdate takes on | ask | off.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-defaults-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { autoUpdateMode, loadConfig, setDefaultPins } = await import("../src/config.ts")
const { acceptDefaults, changeNote, defaultsCheck, pendingDefaults, snapshot } = await import("../src/defaults-note.ts")
const { approveUpdate, updateCheck, updateLine } = await import("../src/update.ts")

const ownerFile = `${dir}/config.json`
const load = () => loadConfig({ private: ownerFile, repo: `${dir}/none.json` }).config
const owner = (o: object) => writeFileSync(ownerFile, JSON.stringify(o))

test("autoUpdate: on | ask | off, and true/false still mean on/off", () => {
  assert.deepEqual(
    [undefined, true, "on", false, "off", "ask"].map((v) => autoUpdateMode({ autoUpdate: v as never })),
    ["on", "on", "on", "off", "off", "ask"],
  )
  for (const v of [true, false, "on", "ask", "off"]) {
    owner({ autoUpdate: v })
    assert.equal(autoUpdateMode(load()), v === true ? "on" : v === false ? "off" : v)
  }
  owner({ autoUpdate: "maybe" })
  const l = loadConfig({ private: ownerFile, repo: `${dir}/none.json` })
  assert.ok(
    l.warnings.some((w) => w.includes("autoUpdate")),
    "a bad value is refused with a warning",
  )
  assert.equal(autoUpdateMode(l.config), "on")
})

test("the shipped snapshot lists defaults and leaves machine-specific ones out", () => {
  const s = snapshot()
  assert.equal(s["quietHours.start"], 23)
  assert.equal(s["autoUpdate"], "on")
  assert.ok(!("timezone" in s) && !Object.keys(s).some((k) => k.startsWith("paths.")))
  assert.ok(!("safety.everyMerge" in s), "follows safety.preset: never kept as a pin")
})

test("a kept value accepted from another process reaches config() within a second", async () => {
  const { config, baseConfig } = await import("../src/config.ts")
  const before = config().quietHours.start
  const db = open(`${dir}/pins.db`)
  db.close() // the process's handle closes (a short open()/close() in a running listener): the reader must not depend on it
  const other = open(`${dir}/pins.db`) // the CLI's own handle, opened after the reader was registered
  other.prepare("INSERT OR REPLACE INTO kv VALUES ('defaults:keep', ?)").run(JSON.stringify({ "quietHours.start": 5 }))
  const real = Date.now
  try {
    Date.now = () => real() + 5000
    assert.equal(baseConfig().quietHours.start, 5, "the running process picks up the kept value")
    other.prepare("DELETE FROM kv WHERE k='defaults:keep'").run()
    Date.now = () => real() + 10_000
    assert.equal(config().quietHours.start, before, "and the accept")
  } finally {
    Date.now = real
    setDefaultPins({})
  }
  other.close()
})

test("a changed default keeps the old value until the owner says yes; set settings are never touched; the config file is never written", () => {
  const db = open(":memory:")
  const old = { "quietHours.start": 22, "quietHours.end": 7, eveningPostHour: 20, "gone.key": 1 }
  const now = { "quietHours.start": 23, "quietHours.end": 8, eveningPostHour: 20, "brand.new": 1 }
  const file = JSON.stringify({ quietHours: { end: 6 } })
  writeFileSync(ownerFile, file)
  assert.deepEqual(defaultsCheck(db, { version: "1.0.0", now: old }), [], "first run: nothing to compare")
  assert.deepEqual(defaultsCheck(db, { version: "1.0.0", now }), [], "same version: not compared again")
  const set = (k: string) => k === "quietHours.end" // the owner set it
  const ch = defaultsCheck(db, { version: "1.1.0", now, set })
  assert.deepEqual(ch, [{ key: "quietHours.start", was: 22, now: 23 }], "owner-set, unchanged and new settings are left out")
  const c = load()
  assert.equal(c.quietHours.start, 22, "old default kept")
  assert.equal(c.quietHours.end, 6, "the owner's own value wins")
  assert.match(changeNote(ch, "1.1.0"), /quietHours\.start: was 22, now 23/)
  assert.deepEqual(pendingDefaults(db).length, 1)
  assert.equal(readFileSync(ownerFile, "utf8"), file, "the owner's config file is untouched")
  // a later release changing the default again does not replace the kept old value
  assert.deepEqual(defaultsCheck(db, { version: "1.2.0", now: { ...now, "quietHours.start": 21 }, set }), [])
  assert.equal(load().quietHours.start, 22)
  // the yes
  assert.throws(() => acceptDefaults(db, ["eveningPostHour"]), /not waiting for a yes/)
  assert.deepEqual(acceptDefaults(db), ["quietHours.start"])
  assert.equal(load().quietHours.start, 23, "new default after the yes")
  assert.deepEqual(pendingDefaults(db), [])
  setDefaultPins({})
})

test("autoUpdate ask: the note is posted once, nothing installs until the yes", () => {
  const db = open(":memory:")
  const calls: string[][] = []
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    return { ok: true, out: "0.2.0" }
  }
  const root = `${mkdtempSync(`${tmpdir()}/dobby-pkg-`)}/`
  writeFileSync(`${root}package.json`, JSON.stringify({ name: "dobby-ai", version: "0.1.0" }))
  const posts: string[] = []
  const o = { ask: true, run, root, post: (t: string) => void posts.push(t) }
  assert.match(updateCheck(db, { ...o, now: 1e12 }), /waiting for your yes/)
  assert.equal(posts.length, 1)
  assert.match(posts[0], /Dobby 0\.2\.0 is out.*dobby update yes/)
  assert.match(updateLine(db)[0], /dobby update yes/)
  assert.equal(updateCheck(db, { ...o, now: 1e12 + 86_400_001 }), "", "asked about this version already")
  assert.equal(posts.length, 1)
  assert.ok(!calls.some((c) => c[1] === "i"), "not installed without the yes")
  assert.match(approveUpdate(db), /will install on the next tick/)
  assert.match(updateCheck(db, { ...o, now: 1e12 + 86_400_002 }), /installed Dobby 0\.2\.0/)
  assert.deepEqual(calls.at(-1), ["npm", "i", "-g", "dobby-ai@0.2.0"])
  assert.equal(approveUpdate(db), "No update is waiting for a yes.")
})
