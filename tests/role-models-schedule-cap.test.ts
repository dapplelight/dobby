// #763: config for the model of each role, plan mode's dollar cap, and how often PM and Lead run. Offline: :memory: db, pinned config.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-rolecfg-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open } = await import("../src/db.ts")
const { config, setConfig, tzOffset, zoned } = await import("../src/config.ts")
const L = await import("../src/lib.ts")
const { leadDue } = await import("../src/graphs/lead.ts")
const { pmDue } = await import("../src/graphs/product.ts")
const pin = (extra: object) => setConfig({ ...config(), ...extra } as ReturnType<typeof config>)

test("models: unset keeps the role file's model; set overrides it for that role only", () => {
  setConfig({ ...config(), models: undefined })
  const was = L.loadRole("builder").meta.model
  assert.ok(was)
  pin({ models: { builder: "opus" } })
  assert.equal(L.loadRole("builder").meta.model, "opus")
  assert.equal(L.loadRole("coach").meta.model, "opus") // coach.md says opus already
  assert.equal(L.loadRole("lead").meta.model, "sonnet") // lead.md untouched
  setConfig()
})

test("plan spend cap: unset = always ok; daily and weekly caps stop runs on the cost of the last 24 hours / 7 days", () => {
  const db = open(":memory:")
  const now = Date.now()
  const cost = (agoH: number, usd: number) =>
    db.prepare("INSERT INTO runs (at, project, kind, ok, cost_usd) VALUES (?, 'tally', 'build', 1, ?)").run(new Date(now - agoH * 3600_000).toISOString(), usd)
  cost(1, 6)
  cost(48, 10)
  assert.equal(L.planSpendAllows(db, undefined, now).ok, true)
  assert.equal(L.planSpendAllows(db, { planDailyUsd: 7 }, now).ok, true) // $6 in 24 h
  const d = L.planSpendAllows(db, { planDailyUsd: 5 }, now)
  assert.equal(d.ok, false)
  assert.match(d.why, /\$6\.00 in 24 hours \(cap \$5\)/)
  assert.equal(L.planSpendAllows(db, { planWeeklyUsd: 20 }, now).ok, true) // $16 in 7 days
  assert.match(L.planSpendAllows(db, { planWeeklyUsd: 15 }, now).why, /\$16\.00 in 7 days/)
})

test("review budget: the pace-brake exemption still obeys the plan dollar cap", () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO runs (at, project, kind, ok, cost_usd) VALUES (?, 'tally', 'build', 1, 6)").run(new Date().toISOString())
  const brake = { ok: false, why: "weekly a day ahead of pace", cap: 100, paceBrake: true }
  const u = { fiveUsed: 0, weekUsed: 10, weekMsToReset: 3 * 86_400_000 }
  const saved = config()
  try {
    pin({ pacing: { ...saved.pacing, planDailyUsd: 5 } })
    assert.equal(L.reviewBudget(brake, u, undefined, "cap", db).ok, false)
    pin({ pacing: { ...saved.pacing, planDailyUsd: 7 } })
    assert.equal(L.reviewBudget(brake, u, undefined, "cap", db).ok, true)
  } finally {
    setConfig(saved)
  }
})

test("lead.everyMin: default 10 minutes; a longer setting holds the Lead back", () => {
  const db = open(":memory:")
  const projects = { tally: { name: "tally", paused: false, autoPromote: true } } as unknown as Parameters<typeof leadDue>[1]
  const now = Date.now()
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run("lead-at:tally", String(now - 11 * 60_000))
  assert.deepEqual(
    leadDue(db, projects, now).map((p) => p.name),
    ["tally"],
  )
  pin({ lead: { everyMin: 30 } })
  assert.deepEqual(leadDue(db, projects, now), [])
  assert.deepEqual(
    leadDue(db, projects, now + 20 * 60_000).map((p) => p.name),
    ["tally"],
  )
  setConfig()
})

test("pm.hour: default 6; PM is not due before the set hour", () => {
  const db = open(":memory:")
  const projects = { tally: { name: "tally", paused: false, areas: ["a"] } } as unknown as Parameters<typeof pmDue>[1]
  const at = Date.UTC(2026, 0, 1, 10)
  const now = at - tzOffset(at) // 10:00 in the configured zone
  assert.equal(zoned(now).getUTCHours(), 10)
  assert.deepEqual(
    pmDue(db, projects, now).map((p) => p.name),
    ["tally"],
  )
  pin({ pm: { hour: 11 } })
  assert.deepEqual(pmDue(db, projects, now), [])
  pin({ pm: { hour: 10 } })
  assert.deepEqual(
    pmDue(db, projects, now).map((p) => p.name),
    ["tally"],
  )
  setConfig()
})
