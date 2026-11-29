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
  for (const s of [
    "You've hit your 5-hour limit · resets 3pm (Asia/Kolkata)",
    "You’ve reached your weekly limit · resets Nov 14, 9am",
    "You've hit your Opus limit",
    "Claude AI usage limit reached|1762862400",
    "5-hour limit reached ∙ resets 1am",
  ])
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

test("status: while the hold is set the wait line replaces the limits line and its hint; no hold, the limits line stays", async () => {
  const { statusText } = await import("../src/view.ts")
  const db = open(":memory:")
  const lim = { state: "paused-week", line: "Paused at 100% of your week", week: { used: 100, cap: 100, resetsAt: 0 }, five: { used: 10, resetsAt: null } } as never
  assert.match(statusText(db, Date.now(), lim), /Paused at 100% of your week/)
  assert.doesNotMatch(statusText(db, Date.now(), lim), /Work waits/)
  const until = Date.now() + 86_400_000
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-until', ?)").run(`${until}:weekly`)
  for (const project of [undefined, "tally"]) {
    const lines = statusText(db, Date.now(), lim, project).split("\n")
    assert.equal(lines.filter((l) => /Work waits until/.test(l)).length, 1)
    assert.ok(
      lines.some((l) => l.startsWith("Work waits until your weekly limit resets, at ")),
      "the wait line is shown, ahead of the detail lines",
    )
    assert.ok(!lines.some((l) => /Paused at 100%/.test(l)))
  }
  assert.doesNotMatch(statusText(db, until + 1, lim), /Work waits/, "gone after the reset")
})

test("limit hold: no role starts a run, status and the owner message are one calm line, limit-hit runs are not build attempts", async () => {
  const db = open(":memory:")
  const { logRun } = await import("../src/db.ts")
  const pings: string[] = []
  const until = Date.now() + 3 * 86_400_000
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-until', ?)").run(`${until}:weekly`)
  let calls = 0
  const once = async () => (calls++, { ok: true, text: "fine" })
  for (const kind of ["build", "check", "lead", "lead-week", "plan", "planning", "review", "resolve", "coach", "role:qa"]) {
    const r = await L.claude(db, { project: "tally", kind, model: "haiku", prompt: "x" }, once as never, async (t: string) => void pings.push(t))
    assert.equal(r.ok, false, kind)
    assert.match(L.stopError(r)!.message, L.STOPPED, kind)
  }
  assert.equal(calls, 0, "no run started while the hold is set")
  assert.equal((db.prepare("SELECT COUNT(*) n FROM runs").get() as { n: number }).n, 0, "nothing logged as a run")
  const line = L.limitWaitLine(L.limitHold(db)!) // the one line statusText and the owner message show
  assert.match(line, /^Work waits until your weekly limit resets, at \d{4}-\d{2}-\d{2} \d{2}:\d{2} /)
  // a real run that ends on the limit: failed, tagged, and not counted as a build attempt
  db.prepare("DELETE FROM kv WHERE k='usage:limit-until'").run()
  const hit = async (d: typeof db) => (logRun(d, { project: "tally", kind: "build", ticket: 7, model: "m", ok: true }), { ok: true, text: "You've hit your weekly limit · resets 9am (UTC)" })
  const r = await L.claude(db, { project: "tally", kind: "build", ticket: 7, model: "m", prompt: "x" }, hit as never, async (t: string) => void pings.push(t))
  assert.equal(r.ok, false)
  assert.equal(pings.length, 1)
  assert.match(pings[0], /^⏳ Work waits until your weekly limit resets, at /)
  assert.equal(L.buildsUsed(db, 7), 0, "the limit-hit run is not a build attempt")
  const row = db.prepare("SELECT ok, reason FROM runs WHERE ticket=7").get() as { ok: number; reason: string }
  assert.deepEqual([row.ok, row.reason.startsWith("plan limit hit")], [0, true])
})

test("limit-hit tagging touches only this run's row, not another ticket's build that finished meanwhile", async () => {
  const db = open(":memory:")
  const { logRun } = await import("../src/db.ts")
  const hit = async (d: typeof db) => {
    logRun(d, { project: "tally", kind: "build", ticket: 9, model: "m", ok: true }) // builder B finishes while A runs
    logRun(d, { project: "tally", kind: "build", ticket: 5, model: "m", ok: true })
    return { ok: true, text: "You've hit your weekly limit · resets 9am (UTC)" }
  }
  await L.claude(db, { project: "tally", kind: "build", ticket: 5, model: "m", prompt: "x" }, hit as never, async () => {})
  const ok = (t: number) => db.prepare("SELECT ok, reason FROM runs WHERE ticket=?").get(t) as { ok: number; reason: string | null }
  assert.deepEqual([ok(9).ok, ok(9).reason], [1, null], "the other build keeps its result")
  assert.equal(ok(5).ok, 0)
})

test("limit hold: front-desk and doctor still answer; a later reset pings again; limitCooldown=false sets no hold and no ping", async () => {
  const db = open(":memory:")
  let calls = 0
  const ok = async () => (calls++, { ok: true, text: "fine" })
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('usage:limit-until', ?)").run(`${Date.now() + 3600_000}:weekly`)
  for (const kind of ["front-desk", "doctor"]) assert.equal((await L.claude(db, { project: "tally", kind, model: "haiku", prompt: "x" }, ok as never)).ok, true, kind)
  assert.equal(calls, 2, "both ran during the hold")

  const pings: string[] = []
  const say = async (t: string) => void pings.push(t)
  const hit = (when: string) => async () => ({ ok: true, text: `You've hit your weekly limit · resets ${when} (UTC)` })
  db.prepare("DELETE FROM kv WHERE k='usage:limit-until'").run()
  await L.claude(db, { project: "tally", kind: "check", model: "haiku", prompt: "x" }, hit("11pm") as never, say)
  await L.claude(db, { project: "tally", kind: "check", model: "haiku", prompt: "x" }, hit("11pm") as never, say)
  assert.equal(pings.length, 1, "same reset: one ping")
  db.prepare("DELETE FROM kv WHERE k='usage:limit-until'").run()
  await L.claude(db, { project: "tally", kind: "check", model: "haiku", prompt: "x" }, hit("Dec 30, 9am") as never, say)
  assert.equal(pings.length, 2, "a later reset: a new ping")
  assert.match(pings[1], /^⏳ Work waits until your weekly limit resets, at /)

  const { config, setConfig } = await import("../src/config.ts")
  setConfig({ ...config(), pacing: { ...config().pacing, limitCooldown: false } })
  try {
    const off = open(":memory:")
    const r = await L.claude(off, { project: "tally", kind: "check", model: "haiku", prompt: "x" }, hit("11pm") as never, say)
    assert.equal(r.ok, false, "the run still stops")
    assert.equal(L.limitHold(off), null, "no hold")
    assert.equal(pings.length, 2, "no wait ping")
  } finally {
    setConfig(undefined)
  }
})
