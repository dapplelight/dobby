// #1640: raw agent output (Node warnings, markdown, 700-character BLOCKED notes) reaches the dashboard as one clean line; the full text stays in `detail`.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

process.env.DOBBY_DIR = mkdtempSync(`${tmpdir()}/dobby-clean-`)
const { open } = await import("../src/db.ts")
const D = await import("../src/dashboard.ts")

const NOW = Date.parse("2026-10-20T12:00:00Z")
const WARN =
  "(node:37029) [DEP0169] DeprecationWarning: `url.parse()` behavior is not standardized and prone to errors that have security implications.\n(Use `node --trace-deprecation ...` to show where the warning was created)"
let n = 0
function add(db: any, status: string, note: string, title = `Thing ${++n}`) {
  db.prepare("INSERT INTO tickets (id,project,title,status,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run(
    ++n + 100,
    "tally",
    title,
    status,
    note,
    new Date(NOW - 3_600_000).toISOString(),
    new Date(NOW - 3_600_000).toISOString(),
  )
}
const clean = (line: string) => {
  assert.ok(line.length <= D.LINE_MAX + 1, `too long: ${line.length}`)
  assert.doesNotMatch(line, /node:\d+|DEP\d+|[`*#>]|BLOCKED|https?:/)
  assert.doesNotMatch(line, /\n/)
}

test("oneLine: warnings, markdown and BLOCKED go; the first sentence stays", () => {
  assert.equal(D.oneLine(`${WARN}\nBLOCKED: **verify failed**: 2 tests in \`foo.ts\`. See the log for more.`, "Checks keep failing"), "verify failed: 2 tests in foo.ts.")
  assert.equal(D.oneLine("- [the guide](https://x.dev/a) says no\n- other", "x"), "the guide says no other")
  assert.equal(D.oneLine(WARN, "Checks keep failing"), "Checks keep failing") // only warnings: the reason label
})

test("oneLine: a 700-character note and a long word never cut mid-word", () => {
  const long = `BLOCKED: ${"the builder could not finish because the sandbox refused every command ".repeat(10)}`
  const one = D.oneLine(long, "Something else")
  clean(one)
  assert.match(one, /\w…$/)
  const prefix = long.slice("BLOCKED: ".length).startsWith(one.slice(0, -1)) ? one.slice(0, -1) : ""
  assert.ok(prefix, "a prefix of the note")
  assert.match(long.slice("BLOCKED: ".length + prefix.length), /^\s/, "the cut sits on a word boundary")
  assert.equal(D.oneLine(`BLOCKED: ${"x".repeat(300)}`, "Something else"), "Something else")
  assert.equal(D.oneLine("a short note", "x"), "a short note")
})

test("home rows: warnings, markdown and a long BLOCKED note show as one clean line; detail keeps the text", () => {
  const db = open(":memory:")
  add(db, "failed", `BLOCKED: verify failed.\n${WARN}\n**Fix** the \`test\` first. ${"more words ".repeat(70)}`)
  add(db, "failed", `${WARN}`)
  add(db, "failed", `BLOCKED: needs an answer from the owner: **Which** one, \`A\` or \`B\`?\n${WARN}`)
  const rows = D.inbox(db, NOW).rows
  assert.equal(rows.length, 3)
  for (const r of rows) clean(r.status)
  const verify = rows.find((r) => r.status === "verify failed.")!
  assert.ok(verify, "first sentence of the cleaned note")
  assert.doesNotMatch(verify.detail!, /node:|DEP0169|Use `node/)
  assert.match(verify.detail!, /What to do:/)
  assert.ok(
    rows.some((r) => r.status === "Something else"),
    "a note that is only warnings falls back to the reason label",
  )
  const ask = rows.find((r) => r.kind === "answer")!
  assert.equal(ask.status, "Which one, A or B?")
  assert.doesNotMatch(ask.detail!, /node:/)
})

test("morning summary text loses Node warning lines", async () => {
  const A = await import("../src/activity.ts")
  const db = open(":memory:")
  const day = (await import("../src/graphs/cos.ts")).istDay(NOW)
  db.prepare("INSERT INTO kv VALUES (?, ?)").run(`brief:json:${day}`, JSON.stringify({ markdown: `### Done\n- shipped **#12**\n${WARN}\n- fixed \`x\``, at: NOW, ok: true }))
  const s = A.morningSummary(db, { now: NOW, since: NOW - 12 * 3_600_000, projects: {} })
  assert.equal(s.text, "### Done\n- shipped **#12**\n- fixed `x`")
})

test("queue rows: one clean line for state and title", () => {
  const db = open(":memory:")
  add(db, "ready", "", "Fix `parse()` in **foo**")
  const row = D.queueView(db, NOW).order[0]
  assert.equal(row.title, "Fix parse() in foo")
  clean(row.state)
})

test("a markdown title shows plain on the Home row and the ticket page heading", () => {
  const db = open(":memory:")
  add(db, "failed", "BLOCKED: verify failed.", "Fix `parse()` in **foo**")
  const row = D.inbox(db, NOW).rows[0]
  assert.equal(row.title, "Fix parse() in foo")
  const t = D.ticketDetail(db, (db.prepare("SELECT id FROM tickets").get() as { id: number }).id, NOW)!
  assert.equal(t.title, "Fix parse() in foo")
  assert.equal(t.fullTitle, "Fix parse() in foo")
})
