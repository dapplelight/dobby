// #2317: weakened tests caught on the builder's diff (gates.testGuardBuild) and the scoreboard's test guard block.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-tgb-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { GATE_DEFAULTS, buildGuard, gatesFor } = await import("../src/gates.ts")
const { testGuardText } = await import("../src/findings.ts")

// a PR 321-style diff: the builder got green by deleting a test and loosening an assert
const DIFF = [
  "diff --git a/tests/score.test.ts b/tests/score.test.ts",
  "--- a/tests/score.test.ts",
  "+++ b/tests/score.test.ts",
  "@@ -1,9 +1,5 @@",
  " import { score } from \"../src/score.ts\"",
  "-test(\"scores a duck\", () => {",
  "-  assert.equal(score(\"duck\"), 0)",
  "-  assert.equal(score(\"six\"), 6)",
  "-})",
  " test(\"scores a six\", () => {",
  "-  assert.equal(score(\"six\"), 6)",
  "+  assert.ok(score(\"six\"))",
  " })",
  "",
].join("\n")
const CLEAN = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1,2 @@", " const a = 1", "+const b = 2", ""].join("\n")
const g = (m: "off" | "observe" | "enforce") => ({ ...GATE_DEFAULTS, testGuardBuild: m })
const rows = (db: ReturnType<typeof open>) => db.prepare("SELECT gate, mode, subject, project, outcome, reason FROM gate_events ORDER BY id").all() as { gate: string; mode: string; subject: string; project: string; outcome: string; reason: string }[]

test("testGuardBuild defaults to observe", () => assert.equal(gatesFor().testGuardBuild, "observe"))

test("off: nothing runs, nothing is recorded", () => {
  const db = open(":memory:")
  assert.equal(buildGuard(db, { diff: DIFF, ticket: 1, canRebuild: true, gates: g("off") }), "")
  assert.deepEqual(rows(db), [])
})

test("observe: no message, a would-block row with the weakened lines", () => {
  const db = open(":memory:")
  assert.equal(buildGuard(db, { diff: DIFF, ticket: 1, project: "cm", canRebuild: true, gates: g("observe") }), "")
  const [r, ...rest] = rows(db)
  assert.equal(rest.length, 0)
  assert.deepEqual([r.gate, r.mode, r.subject, r.project, r.outcome], ["testGuardBuild", "observe", "ticket:1", "cm", "would-block"])
  assert.match(r.reason, /^\d+ weakened test line\(s\): tests\/score\.test\.ts:/)
})

test("enforce: the builder is sent back once with the lines; the second hit only records", () => {
  const db = open(":memory:")
  const first = buildGuard(db, { diff: DIFF, ticket: 1, canRebuild: true, gates: g("enforce") })
  assert.match(first, /^Test guard: this diff removes, skips or loosens tests\. Put each one back\./)
  assert.match(first, /tests\/score\.test\.ts:\d+ test deleted: test\("scores a duck"/)
  assert.equal(buildGuard(db, { diff: DIFF, ticket: 1, canRebuild: true, gates: g("enforce") }), "", "no second message")
  assert.deepEqual(rows(db).map((r) => `${r.mode}:${r.outcome}`), ["enforce:block", "observe:would-block"])
})

test("enforce: no rebuild left means no message", () => {
  const db = open(":memory:")
  assert.equal(buildGuard(db, { diff: DIFF, ticket: 1, canRebuild: false, gates: g("enforce") }), "")
  assert.equal(rows(db)[0].outcome, "would-block")
})

test("enforce: a clean diff passes and is recorded as a pass", () => {
  const db = open(":memory:")
  assert.equal(buildGuard(db, { diff: CLEAN, ticket: 2, canRebuild: true, gates: g("enforce") }), "")
  assert.deepEqual(rows(db).map((r) => `${r.mode}:${r.outcome}`), ["enforce:pass"])
})

test("scoreboard block: rate per project, caught-at-build only where there are rows, empty when no rows", () => {
  const db = open(":memory:")
  assert.equal(testGuardText(db, 7), "")
  const add = (project: string | null, gate: string, outcome: string, n: number) => { for (let i = 0; i < n; i++) db.prepare("INSERT INTO gate_events (at, gate, mode, subject, project, outcome, reason) VALUES (?, ?, 'enforce', 's', ?, ?, '')").run(Date.now(), gate, project, outcome) }
  add("cm", "testGuard", "block", 6); add("cm", "testGuard", "pass", 24); add("cm", "testGuard", "unavailable", 3); add("cm", "testGuardBuild", "would-block", 2)
  add("sig", "testGuard", "would-block", 1); add("sig", "testGuard", "pass", 1)
  add(null, "testGuard", "pass", 4)
  assert.equal(testGuardText(db, 7), ["Test guard at review, last 7 days (flagged / reviews checked):", "• sig: 1 of 2 (50%)", "• cm: 6 of 30 (20%) · 2 caught at build", "• (no project): 0 of 4 (0%)"].join("\n"))
})
