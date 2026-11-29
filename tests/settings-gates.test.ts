// gates.testRenameSimilarity and gates.sameBlockLimit / escapeAfterBlocks read from a project's own `gates_` lines. Offline, :memory: db.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-setgates-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { GATE_DEFAULTS, buildGuard, gate, sameBlocks, projectGates } = await import("../src/gates.ts")
const { gatesSchema } = await import("../src/config.ts")

// A test renamed with half its body kept: the header goes, one body line stays as it was, one is dropped.
const HALF_RENAMED = [
  "diff --git a/tests/a.test.ts b/tests/a.test.ts",
  "--- a/tests/a.test.ts",
  "+++ b/tests/a.test.ts",
  "@@ -1,5 +1,3 @@",
  '-test("old", () => {',
  '+test("new", () => {',
  "   const a = f(1)",
  "-  const b = f(2)",
  " })",
  "",
].join("\n")
const outcomes = (db: ReturnType<typeof open>) => db.prepare("SELECT outcome, reason FROM gate_events ORDER BY id").all() as { outcome: string; reason: string }[]

test("gates.testRenameSimilarity: a renamed test with half its body kept is a rename at 0.5, a deletion at 0.6", () => {
  const at = (testRenameSimilarity: number) => {
    const db = open(":memory:")
    buildGuard(db, { diff: HALF_RENAMED, ticket: 1, canRebuild: false, gates: { ...GATE_DEFAULTS, testGuardBuild: "observe", testRenameSimilarity } })
    return outcomes(db)
  }
  assert.deepEqual(at(0.5), [{ outcome: "pass", reason: "" }])
  assert.deepEqual(at(0.6), [{ outcome: "would-block", reason: '1 weakened test line(s): tests/a.test.ts:1 test deleted: test("old", () => {' }])
})

test("gates.sameBlockLimit and escapeAfterBlocks can be set by a project's own gates_ lines", () => {
  const set = projectGates(
    { gates_sameBlockLimit: "5", gates_escapeAfterBlocks: "3", gates_escapeGates: "coverage, app", gates_testRenameSimilarity: "0.9", gates_sameBlockLimit_typo: "1" },
    gatesSchema,
  )
  assert.deepEqual(set, { sameBlockLimit: 5, escapeAfterBlocks: 3, escapeGates: ["coverage", "app"], testRenameSimilarity: 0.9 })
  assert.equal(projectGates({ gates_sameBlockLimit: "0" }, gatesSchema), undefined, "below the minimum of 1: dropped")
  assert.equal(projectGates({ gates_testRenameSimilarity: "1.5" }, gatesSchema), undefined, "above 1: dropped")
})

test("sameBlocks counts only blocks with exactly the same reason, and starts again after the owner chose Keep blocking", () => {
  const db = open(":memory:")
  const block = (reason: string) => gate(db, { gate: "coverage", mode: "enforce", subject: "pr:o/r#1", blocked: true, reason })
  assert.equal(block("a"), true)
  assert.equal(block("a"), true)
  assert.equal(block("b"), true)
  assert.equal(sameBlocks(db, "coverage", "pr:o/r#1", "a"), 2)
  assert.equal(sameBlocks(db, "coverage", "pr:o/r#1", "b"), 1)
  const newest = (db.prepare("SELECT MAX(id) n FROM gate_events").get() as { n: number }).n
  db.prepare("INSERT INTO kv VALUES ('gate:since:pr:o/r#1', ?)").run(String(newest))
  assert.equal(sameBlocks(db, "coverage", "pr:o/r#1", "a"), 0, "the count starts after Keep blocking")
  block("a")
  assert.equal(sameBlocks(db, "coverage", "pr:o/r#1", "a"), 1)
})
