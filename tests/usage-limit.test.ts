// Claude's plan limit in a run's answer (11 Nov: a tester's "You've hit your 5-hour limit" counted as a test failure): the run stops
// untouched, and builds and reviews hold until the reset it names. Offline: claude faked.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-limit-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")

test("outOfUsage: any window and either wording; a long answer that quotes it is real work", () => {
  for (const s of ["You've hit your 5-hour limit · resets 3pm (Asia/Kolkata)", "You’ve reached your weekly limit · resets Nov 14, 9am", "You've hit your Opus limit", "Claude AI usage limit reached|1762862400", "5-hour limit reached ∙ resets 1am"])
    assert.equal(L.outOfUsage({ ok: true, text: s }), true, s)
  assert.equal(L.outOfUsage({ ok: true, text: `{"pass": false, "reason": "tests fail"}` }), false)
  assert.equal(L.outOfUsage({ ok: true, text: `${"x".repeat(500)} You've hit your 5-hour limit` }), false)
  assert.match(L.stopError({ ok: false, text: "You've hit your 5-hour limit" })!.message, L.STOPPED)
  assert.equal(L.stopError({ ok: false, reason: "unparsable output" }), null)
})

test("limitResetAt: clock time with or without a zone, a date, epoch seconds; unreadable = an hour", () => {
  const now = Date.parse("2026-11-11T08:00:00Z") // 13:30 in Kolkata
  assert.equal(new Date(L.limitResetAt("resets 3pm (Asia/Kolkata)", now)).toISOString(), "2026-11-11T09:30:00.000Z")
  assert.equal(new Date(L.limitResetAt("resets 1:15pm (Asia/Kolkata)", now)).toISOString(), "2026-11-12T07:45:00.000Z", "past today = tomorrow")
  assert.equal(new Date(L.limitResetAt("You've hit your 5-hour limit · resets 4:30am (Asia/Calcutta)", now)).toISOString(), "2026-11-11T23:00:00.000Z", "an alias zone name, as the live runs say it")
  assert.equal(new Date(L.limitResetAt("resets Nov 14, 9am (UTC)", now)).toISOString(), "2026-11-14T09:00:00.000Z")
  assert.equal(L.limitResetAt("usage limit reached|1762862400", now), 1762862400_000)
  assert.equal(L.limitResetAt("You've hit your limit", now), now + 3600_000)
})

test("claude(): a limit answer fails the run with Claude's words, holds until the reset, and tells the owner once", async () => {
  const db = open(":memory:")
  const pings: string[] = []
  const once = async () => ({ ok: true, text: "You've hit your 5-hour limit · resets 11pm (UTC)" })
  const o = { project: "tally", kind: "check", model: "haiku", prompt: "x" }
  const r = await L.claude(db, o, once as never, async (t: string) => void pings.push(t))
  assert.deepEqual([r.ok, r.text], [false, ""])
  assert.match(L.stopError(r)!.message, /^Claude is out of usage/)
  const h = L.limitHold(db)!
  assert.ok(h.until > Date.now())
  assert.match(h.why, /5-hour limit is hit/)
  await L.claude(db, o, once as never, async (t: string) => void pings.push(t))
  assert.equal(pings.length, 1, "one message per reset")
  assert.equal(L.limitHold(db, h.until + 1), null, "lifted at the reset")
})

test("runErrors: the same error N times in a row holds that kind of run, tells once, lifts after the cooldown or a config change", async () => {
  const { config, setConfig } = await import("../src/config.ts")
  setConfig({ ...config(), runErrors: { repeat: 3, cooldownMin: 60 } })
  const db = open(":memory:")
  const told: string[] = []
  const ping = async (t: string) => void told.push(t)
  const t0 = Date.UTC(2026, 0, 5, 12)
  await L.noteRunError(db, "plan", { ok: false, reason: "API Error 400 on request 123" }, ping, t0)
  await L.noteRunError(db, "plan", { ok: true }, ping, t0) // a success resets the count
  for (let i = 0; i < 2; i++) await L.noteRunError(db, "plan", { ok: false, reason: `API Error 400 on request ${i}` }, ping, t0)
  assert.equal(L.runErrorHold(db, "plan", t0), null)
  await L.noteRunError(db, "plan", { ok: false, reason: "API Error 400 on request 99" }, ping, t0) // ids differ: same error
  assert.match(L.runErrorHold(db, "plan", t0 + 1) ?? "", /3 times in a row/)
  assert.equal(L.runErrorHold(db, "review", t0 + 1), null, "other kinds still run")
  assert.equal(told.length, 1)
  assert.equal(L.runErrorHold(db, "plan", t0 + 61 * 60_000), null, "cooled down")
  for (let i = 0; i < 3; i++) await L.noteRunError(db, "plan", { ok: false, reason: "boom" }, ping, t0)
  setConfig({ ...config(), runErrors: { repeat: 4, cooldownMin: 60 } })
  assert.equal(L.runErrorHold(db, "plan", t0 + 1), null, "the config changed: try again")
  setConfig(undefined)
})

test("claude(): review and resolve runs spawn nothing while the limit hold lasts, and run again after the reset", async () => {
  const db = open(":memory:")
  let calls = 0
  const once = async () => (calls++, { ok: true, text: "fine" })
  const until = Date.now() + 3600_000
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-until', ?)").run(`${until}:5-hour`)
  for (const kind of ["review", "review-gate", "review-resolve", "review-prove", "review-chat", "resolve"]) {
    const r = await L.claude(db, { project: "tally", kind, model: "haiku", prompt: "x" }, once as never)
    assert.equal(r.ok, false, kind)
    assert.match(L.stopError(r)!.message, L.STOPPED, kind)
  }
  assert.equal(calls, 0, "no claude call during the hold")
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-until', ?)").run(`${Date.now() - 1}:5-hour`)
  const r = await L.claude(db, { project: "tally", kind: "resolve", model: "sonnet", prompt: "x" }, once as never)
  assert.equal(r.ok, true)
  assert.equal(calls, 1, "after the reset it runs")
})
