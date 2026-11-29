// #1703: build gates. Strict new tests, the Verified-by stamp, off/observe/enforce for every gate, the escape hatch.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-gates-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { gatesSchema } = await import("../src/config.ts")
const { GATE_DEFAULTS, gate, gatesLine, gatesText, escapeHint, escapeReason, projectGates, promotions, stampMerge, stampPrBody, stampTicket, restamp } = await import("../src/gates.ts")
const { allExcused, newTests, logFlakes, stillFailing, ticketBrokenOnBase } = await import("../src/graphs/ticket.ts")
const { traceMisses } = await import("../src/misses.ts")
const { addTicket } = await import("../src/lib.ts")
const ticket = (db: ReturnType<typeof open>, status = "queued", title = "t", done_when = "") => {
  const { id } = addTicket(db, { project: "p", title, done_when })
  db.prepare("UPDATE tickets SET status=? WHERE id=?").run(status, id)
  return id
}
const { standupText } = await import("../src/standup.ts")

const G = GATE_DEFAULTS
const events = (db: ReturnType<typeof open>) =>
  db.prepare("SELECT gate, mode, subject, outcome, reason FROM gate_events ORDER BY id").all() as { gate: string; mode: string; subject: string; outcome: string; reason: string }[]

test("a failing test the branch adds is never excused; an old one known on base still is", () => {
  const diff = '+++ b/tests/dates.test.ts\n+test("parses ISO dates", () => {\n+  assert.ok(true)\n+})\n context line parses old dates'
  const mine = ["dates > parses ISO dates", "dates > parses old dates"]
  const added = newTests(mine, diff)
  assert.deepEqual(added, ["dates > parses ISO dates"], "only the name on an added line")
  assert.equal(
    allExcused(mine, added, () => true),
    false,
    "known on base or flaky does not excuse a new test",
  )
  assert.equal(
    allExcused(["dates > parses old dates"], added, () => true),
    true,
    "an old test known on base is excused, as before",
  )
  assert.equal(
    allExcused(mine, [], () => true),
    true,
    "gates.rerunNewTests true (added = []) keeps the old behaviour",
  )
  assert.equal(
    allExcused([], [], () => true),
    false,
  )
  assert.equal(G.rerunNewTests, false)
})

test("rerunOldTests: 0 re-runs keeps every name failing; 2 re-runs need a fail on both to stay broken", async () => {
  assert.deepEqual(await stillFailing(["a"], {}, async () => ({ ok: true, out: "" }), undefined, 0), ["a"])
  let n = 0
  const run = async () => (++n === 1 ? { ok: false, out: "(fail) a\n(fail) b" } : { ok: false, out: "(fail) b" })
  assert.deepEqual(await stillFailing(["a", "b"], {}, run, undefined, 2), ["b"])
  assert.equal(n, 2)
})

test("flakeTicketAfter: the 3rd excuse of the same old test files a flaky fix ticket, with no skip wording", () => {
  const db = open(":memory:")
  assert.deepEqual(logFlakes(db, "p", ["slow one"], 1, 3), [])
  assert.deepEqual(logFlakes(db, "p", ["slow one", "other"], 2, 3), [])
  const due = logFlakes(db, "p", ["slow one"], 3, 3)
  assert.deepEqual(due, ["slow one"])
  assert.deepEqual(logFlakes(db, "p", ["slow one"], 4, 0), [], "0 = never")
  ticketBrokenOnBase(db, "p", { base: "main", verify: "npm test" }, due, {}, "flaky")
  const t = db.prepare("SELECT title, done_when FROM tickets").get() as { title: string; done_when: string }
  assert.equal(t.title, "Fix flaky tests on main")
  assert.match(t.done_when, /slow one/)
  assert.doesNotMatch(t.done_when, /or are skipped/)
})

test("allowSkipFix: off drops 'or are skipped' from the broken-on-base ticket; on keeps the old text", () => {
  const db = open(":memory:")
  ticketBrokenOnBase(db, "a", { base: "main", verify: "npm test" }, ["x"])
  ticketBrokenOnBase(db, "b", { base: "main", verify: "npm test", gates: { allowSkipFix: true } }, ["x"])
  const dw = (p: string) => (db.prepare("SELECT done_when FROM tickets WHERE project=?").get(p) as { done_when: string }).done_when
  assert.doesNotMatch(dw("a"), /or are skipped/)
  assert.match(dw("b"), /or are skipped/)
})

test("Verified-by stamp: missing values are written as none, stored on the ticket and queryable", () => {
  const db = open(":memory:")
  const id = ticket(db)
  const line = stampTicket(db, id, {})
  assert.equal(line, "Verified-by: tests=none tester=none review=none device=none app=none flows=none verify=none")
  assert.equal((db.prepare("SELECT id FROM tickets WHERE verified LIKE '%tester=none%'").get() as { id: number }).id, id)
  stampTicket(db, id, { tests: "excused(also fails on base)", tester: "pass", device: "skipped" })
  assert.equal(restamp(db, id, 2), "Verified-by: tests=excused(also fails on base) tester=pass review=2 rounds device=skipped app=none flows=none verify=none")
  stampTicket(db, id, { tests: "pass", tester: "pass", app: "pass", flows: "fail", verify: "pass" })
  assert.equal(restamp(db, id, 1), "Verified-by: tests=pass tester=pass review=1 rounds device=none app=pass flows=fail verify=pass", "restamp carries verify over")
  db.prepare("UPDATE tickets SET verified=? WHERE id=?").run("Verified-by: tests=pass tester=pass review=1 rounds device=none", id) // a stamp from before app and flows
  assert.equal(restamp(db, id, 2), "Verified-by: tests=pass tester=pass review=2 rounds device=none app=none flows=none verify=none")
  assert.deepEqual(stampMerge(["--squash"], line, G), ["--squash", "--body", line], "pr+commit: the merge commit carries it")
  assert.deepEqual(stampMerge(["--squash"], line, { ...G, verifiedStamp: "pr" }), ["--squash"])
  assert.deepEqual(stampMerge(["--rebase"], line, G), ["--rebase"], "a rebase merge has no commit body")
})

test("stampPrBody: the PR opened with review=none shows the same stamp as the merge commit after review", async () => {
  const db = open(":memory:")
  const id = ticket(db)
  stampTicket(db, id, { tests: "pass", tester: "pass", device: "skipped" })
  const line = restamp(db, id, 3)
  let body = `Did the thing.\n\nBuilt by Dobby, ticket #${id}.\n\nVerified-by: tests=pass tester=pass review=none device=skipped app=none flows=none`
  const calls: string[][] = []
  const run = (_c: string, a: string[]) => {
    calls.push(a)
    if (a[1] === "view") return { ok: true, out: `${body}\n` }
    body = a[a.indexOf("--body") + 1]
    return { ok: true, out: "" }
  }
  await stampPrBody(run, "o/r", 5, line, G)
  assert.match(body, /review=3 rounds/)
  assert.doesNotMatch(body, /review=none/)
  assert.equal(
    body
      .split("\n")
      .filter((l) => l.startsWith("Verified-by:"))
      .join(),
    line,
    "same line as the merge commit body",
  )
  assert.ok(body.startsWith("Did the thing."), "the rest of the body is untouched")
  await stampPrBody(run, "o/r", 5, line, G)
  assert.equal(calls.filter((c) => c[1] === "edit").length, 1, "a body that already has the line is not edited again")
  await stampPrBody(run, "o/r", 5, line, { ...G, verifiedStamp: "off" })
  assert.equal(calls.length, 3, "off: no gh call")
})

test("observe records 'would have blocked' with the reason and never blocks; off records nothing", () => {
  const db = open(":memory:")
  assert.equal(gate(db, { gate: "proof", mode: "observe", subject: "ticket:1", blocked: true, reason: "2 finding(s) posted without a proving test" }, G), false)
  assert.equal(gate(db, { gate: "proof", mode: "observe", subject: "ticket:1", blocked: false, reason: "" }, G), false)
  assert.equal(gate(db, { gate: "proof", mode: "off", subject: "ticket:1", blocked: true, reason: "x" }, G), false)
  assert.deepEqual(
    events(db).map((e) => [e.outcome, e.reason]),
    [
      ["would-block", "2 finding(s) posted without a proving test"],
      ["pass", ""],
    ],
  )
  assert.equal(gatesLine(db, 0, G), "would have blocked: proof 1")
  assert.match(standupText(db, "2000-01-01"), /Gates would have blocked: proof 1\./)
  assert.equal(gate(db, { gate: "coverage", mode: "enforce", subject: "ticket:1", blocked: true, reason: "x" }, G), true, "enforce blocks")
})

test("escape hatch: after 2 blocks on one ticket, a one-line reason lets the next try pass, stamped excused", () => {
  const db = open(":memory:")
  const id = ticket(db)
  const c = { gate: "coverage", mode: "enforce" as const, subject: `ticket:${id}`, blocked: true, reason: "src/a.ts:3 not covered" }
  const why = escapeReason("Fix a\n\nGate-escape: coverage: generated file, no test can reach it\n", "coverage")
  assert.equal(why, "generated file, no test can reach it")
  assert.equal(gate(db, { ...c, escape: why }, G), true, "1st block: a reason is too early")
  assert.equal(escapeHint(db, "coverage", c.subject, G), "")
  assert.equal(gate(db, c, G), true, "2nd block")
  assert.match(escapeHint(db, "coverage", c.subject, G), /Gate-escape: coverage:/)
  assert.equal(gate(db, c, G), true, "no reason: still blocks")
  assert.equal(gate(db, { ...c, escape: why }, G), false, "reason after 2 blocks: passes")
  assert.equal(events(db).at(-1)!.outcome, "excused")
  assert.match(stampTicket(db, id, { tests: "pass" }), / coverage=excused\(generated file, no test can reach it\)$/)
  // testGuard is not in escapeGates: a reason never lets it through
  const t = { gate: "testGuard", mode: "enforce" as const, subject: "ticket:9", blocked: true, reason: "weakened" }
  for (let i = 0; i < 3; i++) gate(db, t, G)
  assert.equal(gate(db, { ...t, escape: "because" }, G), true)
})

test("promotion: an observed gate with 20 runs and <= 10% false alarms is suggested; a noisy one is not", () => {
  const db = open(":memory:")
  const failed = ticket(db, "failed")
  for (let i = 0; i < 18; i++) gate(db, { gate: "proof", mode: "observe", subject: `ticket:${failed}`, blocked: false, reason: "" }, G)
  gate(db, { gate: "proof", mode: "observe", subject: `ticket:${failed}`, blocked: true, reason: "real" }, G)
  gate(db, { gate: "proof", mode: "observe", subject: "pr:o/r#1", blocked: true, reason: "no ticket: counted as a false alarm" }, G)
  for (let i = 0; i < 20; i++) gate(db, { gate: "doneWhen", mode: "observe", subject: "pr:o/r#2", blocked: true, reason: "x" }, G)
  assert.deepEqual(promotions(db, G), [{ gate: "proof", runs: 20, falseRate: 5 }])
  assert.match(gatesLine(db, 0, G), /ready to enforce: proof \(20 runs, 5% false alarms\)/)
})

test("defaults: existing gates enforce, new ones observe; proof, traceMisses, requireCheck observe; a project's gates_ lines override", () => {
  assert.deepEqual([G.testGuard, G.checkEdits, G.coverage], ["enforce", "enforce", "enforce"])
  assert.deepEqual([G.proof, G.doneWhen, G.app, G.flows, G.verify, G.traceMisses, G.requireCheck], ["observe", "observe", "observe", "observe", "observe", "observe", "observe"])
  assert.deepEqual(
    [G.rerunOldTests, G.allowSkipFix, G.flakeTicketAfter, G.verifiedStamp, G.promoteAfterRuns, G.promoteMaxFalseRate, G.autoPromote, G.escapeAfterBlocks],
    [1, false, 3, "pr+commit", 20, 10, false, 2],
  )
  assert.deepEqual(G.escapeGates, ["coverage", "doneWhen", "app", "flows", "verify"])
  assert.deepEqual(
    projectGates({ gates_coverage: "observe", gates_rerunOldTests: "2", gates_rerunNewTests: "true", gates_escapeGates: "coverage, proof", gates_proof: "loud", other: "x" }, gatesSchema),
    { coverage: "observe", rerunOldTests: 2, rerunNewTests: true, escapeGates: ["coverage", "proof"] },
    "a bad value is dropped",
  )
  assert.equal(projectGates({ verify: "npm test" }, gatesSchema), undefined)
})

test("traceMisses observe: a bug ticket pointing at a reviewed PR is recorded once, with no card and no gh call", async () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO reviews (repo, pr, sha, verdict, at) VALUES ('o/app', 7, 'abc', 'pass', ?)").run(new Date().toISOString())
  ticket(db, "queued", "Fix crash from https://github.com/o/app/pull/7", "no crash")
  const calls: string[] = []
  const o = {
    run: (c: string) => (calls.push(c), { ok: false, out: "" }),
    repos: ["o/app"],
    on: () => false,
    observe: () => true,
    send: async () => {
      calls.push("send")
    },
  }
  assert.deepEqual(await traceMisses(db, o), [])
  await traceMisses(db, o)
  assert.deepEqual(calls, [])
  assert.deepEqual(
    events(db).map((e) => [e.gate, e.mode, e.subject, e.outcome]),
    [["traceMisses", "observe", "pr:o/app#7", "would-block"]],
  )
  assert.equal((db.prepare("SELECT COUNT(*) n FROM misses").get() as { n: number }).n, 0)
})

test("an unavailable check (Playwright missing) is recorded as unavailable: never a block, never a would-block, never a run in the false rate", () => {
  const db = open(":memory:")
  for (const mode of ["observe", "enforce"] as const)
    assert.equal(gate(db, { gate: "flows", mode, subject: "ticket:1", project: "shop", blocked: false, reason: "no Playwright", unavailable: true }), false)
  assert.deepEqual(
    events(db).map((e) => e.outcome),
    ["unavailable", "unavailable"],
  )
  assert.deepEqual(promotions(db, { ...G, promoteAfterRuns: 1 }), [], "unavailable checks are not runs")
})

test("gatesText: per project and gate, the mode, would-block count, false rate and unavailable count", () => {
  const db = open(":memory:")
  const t1 = ticket(db, "shipped"),
    t2 = ticket(db, "failed")
  gate(db, { gate: "flows", mode: "observe", subject: `ticket:${t1}`, project: "shop", blocked: true, reason: "x" })
  gate(db, { gate: "flows", mode: "observe", subject: `ticket:${t2}`, project: "shop", blocked: true, reason: "x" })
  gate(db, { gate: "flows", mode: "observe", subject: "ticket:9", project: "shop", blocked: false, reason: "" })
  gate(db, { gate: "flows", mode: "observe", subject: "ticket:9", project: "shop", blocked: false, reason: "", unavailable: true })
  gate(db, { gate: "app", mode: "enforce", subject: "ticket:9", project: "other", blocked: false, reason: "" })
  const out = gatesText(db, 14, (p) => (p === "shop" ? { ...G, flows: "observe" } : { ...G, app: "enforce" }))
  assert.match(out, /^shop: flows observe, 3 checks, would-block 2, false 33%, unavailable 1$/m)
  assert.match(out, /^other: app enforce, 1 checks, would-block 0, false n\/a$/m)
  assert.equal(gatesText(db, 14, undefined, "nope"), "No gate checks in the last 14 days for nope.")
  assert.doesNotMatch(gatesText(db, 14, undefined, "shop"), /other/)
})

test("flows-enforce experiment: valid, observe is the control, scoped to one project's Tester step, 20 tickets per arm", async () => {
  const { flowsEnforceExperiment } = await import("../src/experiments-first.ts")
  const { experimentSchema } = await import("../src/config.ts")
  const { refusal } = await import("../src/experiments.ts")
  const e = flowsEnforceExperiment("shop")
  assert.ok(experimentSchema.safeParse(e).success)
  assert.equal(refusal(e), null)
  assert.equal(e.name, "flows-enforce-shop")
  assert.deepEqual([e.arms[0].set, e.arms[1].set], [undefined, { "gates.flows": "enforce" }])
  assert.deepEqual([e.scope, e.ticketsPerArm], [{ projects: ["shop"], roles: ["check"] }, 20])
  const db = open(":memory:") // the post-ship metric: a miss on the ticket's PR, and not on PR 55 for ticket PR 5
  const id = ticket(db, "shipped")
  db.prepare("UPDATE tickets SET note=? WHERE id=?").run("PR https://github.com/o/shop/pull/5", id)
  db.prepare(
    "INSERT INTO misses (repo, pr, source, what, rule, verdict, at) VALUES ('o/shop', 5, 'a', 'w', 'r', 'pass', 'now'), ('o/shop', 55, 'b', 'w', 'r', 'pass', 'now'), ('o/other', 5, 'c', 'w', 'r', 'pass', 'now')",
  ).run() // same PR number on another repo must not count
  assert.equal(Object.values(db.prepare(e.metrics![0].sql!).get({ ticket: id }) as Record<string, number>)[0], 1)
})
