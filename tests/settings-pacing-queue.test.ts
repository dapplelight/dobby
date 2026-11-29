// Settings no other test names: pacing.staleMarginPct, pacing.staleMaxHours, pacing.limitCooldown, blockedTitles, builders.progressDays.
// Each test flips the setting and checks the behaviour changes, and that the config is put back. Offline, :memory: db.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-setpq-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")
const { queuePlace } = await import("../src/queue-place.ts")

const base = config()
/** Run `fn` with the config changed by `patch`, always putting the original back. */
const withSettings = <T>(patch: Record<string, unknown>, fn: () => T): T => {
  setConfig({ ...base, ...patch } as typeof base)
  try {
    return fn()
  } finally {
    setConfig(base)
  }
}
const h = 3600_000
const t0 = Date.parse("2026-11-10T10:00:00Z")

/** A good reading at t0 (five 40%, week 50%) and $52 spent half an hour later. Max 20x: $26 a weekly %, $2.60 a 5-hour %. */
function readingWithSpend() {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('usage:good', ?)").run(JSON.stringify({ fiveUsed: 40, fiveMsToReset: 4 * h, weekUsed: 50, weekMsToReset: 3 * 24 * h, at: t0 }))
  db.prepare("INSERT INTO runs (at,project,kind,ok,cost_usd) VALUES (?,?,?,?,?)").run(new Date(t0 + h / 2).toISOString(), "tally", "build", 1, 52)
  return db
}

test("pacing.staleMarginPct: the spend since the last reading is raised by that percent before it is converted to usage", () => {
  const at = (pct: number | undefined) =>
    withSettings({ pacing: { plan: "max20x", ...(pct === undefined ? {} : { staleMarginPct: pct }) } }, () => {
      const e = L.estimateUsage(readingWithSpend(), t0 + h)!
      return [e.fiveUsed, e.weekUsed]
    })
  assert.deepEqual(at(0), [60, 52], "$52 as spent: 20 points of the 5-hour window, 2 of the week")
  assert.deepEqual(at(100), [80, 54], "doubled to $104")
  assert.deepEqual(at(undefined), [65, 53], "default 25: $65")
})

test("pacing.staleMaxHours: a reading older than that gives no estimate; exactly that old is still used", () => {
  const est = (hours: number, ageH: number) => withSettings({ pacing: { plan: "max20x", staleMaxHours: hours } }, () => L.estimateUsage(readingWithSpend(), t0 + ageH * h))
  assert.equal(est(12, 12)?.estimatedFrom, 12 * h, "at the limit: used")
  assert.equal(est(12, 12.01), null, "just past it: none")
  assert.notEqual(est(48, 24), null, "a longer limit keeps the same reading usable")
  assert.equal(est(6, 24), null, "a shorter limit drops it")
})

test("pacing.stale 'cap' never estimates, even from a fresh reading", () => {
  assert.equal(
    withSettings({ pacing: { stale: "cap" } }, () => L.estimateUsage(readingWithSpend(), t0 + h)),
    null,
  )
})

test("pacing.limitCooldown: a limit hit holds builds until the reset; turned off, the reset is returned but nothing is held", () => {
  const now = Date.parse("2026-11-11T08:00:00Z")
  const text = "You've hit your 5-hour limit · resets 3pm (Asia/Kolkata)"
  const on = open(":memory:")
  const until = withSettings({ pacing: { limitCooldown: true } }, () => L.noteLimitHit(on, text, now))
  assert.equal(until, Date.parse("2026-11-11T09:30:00Z"))
  assert.equal(L.limitHold(on, now)?.until, until)
  assert.match(L.limitHold(on, now)!.why, /^Claude's 5-hour limit is hit; holding until it resets at \d\d:\d\d$/)

  const off = open(":memory:")
  assert.equal(
    withSettings({ pacing: { limitCooldown: false } }, () => L.noteLimitHit(off, text, now)),
    until,
    "the run still learns the reset",
  )
  assert.equal(L.limitHold(off, now), null, "but no hold is written")
  assert.equal(off.prepare("SELECT v FROM kv WHERE k='usage:limit-until'").get(), undefined)
})

test("blockedTitles: a title that says blocked waits unless the owner queued it by hand; off, the title is ignored", () => {
  const db = open(":memory:")
  const t = L.addTicket(db, { project: "alpha", title: "BLOCKED until the API ships: add export" })
  const row = () => L.getTicket(db, t.id)!
  assert.equal(
    withSettings({ blockedTitles: true }, () => L.waitsOn(db, row())),
    "its title says it is blocked; queue it yourself when it is not",
  )
  assert.equal(
    withSettings({ blockedTitles: false }, () => L.waitsOn(db, row())),
    "",
    "owner turned the title check off",
  )
  db.prepare("INSERT INTO kv VALUES (?, '1')").run(`owner-queued:${t.id}`)
  assert.equal(
    withSettings({ blockedTitles: true }, () => L.waitsOn(db, row())),
    "",
    "queued by hand: goes",
  )
})

test("blockedTitles off still honours depends_on", () => {
  const db = open(":memory:")
  const parent = L.addTicket(db, { project: "alpha", title: "parent" })
  const child = L.addTicket(db, { project: "alpha", title: "BLOCKED until parent: child" })
  db.prepare("UPDATE tickets SET depends_on=? WHERE id=?").run(parent.id, child.id)
  assert.match(
    withSettings({ blockedTitles: false }, () => L.waitsOn(db, L.getTicket(db, child.id)!)),
    /^waits for #\d+ \(parent\) to ship$/,
  )
})

test("builders.progressDays: a project onboarded within that many days shows its place in line; past it, or 0, nothing", () => {
  const NOW = Date.parse("2026-11-16T12:00:00Z")
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('onboarded:authlib', ?)").run("2026-11-12T12:00:00Z") // 4 days ago
  db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES ('authlib','x','ready','2026-11-16T10:00:00Z','2026-11-16T10:00:00Z')").run()
  const at = (days: number) => withSettings({ builders: { progressDays: days } }, () => queuePlace(db, NOW))
  assert.deepEqual(at(5), ["1 queued for authlib, waiting for a builder"])
  assert.deepEqual(at(4), [], "exactly 4 days old is no longer new")
  assert.deepEqual(at(0), [], "0 = never")
  assert.deepEqual(at(365), ["1 queued for authlib, waiting for a builder"])
})
