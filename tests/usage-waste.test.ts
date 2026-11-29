// Per-call detail stored on each run, the waste-per-role line in the usage report, and the in-the-moment alerts. Offline.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-waste-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none`
const { open, logRun } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const S = await import("../src/savings.ts")
const U = await import("../src/usage.ts")
const L = await import("../src/lib.ts")

test("a run's per-call detail is read from its transcript and stored on the runs row", () => {
  const d = mkdtempSync(`${tmpdir()}/dobby-waste-tr-`)
  const since = Date.now() - 5000
  const line = (id: string, ms: number, content: object[], u: object) =>
    JSON.stringify({ type: "assistant", timestamp: new Date(since + ms).toISOString(), message: { id, model: "claude-sonnet-5-5", content, usage: u } })
  const tool = { type: "tool_use", name: "Read" }
  writeFileSync(
    `${d}/cur.jsonl`,
    [
      line("m1", 1000, [{ type: "thinking" }], {
        input_tokens: 10,
        cache_read_input_tokens: 1000,
        cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 70 },
        output_tokens: 50,
        output_tokens_details: { thinking_tokens: 30 },
      }),
      line("m1", 1000, [tool], { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 70 }, output_tokens: 50 }), // same message, second block
      line("m1", 1000, [tool], { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 70 }, output_tokens: 50 }),
      line("m2", 2000, [], { input_tokens: 5, cache_read_input_tokens: 4000, output_tokens: 5, server_tool_use: { web_search_requests: 2 } }),
    ].join("\n") + "\n",
  )
  const u = S.runUsage(d, since)
  assert.deepEqual([u.cache_write, u.cache_write_1h, u.thinking_tokens, u.tool_calls, u.peak_context, u.web_searches], [90, 70, 30, 2, 4005, 2])

  const db = open(":memory:")
  logRun(db, { project: "tally", kind: "build", ok: true, effort: "high", ...u })
  const row = db.prepare("SELECT effort, cache_write, cache_write_1h, thinking_tokens, tool_calls, peak_context, web_searches FROM runs").get()
  assert.deepEqual({ ...(row as object) }, { effort: "high", cache_write: 90, cache_write_1h: 70, thinking_tokens: 30, tool_calls: 2, peak_context: 4005, web_searches: 2 })
})

test("the usage report lists each role's biggest waste", () => {
  const db = open(":memory:")
  logRun(db, { project: "tally", kind: "build", ok: false, cost_usd: 4, reason: "tests fail" })
  logRun(db, { project: "tally", kind: "build", ok: true, cost_usd: 9 })
  logRun(db, { project: "tally", kind: "build", ok: false, cost_usd: 1, reason: "tests fail" })
  logRun(db, { project: "tally", kind: "design", ok: true, cost_usd: 2, peak_context: 250_000 })
  logRun(db, { project: "tally", kind: "design", ok: true, cost_usd: 3, peak_context: 50_000 })
  assert.deepEqual(
    U.wasteByRole(db, "2000-01-01").map((w) => [w.kind, w.usd, w.runs]),
    [
      ["build", 5, 2],
      ["design", 2, 1],
    ],
  )
  const line = U.report(db, 1)
    .split("\n")
    .find((l) => l.startsWith("Biggest waste per role"))
  assert.equal(line, "Biggest waste per role: build $5.00 on failed runs (2) · design $2.00 on successful runs over 200k context (1)")
  assert.match(U.report(open(":memory:"), 1), /Biggest waste per role: none/)
})

test("usageAlerts: off by default; on, one message when a ticket passes 3x its size's median and when 5 builds fail in a row", async () => {
  const db = open(":memory:")
  const told: string[] = []
  const ping = async (t: string) => void told.push(t)
  const ticket = (id: number, status: string) => db.prepare("INSERT INTO tickets (id,project,title,size,status,created_at,updated_at) VALUES (?,?,?,?,?,'x','x')").run(id, "tally", "t", "S", status)
  for (let i = 1; i <= 5; i++) {
    ticket(i, "shipped")
    logRun(db, { project: "tally", kind: "build", ticket: i, ok: true, cost_usd: 1 })
  }
  ticket(9, "running")
  logRun(db, { project: "tally", kind: "check", ticket: 9, ok: true, cost_usd: 3.5 })
  await L.usageAlerts(db, { kind: "check", ticket: 9 }, ping)
  assert.deepEqual(told, [], "off by default")

  setConfig({ ...config(), usageAlerts: { enabled: true } })
  await L.usageAlerts(db, { kind: "check", ticket: 9 }, ping)
  await L.usageAlerts(db, { kind: "check", ticket: 9 }, ping)
  assert.equal(told.length, 1, "once per ticket")
  assert.match(told[0], /^💸 Ticket #9 has cost \$3\.50, over 3x the median \$1\.00 for a S ticket/)

  ticket(10, "running")
  logRun(db, { project: "tally", kind: "check", ticket: 10, ok: true, cost_usd: 2.5 })
  await L.usageAlerts(db, { kind: "check", ticket: 10 }, ping)
  assert.equal(told.length, 1, "2.5x is under the line")

  for (let i = 0; i < 5; i++) {
    logRun(db, { project: "tally", kind: "build", ok: false, reason: "tests fail" })
    await L.usageAlerts(db, { kind: "build" }, ping)
  }
  assert.equal(told.length, 2)
  assert.match(told[1], /^🚨 5 builds failed in a row/)
  logRun(db, { project: "tally", kind: "build", ok: false, reason: "tests fail" })
  await L.usageAlerts(db, { kind: "build" }, ping)
  assert.equal(told.length, 2, "the sixth failure is the same streak")
  setConfig({ ...config(), usageAlerts: undefined })
})
