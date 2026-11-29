// First experiments (#1791): the six definitions are valid and safe to add, ticketsPerArm closes an experiment and sends the owner one report,
// and the new keys they use (graphifyQueryBudget, efforts, rereviewEffort, builderContextCeiling 0) do what the arms need. Offline, in-memory DB.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-expfirst-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
const { open } = await import("../src/db.ts")
const { baseConfig, experimentSchema, Schema, withConfig } = await import("../src/config.ts")
const X = await import("../src/experiments.ts")
const { firstExperiments, oracleCheckExperiment } = await import("../src/experiments-first.ts")
const { stopScan } = await import("../src/experiment-stop.ts")
const { agentRules } = await import("../src/tools.ts")
const { oneLower } = await import("../src/reviewer/engine.ts")
const { loadRole, addTicket } = await import("../src/lib.ts")

const all = () => firstExperiments(baseConfig(), "high")

test("the six first experiments are valid, have 40 tickets per arm, need no protected key and name real config keys", () => {
  const list = all()
  assert.deepEqual(
    list.map((e) => e.name),
    ["large-build-model", "effort-one-lower", "tester-model", "graphify-budget", "graphify-on-off", "context-ceiling", "handoff-vs-compaction"],
  )
  for (const e of list) {
    assert.ok(experimentSchema.safeParse(e).success, e.name)
    assert.equal(e.ticketsPerArm, 40, e.name)
    assert.equal(e.allowProtected, undefined, e.name)
    assert.equal(X.refusal(e), null, e.name)
  }
  assert.equal(list.find((e) => e.name === "tester-model")!.stopMargin, 5)
  assert.equal(list.find((e) => e.name === "effort-one-lower")!.arms[1].set!["efforts.designer"], "medium")
  const model = (arm: number, size: string) => (list[0].arms[arm].set!.sizes as { name: string; model: string }[]).find((s) => s.name === size)!.model
  assert.deepEqual([model(0, "L"), model(1, "L")], ["opus", "sonnet"])
  assert.equal(model(1, "XL"), "opus", "a split size is not a build size: unchanged")
  assert.deepEqual(list[0].scope!.sizes, ["L"])
})

test("`experiment first` adds all of them to the private config once", () => {
  const f = `${dir}/private.json`
  const first = X.addFirstExperiments("high", { file: f })
  assert.equal(first.match(/ added: 2 arms/g)?.length, 7)
  assert.equal(JSON.parse(readFileSync(f, "utf8")).experiments.length, 7)
  assert.equal(X.addFirstExperiments("high", { file: f }).match(/is already there/g)?.length, 7)
})

test("an experiment with ticketsPerArm takes no tickets past 40 per arm, and the owner gets its report once all are finished", async () => {
  const db = open(":memory:")
  const e = experimentSchema.parse({ name: "x", arms: [{ name: "a" }, { name: "b", set: { retryLimit: 5 } }], ticketsPerArm: 2 })
  const cfg = { ...baseConfig(), experiments: [e] }
  const ids: number[] = []
  for (let i = 0; i < 5; i++)
    ids.push(Number(db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES ('tally',?,'ready',datetime('now'),datetime('now'))").run(`T${i}`).lastInsertRowid))
  const got = ids.map((id) => X.assigned(db, id, cfg)?.label ?? null)
  assert.equal(got.filter((l) => l === "x/a").length, 2)
  assert.equal(got.filter((l) => l === "x/b").length, 2)
  assert.equal(got.filter((l) => l === null).length, 1, "the fifth ticket runs unchanged")
  assert.deepEqual(await stopScan(db, cfg), [], "tickets still running: no report yet")
  db.prepare("UPDATE tickets SET status='running' WHERE experiment IS NOT NULL").run()
  assert.deepEqual(await stopScan(db, cfg), [], "tickets still running: no report yet")
  db.prepare("UPDATE tickets SET status='split' WHERE experiment IS NOT NULL").run() // a ticket sent to the Engineering Manager ends as split: it is finished too
  const lines = await stopScan(db, cfg)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /Experiment x: every arm has 2 finished tickets\. Nothing was promoted/)
  assert.deepEqual(await stopScan(db, cfg), [], "told once")
})

test("graphifyQueryBudget sets the budget agents are told; unset keeps 4000; an arm can turn graphify off", () => {
  const c = baseConfig()
  const on = (t: string) => t === "graphify"
  assert.match(agentRules(c, on), /--budget 4000/)
  assert.match(agentRules({ ...c, graphifyQueryBudget: 1000 }, on), /graphify query "<question>" --budget 1000/)
  const off = agentRules({ ...c, tools: { graphify: false } }, on)
  assert.ok(!off.includes("graphify query"))
})

test("efforts overrides a role's effort inside an arm only; builderContextCeiling 0 is allowed", () => {
  assert.equal(loadRole("designer").meta.effort, "high")
  const next = X.applySet(baseConfig(), { "efforts.designer": "medium", builderContextCeiling: 0 })
  assert.equal(
    withConfig(next, () => loadRole("designer").meta.effort),
    "medium",
  )
  assert.equal(loadRole("designer").meta.effort, "high", "outside the arm nothing changed")
  assert.equal(next.builderContextCeiling, 0)
  assert.equal(Schema.shape.builderContextCeiling.safeParse(10_000).success, false)
})

test("oneLower steps one level down and stops at low", () => {
  assert.deepEqual(["max", "xhigh", "high", "medium", "low", undefined, "odd"].map(oneLower), ["xhigh", "high", "medium", "low", "low", undefined, "odd"])
})

test("the pinned graphify release is the one the docs name", () => {
  assert.match(readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8"), /GRAPHIFY_PIN = "0\.9\.112"/)
})

test("jev-merge-floor experiment: valid, 0.95 control vs 0.85, scoped to the size step; the arm lowers the floor for the merge question only", async () => {
  const { jevMergeFloorExperiment } = await import("../src/experiments-first.ts")
  const { experimentSchema, withConfig } = await import("../src/config.ts")
  const { refusal, applySet } = await import("../src/experiments.ts")
  const { mergeIsBig } = await import("../src/jev.ts")
  const e = jevMergeFloorExperiment()
  assert.ok(experimentSchema.safeParse(e).success)
  assert.equal(refusal(e), null)
  assert.deepEqual([e.arms.map((a) => a.set), e.scope, e.ticketsPerArm], [[undefined, { jevMergeFloor: 0.85 }], { roles: ["size"] }, 20])
  process.env.JEV_API_KEY = "test"
  const f = (async () => new Response(JSON.stringify({ answers: { size: { choice: "small", confidence: 0.9 } } }))) as unknown as typeof fetch
  const files = [{ path: "src/a.ts", lines: 200 }]
  assert.equal((await mergeIsBig("t", files, true, f)).big, true) // default floor 0.95: falls back
  assert.equal((await withConfig(applySet(baseConfig(), e.arms[1].set!), () => mergeIsBig("t", files, true, f))).big, false) // arm 0.85: Jev's answer counts
  process.env.JEV_API_KEY = ""
})

test("oracle-check experiment: off is the control against enforce, 20 tickets per arm, valid, needs no protected key; its metrics count the ticket PR's round 1 test findings", () => {
  const e = oracleCheckExperiment()
  assert.ok(experimentSchema.safeParse(e).success)
  assert.equal(X.refusal(e), null)
  assert.deepEqual(
    e.arms.map((a) => [a.name, a.set]),
    [
      ["off", { "review.oracleCheck": "off" }],
      ["enforce", { "review.oracleCheck": "enforce" }],
    ],
  )
  assert.equal(e.ticketsPerArm, 20)
  const db = open(":memory:")
  const { id } = addTicket(db, { project: "shop", title: "t", done_when: "d" })
  db.prepare("UPDATE tickets SET note=? WHERE id=?").run("PR https://github.com/o/shop/pull/5", id)
  const ins = db.prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,round,state,at) VALUES (?,?,?,?,?,?,?,?,?,?,'now')")
  ins.run("o/shop", 5, "a", "t.ts", 1, "high", "Missing test", "weakened", 1, "open")
  ins.run("o/shop", 5, "a", "t.ts", 2, "high", "Missing test", "weakened 2", 1, "dismissed")
  ins.run("o/shop", 5, "b", "t.ts", 3, "high", "Missing test", "round 2", 2, "open") // not round 1
  ins.run("o/shop", 55, "a", "t.ts", 4, "high", "Missing test", "other PR", 1, "open")
  ins.run("o/shop", 5, "a", "t.ts", 5, "medium", "Edge case", "not a test finding", 1, "open")
  const n = (i: number) => Object.values(db.prepare(e.metrics![i].sql!).get({ ticket: id }) as Record<string, number>)[0]
  assert.deepEqual([n(0), n(1)], [2, 1])
})
