// Ticket size and goal come from the ticket's words (#2320): size_by, signals sizing, goal matching, follow-ups and the reports. Offline: in-memory DB, fake Jev and Haiku.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-size-goals-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
for (const [name, jev] of [
  ["shop", "on"],
  ["blog", "off"],
]) {
  mkdirSync(`${dir}/projects/${name}`, { recursive: true })
  writeFileSync(`${dir}/projects/${name}/dobby.md`, `---\nbase: main\njev: ${jev}\n---\n## Goals\n- Ship`)
}
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))

const { open } = await import("../src/db.ts")
const { addTicketText } = await import("../src/actions.ts")
const { addTicket, goals: activeGoals } = await import("../src/lib.ts")
const { baseConfig, setConfig, withConfig } = await import("../src/config.ts")
const { defaultSize, smallest, largeSizes, sizeNames } = await import("../src/sizes.ts")
const { applySet } = await import("../src/experiments.ts")
const { sizeFromSignals } = await import("../src/sizing.ts")
const { goalLabel } = await import("../src/goalmatch.ts")
const { goalLines, sizeScore } = await import("../src/goalreport.ts")

const signals = () => applySet(baseConfig(), { "sizing.fallback": "signals" })
const topCfg = () => applySet(baseConfig(), { "goals.assign": "top" })
const row = (db: ReturnType<typeof open>, id: number) => db.prepare("SELECT size, size_by, goal FROM tickets WHERE id=?").get(id) as { size: string; size_by: string; goal: number | null }
const idOf = (out: string) => Number(out.match(/^#(\d+)/)![1])
const addGoal = (db: ReturnType<typeof open>, project: string, title: string, rank: number) =>
  (db.prepare("INSERT INTO goals (project,title,rank,updated_at) VALUES (?,?,?,'') RETURNING id").get(project, title, rank) as { id: number }).id
/** A Jev that answers each question by name; confidence 0.99 = sure. */
const jev = (answers: Record<string, { choice?: string; score?: number; confidence: number }>) => (async () => new Response(JSON.stringify({ answers }))) as unknown as typeof fetch
const BIG = `Rework billing.\n(1) change src/billing/invoice.ts and src/billing/tax.ts (2) update src/billing/pdf.ts and docs/billing.md (3) add tests/billing.test.ts\n${"More detail. ".repeat(100)}`

test("size by: given, jev, default; a size outside the list is refused, nothing is filed", async () => {
  const db = open(":memory:")
  const big = largeSizes()[0]
  await assert.rejects(addTicketText(db, { project: "blog", title: "t", size: "2299" }), /is not a size/)
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tickets").get() as { n: number }).n, 0)
  assert.equal(row(db, idOf(await addTicketText(db, { project: "blog", title: "given", size: big }))).size_by, "given")
  assert.equal(row(db, idOf(await addTicketText(db, { project: "blog", title: "unsure" }))).size_by, "default")
  process.env.JEV_API_KEY = "test"
  try {
    const sure = jev({ size: { choice: smallest(), confidence: 0.99 }, risk: { score: 1, confidence: 0.99 } })
    const r = row(db, idOf(await addTicketText(db, { project: "shop", title: "jev sure" }, undefined, { fetcher: sure })))
    assert.deepEqual([r.size, r.size_by], [smallest(), "jev"])
    const unsure = jev({ size: { choice: big, confidence: 0.6 } })
    const u = row(db, idOf(await addTicketText(db, { project: "shop", title: "jev unsure" }, undefined, { fetcher: unsure })))
    assert.deepEqual([u.size, u.size_by], [defaultSize(), "default"]) // today's behaviour unless sizing.fallback says signals
  } finally {
    process.env.JEV_API_KEY = ""
  }
})

test("sizing.fallback signals: the ticket's words choose the size when Jev is unsure; given and Jev sizes are kept", async () => {
  const db = open(":memory:")
  await withConfig(signals(), async () => {
    const small = row(db, idOf(await addTicketText(db, { project: "blog", title: "Fix typo", done_when: "The footer says Copyright." })))
    assert.deepEqual([small.size, small.size_by], [smallest(), "signals"])
    const large = row(db, idOf(await addTicketText(db, { project: "blog", title: "Rework billing", done_when: BIG })))
    assert.deepEqual([large.size, large.size_by], [largeSizes()[0], "signals"])
    assert.equal(row(db, idOf(await addTicketText(db, { project: "blog", title: "Named", done_when: BIG, size: smallest() }))).size_by, "given")
  })
  assert.equal(row(db, idOf(await addTicketText(db, { project: "blog", title: "Rework billing", done_when: BIG }))).size_by, "default") // off by default
})

test("signals: past cost of similar titles moves the size, and a ticket is not its own twin", () => {
  const db = open(":memory:")
  const ship = (title: string, usd: number) => {
    const id = addTicket(db, { project: "blog", title, size: defaultSize() }).id
    db.prepare("UPDATE tickets SET status='shipped', updated_at=? WHERE id=?").run(new Date().toISOString(), id)
    db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,cost_usd) VALUES (?,?,?,?,1,?)").run(new Date().toISOString(), "blog", "build", id, usd)
  }
  ship("Add csv export of orders table", 20)
  for (const t of ["Update footer links", "Fix header spacing", "Rename settings label", "Tidy readme intro"]) ship(t, 1)
  const hard = addTicket(db, { project: "blog", title: "Add csv export of the orders table", done_when: "x" }).id
  const a = sizeFromSignals(db, "blog", "Add csv export of the orders table", "x", hard)
  assert.match(a.why, /similar titles cost \$20\.00/)
  assert.equal(sizeFromSignals(db, "blog", "Brand new thing nobody did", "x").size, smallest())
})

test("goal: Jev's choice over the goal titles, then Haiku; neither = No goal, never the top goal", async () => {
  const db = open(":memory:")
  const launch = addGoal(db, "shop", "Launch on Play", 1),
    pay = addGoal(db, "shop", "Take payments", 2)
  const gs = activeGoals(db, "shop")
  process.env.JEV_API_KEY = "test"
  try {
    const sure = jev({ size: { choice: smallest(), confidence: 0.99 }, risk: { score: 1, confidence: 0.99 }, goal: { choice: goalLabel(gs[1]), confidence: 0.99 } })
    const a = idOf(await addTicketText(db, { project: "shop", title: "Add card checkout" }, undefined, { fetcher: sure }))
    assert.equal(row(db, a).goal, pay)
    const none = jev({ goal: { choice: "none", confidence: 0.99 } })
    assert.equal(row(db, idOf(await addTicketText(db, { project: "shop", title: "Unrelated chore" }, undefined, { fetcher: none, ask: async () => `{"goal": ${launch}}` }))).goal, null) // Jev sure it fits none: Haiku is not asked
    const unsure = jev({ goal: { choice: goalLabel(gs[0]), confidence: 0.5 } })
    assert.equal(row(db, idOf(await addTicketText(db, { project: "shop", title: "Store listing" }, undefined, { fetcher: unsure, ask: async () => `{"goal": ${launch}}` }))).goal, launch) // Jev unsure: Haiku
    assert.equal(row(db, idOf(await addTicketText(db, { project: "shop", title: "Mystery" }, undefined, { fetcher: unsure, ask: async () => "no idea" }))).goal, null) // neither: No goal, not rank 1
    assert.equal(
      row(
        db,
        idOf(
          await addTicketText(db, { project: "shop", title: "Mystery 2" }, undefined, {
            fetcher: unsure,
            ask: async () => {
              throw new Error("down")
            },
          }),
        ),
      ).goal,
      null,
    )
  } finally {
    process.env.JEV_API_KEY = ""
  }
  // a project with Jev off goes straight to Haiku; a made-up id is no goal
  addGoal(db, "blog", "Grow readers", 1)
  const g = activeGoals(db, "blog")[0].id
  assert.equal(row(db, idOf(await addTicketText(db, { project: "blog", title: "Newsletter signup" }, undefined, { ask: async () => `{"goal": ${g}}` }))).goal, g)
  assert.equal(row(db, idOf(await addTicketText(db, { project: "blog", title: "Other" }, undefined, { ask: async () => `{"goal": 999}` }))).goal, null)
})

test("goals.assign top keeps the old way: no goal means the top goal; the default (match) leaves No goal", async () => {
  const db = open(":memory:")
  const top = addGoal(db, "blog", "Grow readers", 1)
  assert.equal(row(db, addTicket(db, { project: "blog", title: "a" }).id).goal, null)
  await withConfig(topCfg(), async () => {
    const id = addTicket(db, { project: "blog", title: "b" }).id
    assert.equal(row(db, id).goal, top)
  })
})

test("a follow-up takes its parent's goal and counts as rework, not shipped", () => {
  const db = open(":memory:")
  const g = addGoal(db, "shop", "Launch on Play", 1)
  const parent = addTicket(db, { project: "shop", title: "Build checkout", goal: g }).id
  db.prepare("UPDATE tickets SET branch=?, status='shipped', updated_at=? WHERE id=?").run(`dobby/${parent}`, new Date().toISOString(), parent)
  const fix = addTicket(db, { project: "shop", title: "Fix review findings on o/shop#4", onto: `dobby/${parent}` }).id
  const conflict = addTicket(db, { project: "shop", title: "Resolve merge conflicts on o/shop#4", onto: `dobby/${parent}`, goal: null }).id
  assert.deepEqual([row(db, fix).goal, row(db, conflict).goal], [g, g])
  assert.equal(row(db, addTicket(db, { project: "shop", title: "no parent", onto: "feature/x" }).id).goal, null)
  db.prepare("UPDATE tickets SET status='shipped', updated_at=? WHERE id IN (?,?)").run(new Date().toISOString(), fix, conflict)
  const [line] = goalLines(db, 7)
  assert.match(line, /^shop: 0% of a week · shipped 1: Launch on Play 1 · No goal 0% · rework 2 of 3 \(67%\)$/)
})

test("scoreboard per size: count, median cost, median rounds; rework tickets are not counted", () => {
  const db = open(":memory:")
  const at = new Date().toISOString()
  const ship = (size: string, usd: number, rounds = 0) => {
    const id = addTicket(db, { project: "blog", title: `t${usd}${size}`, size }).id
    db.prepare("UPDATE tickets SET status='shipped', branch=?, updated_at=? WHERE id=?").run(`dobby/${id}`, at, id)
    db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,cost_usd) VALUES (?,?,?,?,1,?)").run(at, "blog", "build", id, usd)
    for (let i = 0; i < rounds; i++) {
      const f = addTicket(db, { project: "blog", title: `fix ${id} ${i}`, onto: `dobby/${id}` }).id
      db.prepare("UPDATE tickets SET status='shipped', updated_at=? WHERE id=?").run(at, f)
    }
  }
  const [s, m] = sizeNames().filter((n) => n === smallest() || n === defaultSize())
  ;(ship(s, 1), ship(s, 3), ship(m, 2, 2))
  const out = sizeScore(db, "2000-01-01")
  assert.deepEqual(
    out.map((x) => [x.size, x.count, x.medianUsd, x.medianRounds]),
    [
      [s, 2, 2, 0],
      [m, 1, 2, 2],
    ],
  )
})

test("size-signals experiment: valid, default is the control, 20 tickets per arm, the arm changes only sizing.fallback", async () => {
  const { sizeSignalsExperiment } = await import("../src/experiments-first.ts")
  const { experimentSchema } = await import("../src/config.ts")
  const { refusal } = await import("../src/experiments.ts")
  const e = sizeSignalsExperiment()
  assert.ok(experimentSchema.safeParse(e).success)
  assert.equal(refusal(e), null)
  assert.deepEqual([e.arms.map((a) => a.set), e.scope, e.ticketsPerArm], [[undefined, { "sizing.fallback": "signals" }], { roles: ["intake"] }, 20])
  // the experiment reaches intake: a ticket in the signals arm is sized by signals
  const db = open(":memory:")
  setConfig({ ...baseConfig(), experiments: [{ ...e, arms: [e.arms[1], e.arms[1]] }] })
  try {
    const r = row(db, idOf(await addTicketText(db, { project: "blog", title: "Fix typo", done_when: "The footer says Copyright." })))
    assert.equal(r.size_by, "signals")
  } finally {
    setConfig()
  }
})

test("size-signals experiment: queued tickets and follow-ups never take a slot, only a ticket added at intake does", async () => {
  const { sizeSignalsExperiment } = await import("../src/experiments-first.ts")
  const { withExperiment } = await import("../src/experiments.ts")
  const db = open(":memory:")
  setConfig({ ...baseConfig(), experiments: [sizeSignalsExperiment()] })
  try {
    const queued = addTicket(db, { project: "blog", title: "old queued ticket" }).id
    const fix = addTicket(db, { project: "blog", title: "Fix review findings", onto: `dobby/${queued}` }).id
    for (const [id, role] of [
      [queued, "build"],
      [queued, undefined],
      [fix, "check"],
    ] as const)
      withExperiment(db, id, role, () => 0)
    const exp = (id: number) => (db.prepare("SELECT experiment FROM tickets WHERE id=?").get(id) as { experiment: string | null }).experiment
    assert.deepEqual([exp(queued), exp(fix)], [null, null])
    withExperiment(db, queued, "intake", () => 0)
    assert.match(exp(queued) ?? "", /^size-signals\//)
  } finally {
    setConfig()
  }
})
