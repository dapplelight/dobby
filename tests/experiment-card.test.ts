// Experiments part 4 (#1801): the dashboard card's data (arms, tickets per arm, the headline difference), the Monday summary line, and the page in the manual.
// Offline, in-memory DB, neutral fixture project.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-expcard-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
const EXP = { name: "retries", arms: [{ name: "base" }, { name: "more", set: { retryLimit: 5 } }] }
writeFileSync(process.env.DOBBY_CONFIG, JSON.stringify({ pacing: { plan: "max20x" }, experiments: [EXP, { name: "done", stopped: true, arms: [{ name: "a" }, { name: "b" }] }] }))
const { open, logRun } = await import("../src/db.ts")
const { baseConfig, experimentSchema } = await import("../src/config.ts")
const { experimentCards, experimentLine } = await import("../src/experiment-card.ts")
const { stopArm } = await import("../src/experiments.ts")
const { snapshot } = await import("../src/dashboard.ts")
const { Snapshot } = await import("../src/api-schema.ts")
const { briefSections } = await import("../src/brief.ts")
const { docsCommand } = await import("../src/docs.ts")

const exp = (o: Record<string, unknown> = {}) => experimentSchema.parse({ ...EXP, ...o })
const cfgOf = (...e: ReturnType<typeof exp>[]) => ({ ...baseConfig(), experiments: e })
let n = 0
/** A shipped ticket in an arm whose runs cost `usd` (the $ per 1% of the week is 26 with no live usage steps, so 2.6 is 0.1% of the week). */
function ticket(db: any, arm: string, usd: number) {
  const id = Number(
    db.prepare("INSERT INTO tickets (project,title,status,experiment,created_at,updated_at) VALUES ('tally',?,'shipped',?,datetime('now'),datetime('now'))").run(`T${++n}`, `retries/${arm}`)
      .lastInsertRowid,
  )
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true, turns: 5, cost_usd: usd })
}

test("card: arms, tickets per arm and the cost difference from the first arm; a stopped or refused experiment gets no card", () => {
  const db = open(":memory:")
  for (const usd of [2.6, 2.6, 5.2]) ticket(db, "base", usd) // mean 3.47 = 0.133% of the week
  for (const usd of [5.2, 7.8]) ticket(db, "more", usd) // mean 6.5 = 0.25%
  const cards = experimentCards(db, cfgOf(exp(), exp({ name: "off", stopped: true }), exp({ name: "bad", arms: [{ name: "a", set: { nope: 1 } }, { name: "b" }] })))
  assert.deepEqual(
    cards.map((c) => c.name),
    ["retries"],
  )
  assert.deepEqual(cards[0].arms, [
    { name: "base", tickets: 3, stopped: null },
    { name: "more", tickets: 2, stopped: null },
  ])
  const h = cards[0].headline!
  assert.equal(h.metric, "cost")
  assert.equal(h.unit, "% of week")
  assert.equal(h.diffs.length, 1)
  assert.equal(h.diffs[0].arm, "more")
  assert.ok(Math.abs(h.diffs[0].mean - (6.5 - 10.4 / 3) / 26) < 1e-9)
  assert.match(h.diffs[0].text, /^\+0\.12 ±/)
})

test("card: headline names another built-in metric; an unknown name or no numbers yet is no headline; a stopped arm shows why", () => {
  const db = open(":memory:")
  assert.equal(experimentCards(db, cfgOf(exp()))[0].headline, null, "no tickets yet")
  ticket(db, "base", 2.6)
  ticket(db, "more", 2.6)
  assert.equal(experimentCards(db, cfgOf(exp({ headline: "turns" })))[0].headline!.metric, "turns")
  assert.equal(experimentCards(db, cfgOf(exp({ headline: "not a metric" })))[0].headline, null)
  stopArm(db, "retries/more", "first-review pass 50% against 90% for base")
  assert.equal(experimentCards(db, cfgOf(exp()))[0].arms[1].stopped, "first-review pass 50% against 90% for base")
})

test("weekly line: one line per running experiment, with the arms and the headline difference", () => {
  const db = open(":memory:")
  for (const usd of [2.6, 2.6]) ticket(db, "base", usd)
  for (const usd of [5.2, 5.2]) ticket(db, "more", usd)
  const [c] = experimentCards(db, cfgOf(exp()))
  assert.match(experimentLine(c), /^Experiment retries: base 2 tickets, more 2 tickets; cost \(% of week\) more − base: \+0\.1 ±0$/)
  assert.equal(
    experimentLine({
      ...c,
      arms: [
        { name: "base", tickets: 1, stopped: null },
        { name: "more", tickets: 0, stopped: "why" },
      ],
      headline: null,
    }),
    "Experiment retries: base 1 ticket, more 0 tickets (stopped); no headline number yet",
  )
  const md = briefSections({
    day: "2026-10-26",
    doFirst: null,
    forYou: [],
    shipped: [],
    failed: [],
    building: [],
    paused: [],
    lost: [],
    budget: { fiveHourPct: null, weekPct: null, landsPct: null, resetAt: null, stopPct: 95 },
    week: { opened: 1, sentBack: 0, merged: 1, experiments: [experimentLine(c)], worst: [] },
  }).join("\n")
  assert.match(md, /### This week\n1 PRs opened · 0 needed changes · 1 merged\nExperiment retries: base 2 tickets/)
})

test("dashboard snapshot carries the card for the config's running experiments and passes the schema", () => {
  const db = open(":memory:")
  ticket(db, "base", 2.6)
  const s = Snapshot.parse(JSON.parse(JSON.stringify({ ...snapshot(db, Date.now()), held: [] })))
  assert.deepEqual(
    s.experiments.map((e) => e.name),
    ["retries"],
    "the stopped one is not listed",
  )
  assert.deepEqual(
    s.experiments[0].arms.map((a) => a.tickets),
    [1, 0],
  )
})

test("the manual has the experiments page: define, scope, report, stop, promote and an example", () => {
  const r = docsCommand("experiments")
  assert.equal(r.code, 0)
  for (const h of ["## Define one", "## Scope it", "## Read the report", "## Stop it", "## Promote the winner", "## Example"]) assert.ok(r.out.includes(h), h)
})
