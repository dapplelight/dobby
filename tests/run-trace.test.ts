// #1453 run trace: a ticket's build, verify and review each leave a timed step with cost; `show full` and the dashboard detail render them.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

process.env.DOBBY_DIR = mkdtempSync(`${tmpdir()}/dobby-trace-`)
const { open, logRun, logStep, timeline } = await import("../src/db.ts")
const { addTicket } = await import("../src/lib.ts")
const { showText } = await import("../src/actions.ts")
const { ticketDetail } = await import("../src/dashboard.ts")

const END = Date.parse("2026-11-01T10:06:00Z")
const at = (min: number) => new Date(END + min * 60_000).toISOString()

function seed(failVerify: boolean) {
  const db = open(":memory:")
  const { id } = addTicket(db, { project: "tally", title: "Add a thing" })
  logRun(
    db,
    { project: "tally", kind: "build", ticket: id, model: "claude-opus-5-5", ok: true, duration_ms: 240_000, output_tokens: 12_300, cost_usd: 0.412, output: "Built it.\n".repeat(100) },
    at(0),
  )
  logStep(db, { ticket: id, kind: "verify", ok: !failVerify, reason: failVerify ? "2 tests failed" : undefined, duration_ms: 38_000, output: "all green" }, at(1))
  logStep(db, { ticket: id, kind: "review", ok: true, model: "sonnet", duration_ms: 120_000, cost_usd: 0.6, output: "Passed." }, at(4))
  return { db, id }
}

test("build + verify + review: 3 timed steps, oldest first, with cost", () => {
  const { db, id } = seed(false)
  const tl = timeline(db, id)
  assert.deepEqual(
    tl.map((s) => s.kind),
    ["build", "verify", "review"],
  )
  assert.equal(tl[0].start, at(-4)) // end minus duration
  assert.ok(tl[0].output.length > 0 && tl[0].output.length <= 500)
  assert.equal(tl.reduce((a, s) => a + (s.usd ?? 0), 0).toFixed(3), "1.012")
  const d = ticketDetail(db, id, END)!
  assert.equal(d.timeline.length, 3)
  assert.equal(d.timeline[2].usd, 0.6)
  assert.equal(d.runs.length, 1) // `runs` readers see no verify/review rows
})

test("show full: one line per step, failure named in the header; show short unchanged", async () => {
  const { db, id } = seed(true)
  const full = await showText(db, id, "full")
  assert.match(full, /note: -  failed at step 2 \(verify\)/)
  assert.match(full, /build\s+claude-opus-5-5  \d\d:\d\d–\d\d:\d\d  4m  out=12\.3k  \$0\.412  ok/)
  assert.match(full, /verify\s+–  .*38s  out=–  \$–  FAIL: 2 tests failed/)
  assert.match(full, /review\s+sonnet  .*2m  out=–  \$0\.600  ok/)
  const short = await showText(db, id, "short")
  assert.doesNotMatch(short, /failed at step/)
  assert.match(short, /1 runs, [\d.]+% of the week \(detail "full" lists each step with its dollars\)/)
})

test("old runs without timing or model show dashes, never NaN", async () => {
  const db = open(":memory:")
  const { id } = addTicket(db, { project: "tally", title: "Old" })
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true }, at(0))
  const line = (await showText(db, id, "full")).split("\n").find((l) => /^\s+build\s/.test(l))!
  assert.match(line, /build\s+–  .*  –  out=–  \$–  ok/)
  assert.doesNotMatch(line, /NaN/)
})
