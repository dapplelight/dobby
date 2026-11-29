// Tests weakened to get green, offline: diffs that delete an assert, skip a test, or lower a coverage bar are listed with file:line.
import assert from "node:assert/strict"
import { test } from "node:test"
import { extras } from "../src/reviewer/prompt.ts"
import { DEFAULTS } from "../src/reviewer/settings.ts"
import { weakenedSection, weakenedTests } from "../src/reviewer/weakened.ts"

const diff = (path: string, body: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${body}`

test("a deleted assert is listed at the line after it", () => {
  const d = diff("tests/price.test.ts", '@@ -1,5 +1,4 @@\n import assert from "node:assert"\n test("scale", () => {\n   const x = scale(2, 3)\n-  assert.equal(x, 6)\n })\n')
  assert.deepEqual(weakenedTests(d), ["tests/price.test.ts:4 assert deleted or changed: assert.equal(x, 6)"])
})

test("a skipped test is listed, and its deleted original", () => {
  const d = diff("tests/a.test.ts", '@@ -1,2 +1,3 @@\n import { it } from "node:test"\n-it("works", () => {})\n+it.skip("works", () => {})\n+assert.ok(true)\n')
  const out = weakenedTests(d)
  assert.ok(
    out.some((l) => l.startsWith("tests/a.test.ts:2 test skipped")),
    out.join("\n"),
  )
  assert.ok(
    out.some((l) => l.includes("test deleted")),
    out.join("\n"),
  )
})

test("a lowered coverage bar is listed, a raised one is not", () => {
  const down = diff("vitest.config.ts", "@@ -1,3 +1,3 @@\n export default {\n-  thresholds: { lines: 90 },\n+  thresholds: { lines: 60 },\n }\n")
  assert.match(weakenedTests(down)[0], /^vitest\.config\.ts:2 coverage bar lowered from 90/)
  assert.deepEqual(weakenedTests(down.replace("lines: 60", "lines: 95")), [])
})

test("added asserts and non-test files that mention assert are not flagged", () => {
  assert.deepEqual(weakenedTests(diff("tests/a.test.ts", '@@ -1,1 +1,2 @@\n test("a", () => {})\n+assert.equal(1, 1)\n')), [])
  assert.deepEqual(weakenedTests(diff("src/a.ts", "@@ -1,2 +1,1 @@\n x()\n-assert(y)\n")), [])
})

test("a deleted bare Python assert, Rust assert macro or Go t.Errorf is listed", () => {
  const py = diff("tests/test_price.py", "@@ -1,3 +1,2 @@\n def test_a():\n-    assert total == 6\n     pass\n")
  assert.deepEqual(weakenedTests(py), ["tests/test_price.py:2 assert deleted or changed: assert total == 6"])
  const rs = diff("tests/a_test.rs", "@@ -1,3 +1,2 @@\n fn t() {\n-    assert_eq!(f(), 6);\n }\n")
  assert.equal(weakenedTests(rs).length, 1)
  assert.equal(weakenedTests(rs.replace("assert_eq!", "assert!")).length, 1)
  const go = diff("pkg/a_test.go", '@@ -1,3 +1,2 @@\n func TestA(t *testing.T) {\n-\tt.Errorf("bad")\n }\n')
  assert.equal(weakenedTests(go).length, 1)
})

test("the section reaches the review prompt only when there are signals, and tells the reviewer to report them as high", () => {
  const lines = ["tests/a.test.ts:4 assert deleted or changed: assert.equal(x, 6)"]
  const p = extras(DEFAULTS, { weak: weakenedSection(lines) })
  assert.match(p, /TEST WEAKENING SIGNALS[\s\S]*HIGH finding[\s\S]*tests\/a\.test\.ts:4/)
  assert.equal(weakenedSection([]), "")
  assert.equal(DEFAULTS.testGuard, true)
})

// PR 142 (#1783): a test renamed and extended read as "test deleted" plus 40 weakened lines.
const rename = [
  "@@ -10,9 +10,14 @@",
  ' import { signIn } from "./auth"',
  '-test("sign in, then admin, then billing", async () => {',
  '+test("sign in, then each page", async () => {',
  "   await signIn()",
  '-  assert.equal(await page("admin"), 200)',
  '-  assert.equal(await page("billing"), 200)',
  "+  await withBrowser(async () => {",
  '+    assert.equal(await page("admin"), 200)',
  '+    assert.equal(await page("billing"), 200)',
  '+    assert.equal(await page("settings"), 200)',
  "+  })",
  "   await signOut()",
  " })",
].join("\n")
const d142 = diff("tests/pages.test.ts", rename + "\n")

test("a renamed and extended test is not a deleted test and moved asserts are not removed asserts", () => {
  assert.deepEqual(weakenedTests(d142), [])
})

test("a renamed test whose body is gone still counts as deleted, and the similarity is a setting", () => {
  const gone = diff("tests/a.test.ts", '@@ -1,6 +1,2 @@\n-test("old", () => {\n-  const a = f(1)\n-  const b = f(2)\n-  assert.equal(a + b, 3)\n-})\n+test("new", () => {})\n x()\n')
  const out = weakenedTests(gone)
  assert.ok(
    out.some((l) => l.includes("test deleted")),
    out.join("\n"),
  )
  assert.ok(
    out.some((l) => l.includes("assert deleted")),
    out.join("\n"),
  )
  const moved =
    diff("tests/a.test.ts", '@@ -1,5 +0,0 @@\n-test("old", () => {\n-  const a = f(1)\n-  assert.equal(a, 1)\n-})\n') +
    diff("tests/b.test.ts", '@@ -0,0 +1,4 @@\n+test("old", () => {\n+  const a = f(1)\n+  assert.equal(a, 1)\n+})\n')
  assert.deepEqual(weakenedTests(moved), [], "a test moved to another file is not deleted")
  // the same diff at similarity 1.0: the two moved asserts are re-indented, so only the lines kept as they were count
  assert.deepEqual(weakenedTests(d142, 40, 1), [], "every body line is unchanged or added back, so even 1.0 passes")
})

test("a Java @Test or Rust #[test] moved to another file is not deleted, a deleted one is", () => {
  const java = (sign: string) => `${sign}  @Test\n${sign}  public void adds() {\n${sign}    assertEquals(3, x);\n${sign}  }\n`
  const moved = diff("tests/ATest.java", "@@ -1,4 +0,0 @@\n" + java("-")) + diff("tests/BTest.java", "@@ -0,0 +1,4 @@\n" + java("+"))
  assert.deepEqual(weakenedTests(moved), [])
  const rs = (sign: string) => `${sign}#[test]\n${sign}fn adds() {\n${sign}    assert_eq!(f(), 3);\n${sign}}\n`
  const rsMoved = diff("tests/a.rs", "@@ -1,4 +0,0 @@\n" + rs("-")) + diff("tests/b.rs", "@@ -0,0 +1,4 @@\n" + rs("+"))
  assert.deepEqual(weakenedTests(rsMoved), [])
  const gone = diff("tests/ATest.java", "@@ -1,5 +1,1 @@\n-  @Test\n-  public void adds() {\n-    assertEquals(3, x);\n-  }\n x()\n")
  assert.ok(weakenedTests(gone).some((l) => l.includes("test deleted")))
  // only the annotation removed, signature and body unchanged: the test is switched off
  const off = diff("tests/ATest.java", "@@ -1,4 +1,3 @@\n-  @Test\n   public void adds() {\n     assertEquals(3, x);\n   }\n")
  assert.ok(
    weakenedTests(off).some((l) => l.includes("test deleted")),
    "annotation-only removal is flagged",
  )
  // a new @Test added elsewhere in the diff does not hide it
  const other = diff("tests/BTest.java", "@@ -0,0 +1,3 @@\n+  @Test\n+  public void other() {\n+  }\n")
  assert.ok(
    weakenedTests(off + other).some((l) => l.includes("test deleted")),
    "added @Test elsewhere does not excuse the removal",
  )
  // the annotation re-indented in the same hunk is kept
  const reindent = diff("tests/ATest.java", "@@ -1,4 +1,4 @@\n-  @Test\n+    @Test\n   public void adds() {\n     assertEquals(3, x);\n   }\n")
  assert.deepEqual(weakenedTests(reindent), [])
  const rsOff = diff("tests/a.rs", "@@ -1,4 +1,3 @@\n-#[test]\n fn adds() {\n     assert_eq!(f(), 3);\n }\n")
  assert.ok(weakenedTests(rsOff).some((l) => l.includes("test deleted")))
})

test("unchanged code after a deleted short test is not read as its kept body", () => {
  for (const del of ['-test("b", () => check(2))\n', '-test("b", () => {\n-  check(2)\n-})\n']) {
    const out = weakenedTests(diff("tests/a.test.ts", `@@ -1,5 +1,3 @@\n${del} // helpers\n const h = 1\n const k = 2\n`))
    assert.ok(
      out.some((l) => l.includes("test deleted")),
      out.join("\n"),
    )
  }
})

test("an added skip or only and a loosened timeout still count, added asserts do not", () => {
  const d = diff("tests/a.test.ts", '@@ -1,3 +1,5 @@\n-test("a", { timeout: 1000 }, () => {})\n+test.only("a", { timeout: 9000 }, () => {})\n+assert.ok(true)\n+expect(x).toBeDefined()\n')
  const out = weakenedTests(d)
  assert.ok(
    out.some((l) => l.includes("test skipped")),
    out.join("\n"),
  )
  assert.ok(
    out.some((l) => l.includes("timeout loosened from 1000")),
    out.join("\n"),
  )
  assert.ok(!out.some((l) => l.includes("checks nothing")), out.join("\n"))
})

// #2316, a project PR: asSkipped copies the live review decisions, so the test compares the result with itself and can never fail.
import { mergeSameProblem } from "../src/reviewer/report.ts"
import { oracleTests } from "../src/reviewer/weakened.ts"

const SKIPPED = "tests/review.test.ts"
const oracleDiff = (added: string) =>
  diff(
    SKIPPED,
    `@@ -1,3 +1,${3 + added.split("\n").length} @@\n test("skipped review", () => {\n-  assert.deepEqual(result.decisions, ["keep"])\n${added
      .split("\n")
      .map((l) => `+${l}`)
      .join("\n")}\n })\n`,
  )

test("oracle: the 456 case, an expected value built from the live result, is listed with its line", () => {
  const d = oracleDiff("  const expected = asSkipped(result)\n  assert.deepEqual(result, expected)")
  assert.deepEqual(oracleTests(d), [`${SKIPPED}:3 expected value built from the result: assert.deepEqual(result, expected)`])
})

test("oracle: the same shapes in one line, in expect(...) and in a Python assert", () => {
  assert.equal(oracleTests(oracleDiff("  assert.deepEqual(asSkipped(live), live)")).length, 1)
  assert.equal(oracleTests(oracleDiff("  expect(result).toEqual({ ...result, skipped: true })")).length, 1)
  assert.equal(oracleTests(diff("tests/test_r.py", "@@ -1,2 +1,3 @@\n def test_a():\n+    assert result == as_skipped(result)\n     pass\n")).length, 1)
})

test("oracle: a literal, another value, a non-test file and a removed line are not listed", () => {
  assert.deepEqual(oracleTests(oracleDiff("  assert.deepEqual(result, { skipped: true })")), [])
  assert.deepEqual(oracleTests(oracleDiff("  const expected = { skipped: true }\n  assert.deepEqual(result, expected)")), [])
  assert.deepEqual(oracleTests(oracleDiff("  expect(result.total).toBe(order.total)")), [])
  assert.deepEqual(oracleTests(diff("src/a.ts", "@@ -1,1 +1,2 @@\n x()\n+assert.deepEqual(r, f(r))\n")), [])
  assert.deepEqual(oracleTests(diff(SKIPPED, '@@ -1,2 +1,1 @@\n test("a", () => {\n-  assert.deepEqual(r, f(r))\n')), [])
})

test("oracle: the reason word reaches the prompt section only when such a line is listed; the default is observe", () => {
  const lines = oracleTests(oracleDiff("  assert.deepEqual(result, asSkipped(result))"))
  assert.match(weakenedSection(lines), /TEST WEAKENING SIGNALS[\s\S]*expected value built from the result[\s\S]*HIGH finding/)
  assert.doesNotMatch(weakenedSection(["tests/a.test.ts:4 assert deleted or changed: assert.equal(x, 6)"]), /built from the result/)
  assert.equal(DEFAULTS.oracleCheck, "observe")
})

test("merge: 13 findings with the same problem text are one finding with all 13 lines; other problems stay apart", () => {
  const f = (line: number, problem = "Expected is built from the result", severity: "high" | "medium" = "high") => ({
    path: "tests/a.test.ts",
    line,
    side: "RIGHT" as const,
    severity,
    problem,
    trigger: "t",
    fix: "f",
  })
  const many = Array.from({ length: 13 }, (_, i) => f(i + 1, i % 2 ? "  Expected is  built from the RESULT " : undefined, i === 5 ? "medium" : "high"))
  const out = mergeSameProblem([...many, f(40, "something else"), f(1)])
  assert.equal(out.length, 2)
  assert.deepEqual([out[0].line, out[0].also!.length, out[0].severity], [1, 12, "high"])
  assert.deepEqual(
    out[0].also!.slice(0, 2).map((a) => a.line),
    [2, 3],
  )
  assert.equal(out[1].also, undefined)
  assert.equal((many[0] as { also?: unknown }).also, undefined, "the input is not changed")
  assert.deepEqual(
    mergeSameProblem([
      { ...f(1), path: "" },
      { ...f(2), path: "" },
    ]).length,
    2,
    "no path = never merged",
  )
})
