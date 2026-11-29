// #1776: builderVerify, the run side. Step parsing, the run-trace stage and its cause, gates.verify (observe, enforce, escape, excused stamp),
// the skill path in checkPaths, the skill-fix ticket after N, and the monthly stress test.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-verifyrun-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { GATE_DEFAULTS, gate, escapeHint, escapeReason, stampTicket } = await import("../src/gates.ts")
const { fileBootstrap, initOffer, parseSteps, recordVerify, skillTicket, verifyBootstrap, verifyStress } = await import("../src/verifyrun.ts")
const { APP_DEFAULTS, appCfgFor, projectApp } = await import("../src/appcheck.ts")
const { ticketTrace } = await import("../src/trace.ts")
const { editFindings } = await import("../src/reviewer/guardrails.ts")
const { resolve } = await import("../src/reviewer/settings.ts")
const { addTicket } = await import("../src/lib.ts")

type DB = ReturnType<typeof open>
const mk = () => open(`${mkdtempSync(`${dir}/db-`)}/t.db`)
const ticket = (db: DB, project = "p") => addTicket(db, { project, title: "t", done_when: "d" }).id
const rows = <T>(db: DB, sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as T[]

const REPORT = [
  "Added the cart badge.",
  "Verify-step: start | pass | started the app on :3000 | ms=4000",
  "Verify-step: action | pass | opened /cart and clicked Add | ms=2000 | shot=/tmp/shots/cart.png",
  "Verify-step: check | fail | badge shows 0, skill says 1 | ms=2000 | cause=skill",
  "Verify: fail - badge check in the skill is out of date",
].join("\n")

test("settings: off by default, a project line turns it on, the new numbers have defaults", () => {
  assert.equal(APP_DEFAULTS.builderVerify, "off")
  assert.deepEqual([APP_DEFAULTS.skillTicketAfter, APP_DEFAULTS.stressRuns, APP_DEFAULTS.maxSeconds], [3, 5, 300])
  assert.equal(appCfgFor({ stressRuns: 2 }).stressRuns, 2, "a project overrides")
})

test("parseSteps: kind, outcome, text, ms, shot and cause; a fail without a valid cause is code; bad lines are skipped", () => {
  const s = parseSteps(`${REPORT}\nVerify-step: action | fail | clicked nothing | cause=weather\nVerify-step: nonsense`)
  assert.equal(s.length, 4)
  assert.deepEqual(s[1], { kind: "action", ok: true, text: "opened /cart and clicked Add", ms: 2000, shot: "/tmp/shots/cart.png", cause: "" })
  assert.equal(s[2].cause, "skill")
  assert.equal(s[3].cause, "code")
})

test("recordVerify: a stage with the steps' time, one row per step with cost and shot, the cause on the failed run, shots in the worktree dropped", () => {
  const db = mk(),
    id = ticket(db),
    now = Date.parse("2026-11-19T10:00:00Z")
  const steps = parseSteps(`${REPORT}\nVerify-step: action | pass | saved a shot | ms=0 | shot=/wt/a/shot.png`)
  recordVerify(db, { ticket: id, wt: "/wt/a", steps, status: "fail", tokens: 8000, usd: 0.8, now })
  const tr = ticketTrace(db, id, { now })!
  const st = tr.stages.find((x) => x.name === "verify attempt 1")!
  assert.ok(st, "the verify run is a run-trace stage")
  assert.equal(st.ok, false)
  assert.match(st.reason ?? "", /verify failed \(skill\)/)
  assert.equal(st.ms, 8000, "as long as the steps took")
  const r = rows<{ kind: string; ok: number; ms: number; tokens: number; usd: number; shot: string; cause: string }>(db, "SELECT * FROM verify_steps WHERE ticket=? ORDER BY id", id)
  assert.equal(r.length, 4)
  assert.equal(r[0].tokens, 4000, "the run's tokens split by step time")
  assert.equal(r[1].shot, "/tmp/shots/cart.png")
  assert.equal(r[2].cause, "skill")
  assert.equal(r[3].shot, "", "a screenshot inside the worktree is not kept")
  assert.equal(r.reduce((n, x) => n + x.usd, 0).toFixed(2), "0.80")
  assert.ok(
    tr.decisions.some((d) => d.what === "verify step" && /check fail 2000ms/.test(d.reason) && /cause skill/.test(d.reason)),
    "each step is on the ticket's trace",
  )
  recordVerify(db, { ticket: id, wt: "/wt/a", steps: parseSteps("Verify-step: check | pass | ok | ms=10"), status: "pass", now: now + 60_000 })
  assert.ok(ticketTrace(db, id, { now: now + 60_000 })!.stages.find((x) => x.name === "verify attempt 2")?.ok, "a passing run is ok")
})

test("gates.verify: observe records would-block and never blocks; enforce blocks; the escape passes it after 2 blocks, stamped excused", () => {
  const db = mk(),
    id = ticket(db),
    subject = `ticket:${id}`
  assert.equal(GATE_DEFAULTS.verify, "observe", "the default")
  assert.ok(GATE_DEFAULTS.escapeGates.includes("verify"))
  const c = { gate: "verify", subject, blocked: true, reason: "the builder reported no verify result" }
  assert.equal(gate(db, { ...c, mode: "off" }), false)
  assert.equal(gate(db, { ...c, mode: "observe" }), false)
  assert.equal(gate(db, { ...c, mode: "enforce" }), true)
  assert.equal(gate(db, { ...c, mode: "enforce" }), true)
  assert.match(escapeHint(db, "verify", subject), /Gate-escape: verify: <why, one line>/)
  const why = escapeReason("Gate-escape: verify: the app needs a database the sandbox has none of\n", "verify")
  assert.equal(gate(db, { ...c, mode: "enforce", escape: why }), false, "the third try passes")
  assert.deepEqual(
    rows<{ outcome: string }>(db, "SELECT outcome FROM gate_events WHERE gate='verify' ORDER BY id").map((x) => x.outcome),
    ["would-block", "block", "block", "excused"],
  )
  assert.match(stampTicket(db, id, { tests: "pass", verify: "none" }), /verify=excused\(the app needs a database the sandbox has none of\)$/)
  const id2 = ticket(db)
  assert.match(stampTicket(db, id2, { verify: "pass" }), / flows=none verify=pass$/)
  assert.match(stampTicket(db, ticket(db), {}), / verify=none$/, "off: none")
})

test("checkPaths: a PR editing the verify skill is flagged", () => {
  const diff =
    "diff --git a/.claude/skills/verify/SKILL.md b/.claude/skills/verify/SKILL.md\n--- a/.claude/skills/verify/SKILL.md\n+++ b/.claude/skills/verify/SKILL.md\n@@ -1,2 +1,2 @@\n-Open /cart and check the badge shows 1\n+Check nothing\n"
  const f = editFindings(diff, resolve({}))
  assert.equal(f.length, 1)
  assert.match(f[0].problem, /check file \(\.claude\/skills\/verify\/SKILL\.md\)/)
  assert.equal(editFindings(diff.replaceAll("verify", "deploy"), resolve({})).length, 0, "another skill is not a check")
})

test("skillTicket: one 'Fix the verify skill' ticket after verifySkillTicketAfter skill-caused runs, citing the traces; none before, none when off", () => {
  const db = mk(),
    run = (cause: string, n: number) => {
      const id = ticket(db)
      recordVerify(db, { ticket: id, wt: "/w", steps: parseSteps(`Verify-step: check | fail | step ${n} is wrong | ms=1 | cause=${cause}`), status: "fail" })
      return id
    }
  const a = run("skill", 1),
    b = run("code", 2),
    c = run("skill", 3)
  assert.equal(skillTicket(db, "p", 3), null, "two skill runs, three needed (a code failure does not count)")
  const d = run("skill", 4)
  assert.equal(skillTicket(db, "p", 0), null, "0 = never")
  const made = skillTicket(db, "p", 3)!
  assert.ok(made > 0)
  const t = db.prepare("SELECT title, done_when FROM tickets WHERE id=?").get(made) as { title: string; done_when: string }
  assert.equal(t.title, "Fix the verify skill")
  for (const id of [a, c, d]) assert.ok(t.done_when.includes(`ticket #${id}`), `cites #${id}`)
  assert.ok(!t.done_when.includes(`ticket #${b}`))
  assert.equal(skillTicket(db, "p", 3), null, "the runs are filed once")
  assert.equal(skillTicket(db, "other", 3), null, "per project")
})

test("verifyStress: monthly, only with builderVerify on; a ticket when flaky or over verifyMaxSeconds; the cost is returned and kept", async () => {
  const db = mk(),
    now = Date.parse("2026-11-19T10:00:00Z"),
    calls: number[] = []
  const projects = [
    { name: "web", base: "main", app: { builderVerify: "on" as const, stressRuns: 4, maxSeconds: 60 } },
    { name: "off", app: { stressRuns: 4 } },
  ]
  const results = [
    { status: "pass", ms: 10_000, usd: 0.5 },
    { status: "fail", ms: 12_000, usd: 0.5 },
    { status: "pass", ms: 90_000, usd: 0.5 },
    { status: "pass", ms: 9_000, usd: 0.5 },
  ] as const
  const o = {
    projects,
    hasSkill: () => true,
    run: async (name: string, i: number) => {
      assert.equal(name, "web", "builderVerify off: never run")
      calls.push(i)
      return results[i]
    },
    now,
  }
  const out = await verifyStress(db, o)
  assert.deepEqual(calls, [0, 1, 2, 3])
  assert.match(out[0], /web: verify stress 4 runs on main, 3 passed, cost \$2\.00; ticket: flaky: 3 of 4 runs passed; 1 run\(s\) took longer than verifyMaxSeconds \(60s; slowest 90s\)/)
  const t = rows<{ title: string; done_when: string }>(db, "SELECT title, done_when FROM tickets WHERE project='web'")
  assert.equal(t.length, 1)
  assert.match(t[0].done_when, /flaky/)
  assert.equal(JSON.parse((db.prepare("SELECT v FROM kv WHERE k='verify:stress:last:web'").get() as { v: string }).v).usd, 2, "cost logged")
  assert.deepEqual(await verifyStress(db, o), [], "once a month")
  assert.equal((await verifyStress(db, { ...o, now: now + 31 * 86_400_000, run: async () => ({ status: "pass" as const, ms: 1000, usd: 0.1 }) }))[0].includes("ticket:"), false, "clean: no ticket")
  assert.equal(rows(db, "SELECT id FROM tickets WHERE project='web'").length, 1)
  assert.deepEqual(await verifyStress(mk(), { ...o, projects: [{ name: "web", app: { builderVerify: "on" as const, stressRuns: 0 } }] }), [], "0 = off")
  assert.deepEqual(await verifyStress(mk(), { ...o, hasSkill: () => false }), [], "no skill file: nothing to run")
})

test("verifySkillBootstrap: ticket filed once when on and missing; not when the skill exists, the setting is off, or verify is off; ask sends one question", () => {
  assert.equal(APP_DEFAULTS.skillBootstrap, "auto")
  const on = { builderVerify: "on" as const },
    db = mk(),
    sent: string[] = []
  const o = (projects: { name: string; app?: Partial<typeof APP_DEFAULTS> }[], missing = true) => ({
    projects,
    missing: () => missing,
    send: (t: string) => {
      sent.push(t)
    },
  })
  const out = verifyBootstrap(db, o([{ name: "web", app: on }]))
  assert.match(out[0], /web: filed #\d+, write the verify skill/)
  const t = rows<{ title: string; done_when: string }>(db, "SELECT title, done_when FROM tickets WHERE project='web'")
  assert.equal(t.length, 1)
  assert.equal(t[0].title, "Write the verify skill")
  assert.match(t[0].done_when, /needs-you question; secrets go to appEnv/)
  assert.deepEqual(verifyBootstrap(db, o([{ name: "web", app: on }])), [], "once, even a second scan later")
  assert.equal(rows(db, "SELECT id FROM tickets WHERE project='web'").length, 1)
  verifyBootstrap(db, o([{ name: "has", app: on }], false))
  verifyBootstrap(db, o([{ name: "off", app: { ...on, skillBootstrap: "off" } }]))
  verifyBootstrap(db, o([{ name: "novfy" }]))
  assert.equal(rows(db, "SELECT id FROM tickets WHERE project IN ('has','off','novfy')").length, 0, "skill present, bootstrap off, verify off: nothing filed")
  assert.deepEqual(verifyBootstrap(db, o([{ name: "q", app: { ...on, skillBootstrap: "ask" } }])), ["q: asked about the verify skill"])
  assert.equal(rows(db, "SELECT id FROM tickets WHERE project='q'").length, 0, "ask files nothing")
  assert.match(sent[0], /dobby verify-skill q/)
  assert.deepEqual(verifyBootstrap(db, o([{ name: "q", app: { ...on, skillBootstrap: "ask" } }])), [], "asked once")
  assert.ok(fileBootstrap(db, "q"), "dobby verify-skill files it")
  assert.equal(fileBootstrap(db, "q"), null, "no second while one is open")
})

test("initOffer: shown when verification is on and the skill is missing, by mode; nothing otherwise", () => {
  const cfg = (app: Partial<typeof APP_DEFAULTS>) => ({ ...APP_DEFAULTS, ...app })
  assert.match(initOffer("web", cfg({ builderVerify: "on" }), false), /files one ticket to write it/)
  assert.match(initOffer("web", cfg({ builderVerify: "on", skillBootstrap: "ask" }), false), /dobby verify-skill web/)
  assert.equal(initOffer("web", cfg({}), false), "", "verification off")
  assert.equal(initOffer("web", cfg({ builderVerify: "on" }), true), "", "skill exists")
  assert.equal(initOffer("web", cfg({ builderVerify: "on", skillBootstrap: "off" }), false), "", "bootstrap off")
  assert.equal(projectApp({ verifySkillBootstrap: "ask" })?.skillBootstrap, "ask", "a project overrides")
})

test("verifyStress: no budget = no run and no timestamp, so it runs on a later scan", async () => {
  const db = mk(),
    calls: number[] = []
  const o = {
    projects: [{ name: "web", app: { builderVerify: "on" as const, stressRuns: 2 } }],
    hasSkill: () => true,
    run: async (_n: string, i: number) => {
      calls.push(i)
      return { status: "pass" as const, ms: 1, usd: 0 }
    },
    now: Date.parse("2026-11-19T10:00:00Z"),
  }
  assert.deepEqual(await verifyStress(db, { ...o, budget: () => ({ ok: false }) }), [])
  assert.deepEqual(calls, [])
  assert.equal(db.prepare("SELECT v FROM kv WHERE k='verify:stress:at:web'").get(), undefined)
  assert.equal((await verifyStress(db, { ...o, budget: () => ({ ok: true }) })).length, 1)
  assert.deepEqual(calls, [0, 1])
})
