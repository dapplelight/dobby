// #910: builder caps from config, and no new builder while free memory is low.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-builder-cap-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { builderCap, capLine, diskHold, diskHoldLine, loadHold, memHoldLine, memoryHold, parseFreePct, parseSwapGb } = await import("../src/builders.ts")

test("disk floor: 0.3 GB free is held with the notice text, first is true once; 3 GB free (the default floor) is not held", () => {
  const db = open(":memory:")
  assert.deepEqual(diskHold(db, undefined, 3), { why: "", first: false }, "exactly the default floor of 3 GB passes")
  const a = diskHold(db, undefined, 0.3)
  assert.equal(a.why, "disk: 0.3 GB free, builds held; free space or lower build.minFreeGb")
  assert.equal(a.first, true)
  assert.equal(diskHold(db, undefined, 0.3).first, false, "the same hold does not announce again")
  assert.equal(diskHold(db, 0.1, 0.3).why, "", "a lower floor lets builds go")
  assert.equal(diskHold(db, undefined, 0.2).first, true, "a new hold after space came back announces again")
})

test("caps: read from config, 4, and 6 in quiet hours, by default", () => {
  assert.equal(builderCap(undefined, 12), 4)
  assert.equal(builderCap(undefined, 2), 6)
  assert.equal(builderCap({ max: 2, maxQuietHours: 3 }, 12), 2)
  assert.equal(builderCap({ max: 2, maxQuietHours: 3 }, 23), 3, "23:00 is in quiet hours")
  assert.equal(builderCap({ max: 2 }, 7), 6, "a missing quiet-hours cap keeps its default")
})

test("a disk hold shows in status until space is back", () => {
  const db = open(":memory:")
  assert.deepEqual(diskHoldLine(db), [])
  const { why } = diskHold(db, undefined, 0.3)
  assert.deepEqual(diskHoldLine(db), [`💾 Held: ${why}`])
  diskHold(db, undefined, 50)
  assert.deepEqual(diskHoldLine(db), [])
})

test("free memory: macOS memory_pressure and Linux /proc/meminfo", () => {
  assert.equal(parseFreePct("The system has 17179869184 ...\nSystem-wide memory free percentage: 73%\n"), 73)
  assert.equal(parseFreePct("MemTotal:       16000000 kB\nMemFree: 100 kB\nMemAvailable:    4000000 kB\n"), 25)
  assert.equal(parseFreePct("nothing useful"), null)
})

test("low free memory holds the next builder and says why in status; enough memory clears it", () => {
  const db = open(":memory:")
  assert.equal(memoryHold(db, 25, 40, 1000), "")
  assert.deepEqual(memHoldLine(db, 1000), [])
  const why = memoryHold(db, 25, 12, 1000)
  assert.match(why, /free memory 12% is under 25%/)
  assert.deepEqual(memHoldLine(db, 2000), [`🧠 Held: ${why}`])
  assert.deepEqual(memHoldLine(db, 1000 + 16 * 60_000), [], "an old hold is not shown")
  assert.equal(memoryHold(db, 25, 30, 3000), "")
  assert.deepEqual(memHoldLine(db, 3000), [], "cleared once memory is back")
})

test("load: high CPU load or swap holds new starts, low load lets them go, day and night alike", () => {
  const db = open(":memory:")
  assert.equal(loadHold(db, undefined, { perCore: 2.5, swapGb: 4 }), "", "exactly the defaults (2.5 per core, 4 GB) pass")
  assert.equal(loadHold(db, undefined, { perCore: 4.5, swapGb: 0 }), "holding: load 4.5 per core (over builders.maxLoadPerCore 2.5)")
  assert.match(loadHold(db, undefined, { perCore: 0.5, swapGb: 6 }), /^holding: swap 6\.0 GB \(over builders\.maxSwapGb 4\)/)
  assert.equal(loadHold(db, { maxLoadPerCore: 5 }, { perCore: 4.5, swapGb: 0 }), "", "a higher config limit lets builds go")
  assert.equal(loadHold(db, { maxSwapGb: 8 }, { perCore: 0.5, swapGb: 6 }), "")
  assert.equal(db.prepare("SELECT 1 FROM kv WHERE k='load:hold'").get(), undefined, "cleared once load is back")
  assert.equal(parseSwapGb("vm.swapusage: total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)"), 1)
  assert.equal(parseSwapGb("SwapTotal:  8388608 kB\nSwapFree:  4194304 kB\n"), 4)
})

test("status shows the cap in force and what load limits it to", () => {
  const db = open(":memory:")
  const cfg = { max: 4, maxQuietHours: 7 }
  assert.deepEqual(capLine(db, cfg, 2, 1000), ["🔧 Builders: night cap 7"], "low load: the cap alone")
  assert.deepEqual(capLine(db, cfg, 12, 1000), ["🔧 Builders: day cap 4"])
  for (let i = 0; i < 5; i++) db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES ('p','t','running',datetime('now'),datetime('now'))").run()
  loadHold(db, undefined, { perCore: 4.5, swapGb: 0 }, 1000)
  assert.deepEqual(capLine(db, cfg, 2, 2000), ["🔧 Builders: night cap 7, load-limited to 5 (holding: load 4.5 per core (over builders.maxLoadPerCore 2.5))"])
  assert.match(capLine(db, cfg, 12, 2000)[0], /day cap 4, load-limited to 4 /, "never above the day ceiling")
  assert.deepEqual(capLine(db, cfg, 2, 1000 + 16 * 60_000), ["🔧 Builders: night cap 7"], "an old hold is not shown")
})
