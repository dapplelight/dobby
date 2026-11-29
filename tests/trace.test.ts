// Run trace v2 (src/trace.ts): one tree per ticket, offline. Neutral fixture project; gh/claude mocked; nothing leaves the machine.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-trace-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/sample`, { recursive: true })
const { open, logRun } = await import("../src/db.ts")
const tr = await import("../src/trace.ts")
const { storeRows } = await import("../src/telemetry.ts")
const { addTicket } = await import("../src/lib.ts")
const cfg = await import("../src/config.ts")

const T0 = Date.parse("2026-11-16T10:00:00.000Z")
const at = (min: number, sec = 0) => T0 + min * 60_000 + sec * 1000
const iso = (min: number, sec = 0) => new Date(at(min, sec)).toISOString()

/** A fixture ticket: queued 2 min, design 3 min, build attempt 1 failed, build attempt 2, verify, review round 1, merge; decisions; telemetry. */
function fixture() {
  const db = open(":memory:")
  const { id } = addTicket(db, { project: "sample", title: "Add a footer total" })
  db.prepare("UPDATE tickets SET created_at=? WHERE id=?").run(iso(0), id)
  tr.stageStart(db, id, "queued", { wait: true, at: at(0) })
  tr.traceDecision(db, id, "pacing hold", "no builder free", at(0, 30))
  const d = tr.stageStart(db, id, "design", { at: at(2) }) // closes the queued wait
  tr.stageEnd(db, d, true, null, at(5))
  const b1 = tr.stageStart(db, id, tr.nth(db, id, "build attempt"), { at: at(5) })
  tr.stageEnd(db, b1, false, "tests failed", at(9))
  const b2 = tr.stageStart(db, id, tr.nth(db, id, "build attempt"), { at: at(9) })
  tr.stageEnd(db, b2, true, null, at(13))
  const v = tr.stageStart(db, id, "verify", { at: at(13) })
  tr.stageEnd(db, v, true, null, at(14))
  const r = tr.stageStart(db, id, tr.nth(db, id, "review round"), { at: at(14) })
  tr.traceDecision(db, id, "review gate", "picked sonnet (rule): small diff", at(14, 1))
  tr.stageEnd(db, r, true, null, at(16))
  const m = tr.stageStart(db, id, "merge", { at: at(16) })
  tr.traceDecision(db, id, "merge decision", "merged after review (small change)", at(16, 30))
  tr.stageEnd(db, m, true, null, at(17))
  const row = (o: object) =>
    ({
      session_id: "s1",
      project: "sample",
      kind: "build",
      ticket: id,
      model: null,
      tool_name: null,
      success: null,
      duration_ms: null,
      decision: null,
      decision_source: null,
      error_type: null,
      error: null,
      status_code: null,
      cost_usd: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      attempt: null,
      ...o,
    }) as never
  storeRows(db, [
    row({ at: iso(10), event: "api_request", model: "claude-sonnet", cost_usd: 0.1, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 5000, duration_ms: 4000 }),
    row({ at: iso(10, 5), event: "tool_result", tool_name: "Bash", success: 1, duration_ms: 120 }),
    row({ at: iso(10, 6), event: "tool_decision", tool_name: "Bash", decision: "reject", decision_source: "hook" }),
    row({
      at: iso(14, 30),
      event: "api_request",
      kind: "review",
      session_id: "s2",
      model: "claude-sonnet",
      cost_usd: 0.05,
      input_tokens: 400,
      output_tokens: 90,
      cache_read_tokens: 0,
      duration_ms: 2000,
    }),
  ])
  tr.traceDecision(db, id, "guard deny", "Bash: Dobby guard: rm is not allowed", at(10, 6))
  return { db, id }
}

test("trace: a fixture ticket renders the whole tree in order, with model and tool calls under their stage and correct totals", () => {
  const { db, id } = fixture()
  const t = tr.ticketTrace(db, id, { now: at(20) })!
  assert.deepEqual(
    t.stages.map((s) => s.name),
    ["queued", "design", "build attempt 1", "build attempt 2", "verify", "review round 1", "merge"],
  )
  assert.deepEqual(
    t.stages.map((s) => s.ms / 60_000),
    [2, 3, 4, 4, 1, 2, 1],
  )
  assert.equal(t.ms, 17 * 60_000)
  const b2 = t.stages[3]
  assert.equal(b2.calls.length, 1)
  assert.deepEqual([b2.calls[0].model, b2.calls[0].in, b2.calls[0].out, b2.calls[0].cache, b2.calls[0].usd], ["claude-sonnet", 1000, 200, 5000, 0.1])
  assert.deepEqual(
    b2.calls[0].tools.map((x) => [x.name, x.ok, x.denied]),
    [
      ["Bash", true, null],
      ["Bash", false, "Dobby guard: rm is not allowed"],
    ],
  )
  assert.equal(t.stages[5].calls[0].kind, "review")
  assert.equal(t.stages[2].ok, false)
  assert.equal(t.stages[2].reason, "tests failed")
  assert.equal(Math.round(t.usd * 100), 15)
  const text = tr.renderTrace(t, { tz: "UTC" })
  const order = [
    "queued",
    "Decision · pacing hold",
    "design",
    "build attempt 1",
    "build attempt 2",
    "Decision · guard deny",
    "verify",
    "review round 1",
    "Decision · review gate",
    "merge",
    "Decision · merge decision",
    "Totals",
  ]
  const pos = order.map((w) => text.indexOf(w))
  assert.ok(
    pos.every((p, i) => p >= 0 && (i === 0 || p > pos[i - 1])),
    `out of order:\n${text}`,
  )
  assert.match(text, /├─ build attempt 1 {2}10:05 {2}4m 0s {2}\$0\.00 {2}failed: tests failed/)
  assert.match(text, /│ {2}└─ claude-sonnet {2}in 1000 \/ out 200 \/ cache 5000 {2}\$0\.10 {2}4s/)
  assert.match(text, /denied: Dobby guard: rm is not allowed/)
  assert.match(text, /7 stages · 17m 0s · \$0\.15$/)
  db.close()
})

test("trace: a running stage shows elapsed time and cost so far; --follow prints new lines and stops when the ticket ships", async () => {
  const { db, id } = fixture()
  const open1 = tr.stageStart(db, id, "deploy", { at: at(17) })
  const live = tr.ticketTrace(db, id, { now: at(20) })!
  assert.equal(live.stages.at(-1)!.end, null)
  assert.match(tr.renderTrace(live, { tz: "UTC" }), /└─ deploy {2}10:17 {2}running · 3m 0s · \$0\.00 so far/)
  db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(id)
  const out: string[] = []
  let ticks = 0
  const code = await tr.traceCommand(db, id, {
    follow: true,
    tz: "UTC",
    write: (s) => out.push(s),
    sleep: async () => {
      if (++ticks === 1) {
        tr.stageEnd(db, open1, true)
        db.prepare("UPDATE tickets SET status='shipped' WHERE id=?").run(id)
      }
    },
  })
  assert.equal(code, 0)
  assert.equal(ticks, 1)
  const deploy = out.filter((l) => l.includes("─ deploy "))
  assert.equal(deploy.length, 2) // the open line, then the closed one
  assert.match(deploy[1], /ok$/)
  assert.match(out.at(-1)!, /8 stages/)
  db.close()
})

test("trace: unknown id says so and exits 1; a ticket with no stages shows the empty line", async () => {
  const db = open(":memory:")
  const out: string[] = []
  assert.equal(await tr.traceCommand(db, 999, { write: (s) => out.push(s) }), 1)
  assert.deepEqual(out, ["There is no ticket with that number."])
  const { id } = addTicket(db, { project: "sample", title: "Nothing yet" })
  db.prepare("DELETE FROM trace WHERE ticket=?").run(id)
  out.length = 0
  assert.equal(await tr.traceCommand(db, id, { write: (s) => out.push(s) }), 0)
  assert.match(out[0], /No trace yet\. Stages appear here when Dobby starts work\.$/)
  db.close()
})

test("trace: a run with no telemetry stands in as one model call; a closed wait on a shipped ticket stops counting", () => {
  const db = open(":memory:")
  const { id } = addTicket(db, { project: "sample", title: "Credit run" })
  const s = tr.stageStart(db, id, "design", { at: at(0) })
  db.prepare("UPDATE tickets SET created_at=? WHERE id=?").run(iso(0), id)
  logRun(db, { project: "sample", kind: "design", ticket: id, model: "api:haiku", ok: true, turns: 1, duration_ms: 1000, cost_usd: 0.02, credit: true }, iso(0, 30))
  tr.stageEnd(db, s, true, null, at(1))
  const t = tr.ticketTrace(db, id, { now: at(5) })!
  const design = t.stages.find((x) => x.name === "design")!
  assert.equal(design.calls.length, 1)
  assert.equal(design.usd, 0.02)
  tr.stageStart(db, id, "waiting on you", { wait: true, at: at(1) })
  assert.equal(tr.stageStart(db, id, "waiting on you", { wait: true, once: true }), 0) // a resumed gate keeps its one wait
  tr.closeWaits(db, id)
  assert.ok(tr.ticketTrace(db, id)!.stages.every((x) => x.end !== null))
  db.close()
})

test("trace export: off sends nothing; on sends OTLP spans without prompts unless trace.content is on", async () => {
  const { db, id } = fixture()
  db.prepare("UPDATE telemetry SET content='SECRET PROMPT' WHERE event='api_request'").run()
  storeRows(db, [{ at: iso(9, 59), session_id: "s1", project: "sample", kind: "build", ticket: id, event: "user_prompt", content: "SECRET PROMPT" } as never])
  let sent = 0
  const bodies: string[] = []
  const fetcher = (async (_u: string, init: { body: string }) => {
    sent++
    bodies.push(init.body)
    return new Response("{}")
  }) as unknown as typeof fetch
  assert.equal(await tr.exportTrace(db, id, { fetcher }), false)
  assert.equal(await tr.exportTrace(db, id, { endpoint: undefined, content: true, fetcher }), false)
  assert.equal(sent, 0, "export off sends nothing")
  assert.equal(await tr.exportTrace(db, id, { endpoint: "https://otel.example.test/v1/traces", fetcher }), true)
  const body = JSON.parse(bodies[0])
  const spans = body.resourceSpans[0].scopeSpans[0].spans as { name: string; parentSpanId?: string }[]
  assert.ok(spans.some((s) => s.name === "build attempt 2") && spans.some((s) => s.name === "model claude-sonnet") && spans.some((s) => s.name === "tool Bash"))
  assert.ok(!bodies[0].includes("SECRET PROMPT"), "content off: no prompt in the export")
  await tr.exportTrace(db, id, { endpoint: "https://otel.example.test/v1/traces", content: true, fetcher })
  assert.ok(bodies[1].includes("SECRET PROMPT"), "content on: the prompt goes")
  db.close()
})

test("trace export: stage reasons, decision reasons and guard-deny text go only with trace.content", async () => {
  const { db, id } = fixture()
  tr.traceDecision(db, id, "guard deny", "Bash: curl -H 'Authorization: SECRETTOKEN' x", at(10, 7))
  const bodies: string[] = []
  const fetcher = (async (_u: string, init: { body: string }) => {
    bodies.push(init.body)
    return new Response("{}")
  }) as unknown as typeof fetch
  const endpoint = "https://otel.example.test/v1/traces"
  await tr.exportTrace(db, id, { endpoint, fetcher })
  await tr.exportTrace(db, id, { endpoint, content: true, fetcher })
  for (const text of ["tests failed", "SECRETTOKEN", "no builder free", "rm is not allowed"]) {
    assert.ok(!bodies[0].includes(text), `content off: "${text}" stays home`)
    assert.ok(bodies[1].includes(text), `content on: "${text}" goes`)
  }
  db.close()
})

test("trace export: a ticket finished inside an open stage is exported by the graph after that stage closes", async () => {
  const { setTicket, exportFinished } = await import("../src/lib.ts")
  const { db, id } = fixture()
  const real = globalThis.fetch
  const bodies: string[] = []
  globalThis.fetch = (async (_u: string, init: { body: string }) => {
    bodies.push(init.body)
    return new Response("{}")
  }) as unknown as typeof fetch
  try {
    cfg.setConfig({ ...cfg.config(), trace: { export: "https://otel.example.test/v1/traces" } as never })
    const deploy = tr.stageStart(db, id, "deploy")
    setTicket(db, id, { status: "shipped" })
    assert.equal(bodies.length, 0, "the deploy is still open: nothing is sent yet")
    tr.stageEnd(db, deploy, false, "deploy failed")
    exportFinished(db, id)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(bodies.length, 1)
    const span = JSON.parse(bodies[0]).resourceSpans[0].scopeSpans[0].spans.find((s: { name: string }) => s.name === "deploy")
    assert.equal(span.status.code, 2, "the failed deploy goes out as failed")
  } finally {
    globalThis.fetch = real
    cfg.setConfig({ ...cfg.config(), trace: undefined })
  }
  db.close()
})

test("trace export: setTicket with no trace.export never calls fetch", async () => {
  const { setTicket } = await import("../src/lib.ts")
  const { db, id } = fixture()
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return new Response("{}")
  }) as typeof fetch
  try {
    cfg.setConfig({ ...cfg.config(), trace: undefined })
    setTicket(db, id, { status: "shipped" })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = real
  }
  db.close()
})

test("trace: the guard hook's deny log becomes decisions and is removed", () => {
  const db = open(":memory:")
  const { id } = addTicket(db, { project: "sample", title: "Guarded" })
  const f = `${dir}/guard.jsonl`
  writeFileSync(f, `${JSON.stringify({ at: iso(1), tool: "Bash", reason: "Dobby guard: no" })}\nnot json\n`)
  tr.guardDenials(db, id, f)
  assert.deepEqual(
    tr.ticketTrace(db, id)!.decisions.map((d) => [d.what, d.reason]),
    [["guard deny", "Bash: Dobby guard: no"]],
  )
  db.close()
})

test("trace: a PR no ticket made has its own review trace (rounds, decisions, model calls with tools); dobby trace owner/repo#n prints it", async () => {
  const db = open(":memory:")
  const pr = "acme/widgets#9"
  const r = tr.stageStart(db, pr, tr.nth(db, pr, "review round"), { at: at(0, 5) })
  tr.traceDecision(db, pr, "review gate", "picked haiku (rule): small diff", at(0, 1))
  tr.stageEnd(db, r, true, "pass, haiku, $0.01", at(2))
  tr.traceDecision(db, pr, "review verdict", "pass: 0 inline", at(2))
  const row = (o: object) =>
    ({
      session_id: "p1",
      project: "widgets",
      kind: "review",
      ticket: null,
      pr,
      model: null,
      tool_name: null,
      success: null,
      duration_ms: null,
      decision: null,
      decision_source: null,
      error_type: null,
      error: null,
      status_code: null,
      cost_usd: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      attempt: null,
      ...o,
    }) as never
  storeRows(db, [
    row({ at: iso(1), event: "api_request", model: "claude-haiku", cost_usd: 0.01, input_tokens: 300, output_tokens: 50, cache_read_tokens: 0, duration_ms: 1500 }),
    row({ at: iso(1, 2), event: "tool_result", tool_name: "Read", success: 1, duration_ms: 20 }),
  ])
  const t = tr.reviewTrace(db, pr, { now: at(5) })!
  assert.deepEqual(
    t.stages.map((s) => s.name),
    ["review round 1"],
  )
  assert.equal(t.stages[0].calls[0].model, "claude-haiku")
  assert.deepEqual(
    t.stages[0].calls[0].tools.map((x) => x.name),
    ["Read"],
  )
  assert.deepEqual(
    t.decisions.map((d) => d.what),
    ["review gate", "review verdict"],
  )
  const out: string[] = []
  assert.equal(await tr.traceCommand(db, pr, { write: (s) => out.push(s), tz: "UTC" }), 0)
  assert.match(out[0], /^acme\/widgets#9 · reviewed\n/)
  assert.match(out[0], /Decision · review gate: picked haiku \(rule\): small diff[^]*claude-haiku[^]*Read/)
  out.length = 0
  assert.equal(await tr.traceCommand(db, "acme/none#1", { write: (s) => out.push(s) }), 1)
  assert.deepEqual(out, ["There is no review trace for that pull request."])
  db.close()
})

test("trace: the ticket's review stage is one line that links to the PR's review trace, and its model calls stay out of the ticket", () => {
  const { db, id } = fixture()
  const pr = "acme/widgets#4"
  const rr = tr.stageStart(db, id, "review round 2", { at: at(18), pr })
  tr.stageEnd(db, rr, true, null, at(19))
  const p = tr.stageStart(db, pr, "review round 1", { at: at(18) })
  tr.stageEnd(db, p, true, "pass, haiku, $0.01", at(19))
  const t = tr.ticketTrace(db, id, { now: at(20) })!
  const s = t.stages.find((x) => x.name === "review round 2")!
  assert.equal(s.link, "review round 2: pass, haiku, $0.01 -> dobby trace acme/widgets#4")
  assert.ok(tr.traceLines(t).some((l) => l.line.endsWith("-> dobby trace acme/widgets#4")))
  db.close()
})

test("guard log: calls and refusals are counted per role per day; the status line shows the rate", async () => {
  const db = open(":memory:")
  const f = `${dir}/guard-rate.jsonl`,
    at = new Date().toISOString()
  const l = (o: object) => JSON.stringify({ at, tool: "Bash", ...o })
  writeFileSync(f, [l({}), l({}), l({ reason: "no" }), l({})].join("\n"))
  tr.guardDenials(db, 1, f, "build")
  writeFileSync(f, [l({ reason: "a" }), l({})].join("\n"))
  tr.guardDenials(db, 1, f, "review")
  writeFileSync(f, l({ reason: "b" }))
  tr.guardDenials(db, 1, f, "build") // a second run of the same role adds to the day
  assert.deepEqual(tr.guardRates(db), [
    { role: "build", calls: 5, denied: 2, pct: 40 },
    { role: "review", calls: 2, denied: 1, pct: 50 },
  ])
  assert.deepEqual(tr.guardRates(db, "2001-01-01"), [])
  const { guardLine } = await import("../src/view.ts")
  assert.equal(guardLine(db)[0], "🛡 Guard today: build 2 of 5 Bash calls refused (40%), review 1 of 2 Bash calls refused (50%)")
  assert.deepEqual(guardLine(open(":memory:")), [])
  db.close()
})

test("guard-report: refusals group per role, project and kind of reason, with refusals per ticket", () => {
  const db = open(":memory:")
  const a = addTicket(db, { project: "sample", title: "One" }).id,
    b = addTicket(db, { project: "sample", title: "Two" }).id
  for (const [t, min, reason] of [
    [a, 1, "Bash: Dobby guard: `cat src/a.ts` is not in this role's allowed commands"],
    [a, 2, "Bash: Dobby guard: `cat src/b.ts` is not in this role's allowed commands"],
    [b, 3, "Bash: Dobby guard: setting DOBBY_DIR is not allowed"],
  ] as const)
    tr.traceDecision(db, t, "guard deny", reason, at(min))
  logRun(db, { project: "sample", kind: "build", ticket: a, ok: true } as never, iso(10))
  logRun(db, { project: "sample", kind: "review", ticket: b, ok: true } as never, iso(10))
  const r = tr.guardReport(db, 7, at(60))
  assert.deepEqual([r.refusals, r.tickets, r.perTicket], [3, 2, 1.5])
  assert.deepEqual(r.top[0], { role: "build", project: "sample", reason: "`cat` is not in this role's allowed commands", n: 2 })
  assert.deepEqual(r.top[1], { role: "review", project: "sample", reason: "setting DOBBY_DIR is not allowed", n: 1 })
  assert.equal(tr.guardReport(db, 7, at(60 + 8 * 24 * 60)).refusals, 0) // older than the window
})
