// config `usageAlerts` (costMultiple, minTickets, buildFails, contextWasteTokens) and `usageReport` (shortRunTurns, review.capUsd) settings that no other test names.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { afterEach, test } from "node:test"

const base = mkdtempSync(`${tmpdir()}/dobby-settings-usage-`)
Object.assign(process.env, { HOME: base, DOBBY_DIR: base, DOBBY_SECRETS: `${base}/s.txt`, DOBBY_PROJECTS: `${base}/drafts`, DOBBY_CONFIG: `${base}/config.json` })
writeFileSync(`${base}/s.txt`, "")
;(mkdirSync(`${base}/drafts`), mkdirSync(`${base}/projs`))
writeFileSync(`${base}/config.json`, JSON.stringify({ paths: { projects: `${base}/projs` } }))
const { open, logRun } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const L = await import("../src/lib.ts")
const U = await import("../src/usage.ts")
const { ensure } = await import("../src/usage.ts")
const { overspend } = await import("../src/usage-overspend.ts")
const { usageReview } = await import("../src/usage-review.ts")

const c0 = config()
afterEach(() => setConfig(c0))
const alerts = (usageAlerts: object) => setConfig({ ...c0, usageAlerts })

/** Shipped size-S tickets that each cost the given dollars, plus one running ticket (id 99) whose spend is `cost`. */
function peersAndRunning(peerCosts: number[], cost: number) {
  const db = open(":memory:")
  const ticket = (id: number, status: string) => db.prepare("INSERT INTO tickets (id,project,title,size,status,created_at,updated_at) VALUES (?,?,?,?,?,'x','x')").run(id, "tally", "t", "S", status)
  peerCosts.forEach((usd, i) => {
    ticket(i + 1, "shipped")
    logRun(db, { project: "tally", kind: "build", ticket: i + 1, ok: true, cost_usd: usd })
  })
  ticket(99, "running")
  logRun(db, { project: "tally", kind: "check", ticket: 99, ok: true, cost_usd: cost })
  return db
}
const costAlerts = async (db: ReturnType<typeof open>) => {
  const told: string[] = []
  await L.usageAlerts(db, { kind: "check", ticket: 99 }, async (t) => void told.push(t))
  return told
}

test("usageAlerts.costMultiple: a ticket must pass this many times its size's median to be flagged", async () => {
  alerts({ enabled: true, costMultiple: 2 })
  assert.match((await costAlerts(peersAndRunning([1, 1, 1, 1, 1], 2.5)))[0], /^💸 Ticket #99 has cost \$2\.50, over 2x the median \$1\.00 for a S ticket/)
  assert.deepEqual(await costAlerts(peersAndRunning([1, 1, 1, 1, 1], 2)), [], "exactly 2x is not over it")
  alerts({ enabled: true, costMultiple: 5 })
  assert.deepEqual(await costAlerts(peersAndRunning([1, 1, 1, 1, 1], 4)), [], "4x is under a 5x line")
  assert.equal((await costAlerts(peersAndRunning([1, 1, 1, 1, 1], 5.5))).length, 1)
})

test("usageAlerts.minTickets: no cost alert until this many shipped tickets of the size exist to compare with", async () => {
  alerts({ enabled: true, minTickets: 3 })
  assert.deepEqual(await costAlerts(peersAndRunning([1, 1], 9)), [], "2 peers is under 3")
  assert.equal((await costAlerts(peersAndRunning([1, 1, 1], 9))).length, 1)
  alerts({ enabled: true, minTickets: 6 })
  assert.deepEqual(await costAlerts(peersAndRunning([1, 1, 1, 1, 1], 9)), [], "5 peers is under 6")
})

test("usageAlerts.buildFails: the alert fires on the run that makes the streak exactly this long, once", async () => {
  const told: string[] = []
  const ping = async (t: string) => void told.push(t)
  alerts({ enabled: true, buildFails: 2 })
  const db = open(":memory:")
  const fail = async () => {
    logRun(db, { project: "tally", kind: "build", ok: false, reason: "tests fail" })
    await L.usageAlerts(db, { kind: "build" }, ping)
  }
  await fail()
  assert.deepEqual(told, [], "one failure is not a streak of 2")
  await fail()
  assert.deepEqual(told, ["🚨 2 builds failed in a row. Check the last runs before more tokens go to waste."])
  await fail()
  assert.equal(told.length, 1, "the third failure is the same streak")
  logRun(db, { project: "tally", kind: "build", ok: true })
  await fail()
  assert.equal(told.length, 1, "a pass broke the streak: one new failure is not 2 yet")
  await fail()
  assert.equal(told.length, 2, "a new streak of 2 alerts again")
})

test("usageAlerts.contextWasteTokens: a successful run counts as waste once its biggest prompt passes this", () => {
  const db = open(":memory:")
  logRun(db, { project: "tally", kind: "design", ok: true, cost_usd: 2, peak_context: 250_000 })
  logRun(db, { project: "tally", kind: "design", ok: true, cost_usd: 3, peak_context: 60_000 })
  assert.deepEqual(
    U.wasteByRole(db, "2000-01-01").map((w) => [w.kind, w.what, w.usd, w.runs]),
    [["design", "successful runs over 200k context", 2, 1]],
    "default 200k",
  )
  alerts({ contextWasteTokens: 50_000 })
  assert.deepEqual(
    U.wasteByRole(db, "2000-01-01").map((w) => [w.kind, w.what, w.usd, w.runs]),
    [["design", "successful runs over 50k context", 5, 2]],
  )
  alerts({ contextWasteTokens: 300_000 })
  assert.deepEqual(U.wasteByRole(db, "2000-01-01"), [], "no run is that big")
})

test("usageReport.shortRunTurns: the setup-cost section counts runs of this many turns or fewer", () => {
  const db = open(":memory:")
  ensure(db)
  const at = new Date(Date.now() - 3_600_000).toISOString()
  logRun(db, { project: "tally", kind: "build", ok: true, model: "claude-sonnet-5-5", cost_usd: 1, turns: 3, first_turn_cache_write: 10_000 }, at)
  logRun(db, { project: "tally", kind: "check", ok: true, model: "claude-sonnet-5-5", cost_usd: 1, turns: 8, first_turn_cache_write: 10_000 }, at)
  const section = () =>
    overspend(db, 7, `${base}/none.json`)
      .split("\n")
      .filter((l) => /^4\. |^ {2}(build|check) \(/.test(l))
  assert.match(section()[0], /^4\. Fixed setup cost of short runs \(5 turns or fewer\)/)
  assert.deepEqual(
    section()
      .slice(1)
      .map((l) => l.trim().split(":")[0]),
    ["build (claude-sonnet-5-5)"],
    "default 5: only the 3-turn run",
  )
  setConfig({ ...c0, usageReport: { shortRunTurns: 10 } })
  assert.match(section()[0], /\(10 turns or fewer\)/)
  assert.deepEqual(
    section()
      .slice(1)
      .map((l) => l.trim().split(":")[0])
      .sort(),
    ["build (claude-sonnet-5-5)", "check (claude-sonnet-5-5)"],
  )
  setConfig({ ...c0, usageReport: { shortRunTurns: 2 } })
  assert.deepEqual(section().slice(1), [], "no run has 2 turns or fewer")
})

test("usageReport.review.capUsd: the weekly review run is capped at this many dollars, and the card says so", async () => {
  const db = open(":memory:"),
    calls: string[][] = [],
    sent: string[] = []
  const ask = (async (_db: unknown, o: { kind: string; args: string[] }) => {
    calls.push(o.args)
    logRun(db, { project: "dobby", kind: o.kind, ok: true, model: "sonnet", cost_usd: 0.75 })
    return { ok: true, text: "" }
  }) as never
  const say = (async (text: string) => {
    sent.push(text)
  }) as never
  await usageReview(db, { ask, say })
  assert.deepEqual(calls[0].slice(-2), ["--max-budget-usd", "1"], "default cap")
  assert.match(sent[0], /cost \$0\.75 \(cap \$1\.00\)/)
  setConfig({ ...c0, usageReport: { review: { capUsd: 0.5 } } })
  await usageReview(db, { ask, say })
  assert.deepEqual(calls[1].slice(-2), ["--max-budget-usd", "0.5"])
  assert.match(sent[1], /cost \$0\.75 \(cap \$0\.50, over it\)/)
})
