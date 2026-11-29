// Experiments part 2 (#1799): built-in metrics per arm from fixture runs, reviews and tickets; a custom SQL metric; a custom command metric;
// the report text (tickets per arm, each arm's value, the difference and its error range). Offline, in-memory DB.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-expr-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(process.env.DOBBY_CONFIG, JSON.stringify({ pacing: { plan: "max20x" } })) // $26 per 1% of the week, the numbers below
const { open, logRun } = await import("../src/db.ts")
const { baseConfig, experimentSchema } = await import("../src/config.ts")
const R = await import("../src/experiment-report.ts")

type Cfg = ReturnType<typeof baseConfig>
const exp = (o: Record<string, unknown> = {}) => experimentSchema.parse({ name: "x", arms: [{ name: "a" }, { name: "b" }], ...o })
const cfgOf = (e: ReturnType<typeof exp>): Cfg => ({ ...baseConfig(), experiments: [e] })
const REPO = "acme/tally"
let pr = 100

/** One ticket in an arm with its runs, PR and reviews. `reviews` = verdicts of the PR's heads in order. */
function ticket(db: any, arm: string, o: { status?: string; usd?: number; turns?: number; ceiling?: number; reviews?: string[]; reverted?: boolean; minutes?: number } = {}) {
  const n = ++pr,
    created = new Date(Date.UTC(2026, 10, 1, 10, 0)),
    done = new Date(created.getTime() + (o.minutes ?? 60) * 60_000)
  const id = Number(
    db
      .prepare("INSERT INTO tickets (project,title,status,note,experiment,created_at,updated_at) VALUES ('tally',?,?,?,?,?,?)")
      .run(`T${n}`, o.status ?? "shipped", o.reviews ? `https://github.com/${REPO}/pull/${n}` : null, `x/${arm}`, created.toISOString(), done.toISOString()).lastInsertRowid,
  )
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true, turns: o.turns ?? 10, cost_usd: o.usd ?? 2.6 })
  for (let i = 0; i < (o.ceiling ?? 0); i++) logRun(db, { project: "tally", kind: "build", ticket: id, ok: false, reason: "context ceiling: 300000 tokens", turns: 0, cost_usd: 0 })
  if (o.reverted) db.prepare("UPDATE runs SET human='reverted' WHERE ticket=?").run(id)
  ;(o.reviews ?? []).forEach((v, i) =>
    db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES (?,?,?,?,?)").run(REPO, n, `sha${i}`, v, new Date(created.getTime() + (i + 1) * 60_000).toISOString()),
  )
  return id
}
const row = (r: Awaited<ReturnType<typeof R.reportData>>, metric: string) => r.rows.find((x) => x.metric === metric)!

test("built-in metrics per arm come out of fixture runs, reviews and tickets", async () => {
  const db = open(":memory:")
  // arm a: one clean ticket, one that needed a second review round and hit the ceiling once, one failed
  ticket(db, "a", { usd: 2.6, turns: 10, reviews: ["pass"], minutes: 30 })
  ticket(db, "a", { usd: 5.2, turns: 30, ceiling: 1, reviews: ["fail", "pass"], minutes: 90 })
  ticket(db, "a", { status: "failed", usd: 1.3, turns: 20 })
  // arm b: a reverted merge, a clean one, and one still running (excluded from shipped)
  ticket(db, "b", { usd: 2.6, turns: 6, reviews: ["pass"], reverted: true, minutes: 60 })
  ticket(db, "b", { usd: 2.6, turns: 8, reviews: ["fail", "fail", "pass"], minutes: 120 })
  ticket(db, "b", { status: "running", usd: 0, turns: 0 })
  const r = await R.reportData(db, "x", cfgOf(exp()))
  assert.deepEqual(r.tickets, [3, 3])
  const mean = (m: string) => row(r, m).arms.map((c) => c.mean)
  const usd = mean("cost $")
  assert.ok(Math.abs(usd[0]! - 9.1 / 3) < 1e-9 && Math.abs(usd[1]! - 5.2 / 3) < 1e-9)
  assert.ok(Math.abs(row(r, "cost").arms[0].mean! - 9.1 / 3 / 26) < 1e-9, "cost is % of the week: $ over the $ per 1% (26 with no live steps)")
  assert.deepEqual(mean("turns"), [20, 14 / 3])
  assert.deepEqual(mean("tokens"), [0, 0], "tokens: input + output + cache read + cache write per ticket (fixture runs log none)")
  assert.deepEqual(mean("ceiling hits"), [1 / 3, 0])
  assert.deepEqual(mean("first-review pass"), [0.5, 0.5]) // a: pass, fail; b: pass, fail
  assert.deepEqual(mean("review rounds"), [1.5, 2]) // a: 1, 2; b: 1, 3
  assert.deepEqual(mean("shipped"), [2 / 3, 1]) // the running ticket does not count
  assert.deepEqual(
    row(r, "shipped").arms.map((c) => c.n),
    [3, 2],
  )
  assert.deepEqual(mean("reverted"), [0, 0.5])
  assert.deepEqual(mean("time to merge"), [60, 90]) // minutes; the failed ticket has none
  assert.equal(row(r, "turns").diffs.length, 1)
  assert.ok(Math.abs(row(r, "turns").diffs[0].mean - (14 / 3 - 20)) < 1e-9)
})

test("cost reads the live usage reading when there are enough measured steps", async () => {
  const db = open(":memory:")
  const { ensure } = await import("../src/usage.ts")
  ensure(db)
  for (let i = 0; i < 5; i++) db.prepare("INSERT INTO usage_steps VALUES (?,?,?,?,?,?)").run(i, "week", 1, 10, 1000, 10)
  ticket(db, "a", { usd: 5 })
  ticket(db, "b", { usd: 5 })
  const r = await R.reportData(db, "x", cfgOf(exp()))
  assert.equal(row(r, "cost").arms[0].mean, 0.5) // $5 at $10 per 1%, not the 26 default
})

test("the error range: none for one ticket, ±z·se for several, and wider when the arms scatter more", async () => {
  const db = open(":memory:")
  ticket(db, "a", { turns: 10 })
  ticket(db, "b", { turns: 20 })
  let r = await R.reportData(db, "x", cfgOf(exp()))
  assert.equal(row(r, "turns").arms[0].err, null)
  assert.equal(row(r, "turns").diffs[0].err, null)
  for (const t of [12, 8, 10]) ticket(db, "a", { turns: t })
  for (const t of [20, 20, 20]) ticket(db, "b", { turns: t })
  r = await R.reportData(db, "x", cfgOf(exp()))
  const [a, b] = row(r, "turns").arms // a: 10 12 8 10 -> sd 1.633, se 0.8165 ; b: no spread
  assert.ok(Math.abs(a.err! - 1.96 * Math.sqrt(8 / 3 / 4)) < 1e-9)
  assert.equal(b.err, 0)
  assert.ok(Math.abs(row(r, "turns").diffs[0].err! - a.err!) < 1e-9)
  assert.ok(Math.abs(row(r, "turns").diffs[0].mean - 10) < 1e-9)
  const wide = await R.reportData(db, "x", cfgOf(exp({ confidence: 0.99 })))
  assert.ok(row(wide, "turns").arms[0].err! > a.err!)
})

test("a custom SQL metric is read per ticket and must be one read-only SELECT", async () => {
  const db = open(":memory:")
  const x = ticket(db, "a", { turns: 4 })
  ticket(db, "a", { turns: 8 })
  ticket(db, "b", { turns: 20 })
  logRun(db, { project: "tally", kind: "check", ticket: x, ok: true, turns: 3 })
  const e = exp({
    metrics: [
      { name: "check runs", sql: "SELECT COUNT(*) FROM runs WHERE ticket=:ticket AND kind='check'" },
      { name: "all runs", sql: "SELECT COUNT(*) n FROM runs" },
    ],
  })
  const r = await R.reportData(db, "x", cfgOf(e))
  assert.deepEqual(
    row(r, "check runs").arms.map((c) => c.mean),
    [0.5, 0],
  )
  assert.deepEqual(
    row(r, "all runs").arms.map((c) => c.mean),
    [4, 4],
    "SQL without :ticket still runs",
  )
  for (const bad of ["DELETE FROM runs", "UPDATE tickets SET status='x'", "SELECT 1; DELETE FROM runs"]) {
    await assert.rejects(R.reportData(db, "x", cfgOf(exp({ metrics: [{ name: "bad", sql: bad }] }))))
  }
  assert.equal((db.prepare("SELECT COUNT(*) n FROM runs").get() as { n: number }).n, 4, "nothing was deleted")
})

test("a custom command metric: argument list, ticket id in the environment, a failing or slow command is that ticket's null", async () => {
  const db = open(":memory:")
  const script = `${dir}/metric.mjs`
  writeFileSync(
    script,
    `if (process.env.DOBBY_TICKET === process.argv[2]) process.exit(1)\nif (process.argv[3]) await new Promise((r) => setTimeout(r, 5000))\nconsole.log(process.env.DOBBY_ARM === "a" ? 2 : 6)\n`,
  )
  const [t1] = [ticket(db, "a"), ticket(db, "a"), ticket(db, "b")]
  const r = await R.reportData(db, "x", cfgOf(exp({ metrics: [{ name: "cmd", command: [process.execPath, script, String(t1)] }] })))
  const c = row(r, "cmd")
  assert.deepEqual(
    c.arms.map((x) => x.mean),
    [2, 6],
  )
  assert.deepEqual(
    c.arms.map((x) => x.n),
    [1, 1],
    "the failed ticket is left out",
  )
  const slow = await R.reportData(db, "x", cfgOf(exp({ metrics: [{ name: "slow", command: [process.execPath, script, "0", "wait"], timeoutSec: 1 }] })))
  assert.deepEqual(
    row(slow, "slow").arms.map((x) => x.mean),
    [null, null],
  )
})

test("the config refuses a metric with both or neither of sql and command", () => {
  assert.throws(() => exp({ metrics: [{ name: "m" }] }))
  assert.throws(() => exp({ metrics: [{ name: "m", sql: "SELECT 1", command: ["true"] }] }))
  assert.ok(exp({ metrics: [{ name: "m", sql: "SELECT 1" }] }))
})

test("the report text: tickets per arm, each arm's value, the difference and its error range", async () => {
  const db = open(":memory:")
  for (const t of [10, 12, 14]) ticket(db, "a", { turns: t, reviews: ["pass"] })
  for (const t of [20, 22, 24]) ticket(db, "b", { turns: t, reviews: ["fail", "pass"] })
  const text = await R.experimentReport(db, "x", cfgOf(exp()))
  const lines = text.split("\n")
  assert.match(lines[0], /^experiment x {2}tickets: a 3, b 3$/)
  assert.match(text, /metric +a \(control\) +b +b − a/)
  const turns = lines.find((l) => l.startsWith("turns"))!
  assert.match(turns, /^turns +12 ±\d[\d.]* +22 ±\d[\d.]* +\+10 ±\d[\d.]*$/, "mean turns per ticket, then the signed difference")
  assert.match(
    lines.find((l) => l.startsWith("review rounds"))!,
    /^review rounds +1 ±0 +2 ±0 +\+1 ±0$/,
  )
  await assert.rejects(R.experimentReport(db, "nope", cfgOf(exp())), /no experiment nope \(known: x\)/)
})

test("doctor row: a project size model that disagrees with a stopped experiment's winning or control arm warns and names the report numbers", async () => {
  const db = open(":memory:")
  const base = baseConfig(),
    size = base.sizes[0].name
  const armSizes = (model: string) => base.sizes.map((s) => (s.name === size ? { ...s, model } : s))
  const e = exp({
    stopped: true,
    arms: [
      { name: "sonnet", set: { sizes: armSizes("sonnet") } },
      { name: "opus", set: { sizes: armSizes("opus") } },
    ],
    scope: { sizes: [size] },
  })
  for (let i = 0; i < 4; i++) {
    ticket(db, "sonnet", { reviews: ["pass"] })
    ticket(db, "opus", { reviews: ["fail", "pass"], usd: 5.2 })
  }
  const cfg = { ...cfgOf(e), experiments: [{ ...e, name: "x" }] }
  const warn = await R.modelOverrideRow(db, { cricket: { sizes: { [size]: { model: "opus" } } } }, cfg)
  assert.equal(warn.ok, false)
  assert.equal(warn.required, false)
  assert.match(
    warn.detail,
    new RegExp(`cricket\\.md size_${size} model=opus differs from the control arm sonnet \\(sonnet\\) of stopped experiment x: first-review pass sonnet 1 vs opus 0, cost sonnet 0\\.1 vs opus 0\\.2`),
  )
  assert.equal((await R.modelOverrideRow(db, { cricket: { sizes: { [size]: { model: "sonnet" } } } }, cfg)).ok, true) // agrees with the control
  assert.equal((await R.modelOverrideRow(db, { cricket: { sizes: { [size]: { model: "opus" } } } }, cfgOf({ ...e, stopped: false }))).ok, true) // experiment still running
  assert.equal((await R.modelOverrideRow(db, { cricket: { sizes: { [size]: { model: "opus" } } } }, cfgOf({ ...e, scope: { sizes: ["ZZ"] } }))).ok, true) // another size
})

test("post-ship bugs counts tickets whose caused_by is the ticket's PR", async () => {
  const db = open(":memory:")
  const id = ticket(db, "a", { reviews: ["pass"] })
  const url = (db.prepare("SELECT note FROM tickets WHERE id=?").get(id) as { note: string }).note
  db.prepare("INSERT INTO tickets (project,title,status,caused_by,created_at,updated_at) VALUES ('tally','bug','shipped',?,'2026-11-02','2026-11-02')").run(url)
  db.prepare("INSERT INTO tickets (project,title,status,caused_by,created_at,updated_at) VALUES ('tally','not a bug','shipped','','2026-11-02','2026-11-02')").run()
  db.prepare("INSERT INTO tickets (project,title,status,caused_by,created_at,updated_at) VALUES ('tally','other','shipped',?,'2026-11-02','2026-11-02')").run(`https://github.com/${REPO}/pull/9999`)
  ticket(db, "b", { reviews: ["pass"] })
  const r = await R.reportData(db, "x", cfgOf(exp()))
  assert.deepEqual(
    row(r, "post-ship bugs").arms.map((c) => c.mean),
    [1, 0],
  )
})

test("a kinds-scoped experiment (fix tickets, onto = dobby/<id>) reports review, shipped, time to merge and post-ship bugs", async () => {
  const db = open(":memory:")
  const parent = ticket(db, "a", { reviews: ["fail", "pass"] }),
    parentUrl = (db.prepare("SELECT note FROM tickets WHERE id=?").get(parent) as { note: string }).note
  db.prepare("UPDATE tickets SET experiment=NULL WHERE id=?").run(parent)
  db.prepare(
    "INSERT INTO tickets (project,title,status,note,onto,experiment,created_at,updated_at) VALUES ('tally','fix','shipped','pushed to dobby/'||?,?,'x/a','2026-11-01T10:00:00.000Z','2026-11-01T10:30:00.000Z')",
  ).run(parent, `dobby/${parent}`)
  db.prepare("INSERT INTO tickets (project,title,status,caused_by,created_at,updated_at) VALUES ('tally','bug','shipped',?,'2026-11-02','2026-11-02')").run(parentUrl)
  const r = await R.reportData(db, "x", cfgOf(exp({ scope: { kinds: ["fix"] } })))
  assert.deepEqual(r.tickets, [1, 0])
  const a = (m: string) => row(r, m).arms[0].mean
  assert.deepEqual([a("first-review pass"), a("review rounds"), a("shipped"), a("time to merge"), a("post-ship bugs")], [0, 2, 1, 30, 1])
})

test("a fix ticket onto a parent's custom or -fresh branch takes that parent's PR", async () => {
  const db = open(":memory:")
  const parent = ticket(db, "a", { reviews: ["fail", "pass"] })
  db.prepare("UPDATE tickets SET experiment=NULL, branch=? WHERE id=?").run(`dobby/${parent}-fresh`, parent)
  db.prepare(
    "INSERT INTO tickets (project,title,status,note,onto,experiment,created_at,updated_at) VALUES ('tally','fix','shipped','pushed',?,'x/a','2026-11-01T10:00:00.000Z','2026-11-01T10:30:00.000Z')",
  ).run(`dobby/${parent}-fresh`)
  const r = await R.reportData(db, "x", cfgOf(exp({ scope: { kinds: ["fix"] } })))
  assert.deepEqual([row(r, "first-review pass").arms[0].mean, row(r, "review rounds").arms[0].mean, row(r, "shipped").arms[0].mean], [0, 2, 1])
  db.prepare("UPDATE tickets SET branch='feature/custom' WHERE id=?").run(parent)
  db.prepare("UPDATE tickets SET onto='feature/custom' WHERE onto LIKE '%-fresh'").run()
  assert.equal(row(await R.reportData(db, "x", cfgOf(exp({ scope: { kinds: ["fix"] } }))), "review rounds").arms[0].mean, 2)
})
