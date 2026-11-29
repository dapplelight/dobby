// Impact outside the diff, offline: a fixture repo where a signature change breaks one caller the PR did not touch.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { changedSymbols, impactPack, outsideDiff } from "../src/reviewer/impact.ts"
import { extras } from "../src/reviewer/prompt.ts"
import { DEFAULTS } from "../src/reviewer/settings.ts"

const run = (cmd: string, args: string[], cwd?: string) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" })
  return { ok: r.status === 0, out: r.stdout ?? "" }
}
const dir = mkdtempSync(`${tmpdir()}/dobby-impact-`)
mkdirSync(`${dir}/src`)
writeFileSync(`${dir}/src/price.ts`, "export function scale(x: number, factor: number) {\n  return x * factor\n}\nexport const rate = 2\n")
writeFileSync(`${dir}/src/cart.ts`, 'import { scale } from "./price.ts"\nexport const total = (n: number) => scale(n)\n') // still calls the old one-argument form
writeFileSync(`${dir}/src/ok.ts`, 'import { scale } from "./price.ts"\nexport const fine = scale(1, 2)\n')
writeFileSync(`${dir}/NOTES.md`, "scale is documented here\n")
writeFileSync(`${dir}/src/price.test.ts`, "scale(1, 2)\n")
run("git", ["init", "-q"], dir)
run("git", ["add", "."], dir)

// the PR: scale(x) became scale(x, factor); rate is untouched
const DIFF = [
  "diff --git a/src/price.ts b/src/price.ts",
  "--- a/src/price.ts",
  "+++ b/src/price.ts",
  "@@ -1,3 +1,3 @@",
  "-export function scale(x: number) {",
  "-  return x",
  "+export function scale(x: number, factor: number) {",
  "+  return x * factor",
  " }",
  "diff --git a/src/price.test.ts b/src/price.test.ts",
  "--- a/src/price.test.ts",
  "+++ b/src/price.test.ts",
  "@@ -1 +1 @@ export function skipped(",
  "-scale(1)",
  "+scale(1, 2)",
  "",
].join("\n")

test("changedSymbols: changed exported declarations and the declaration a hunk sits in; tests, short names and plain code are skipped", () => {
  assert.deepEqual(changedSymbols(DIFF), [{ file: "src/price.ts", name: "scale" }])
  const body = "diff --git a/lib/a.py b/lib/a.py\n--- a/lib/a.py\n+++ b/lib/a.py\n@@ -3,2 +3,2 @@ def compute(a):\n-    return 1\n+    return 2\n"
  assert.deepEqual(changedSymbols(body), [{ file: "lib/a.py", name: "compute" }]) // body change: the hunk header names the function
  const go = "diff --git a/p/x.go b/p/x.go\n--- a/p/x.go\n+++ b/p/x.go\n@@ -1 +1 @@\n-func (s *S) Load(a int) {}\n+func (s *S) Load(a, b int) {}\n+func helper() {}\n"
  assert.deepEqual(changedSymbols(go), [{ file: "p/x.go", name: "Load" }]) // unexported helper is not API
  assert.deepEqual(changedSymbols("diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n+export const id = 1\n"), []) // name too short to grep
})

test("no graph: grep finds the caller outside the diff with file:line; docs, tests in the diff and unchanged files do not count", () => {
  const p = impactPack({ dir, wt: dir, diff: DIFF, run, maxSymbols: 15 })
  assert.match(p, /^IMPACT OUTSIDE THE DIFF[\s\S]*report every real break[\s\S]*at the usage's file:line/)
  assert.match(p, /scale \(src\/price\.ts, grep\):[\s\S]*\n {2}src\/cart\.ts:2:export const total = \(n: number\) => scale\(n\)/)
  assert.match(p, /src\/ok\.ts:2:/) // every usage outside the diff is listed; the reviewer judges which still work
  assert.ok(!p.includes("NOTES.md")) // docs are not callers
  assert.ok(!p.includes("src/price.test.ts")) // in the diff: reviewed anyway
})

test("graph present: its caller files are looked up (a file the graph does not link is left out)", () => {
  const graphFile = `${dir}/graph.json`
  writeFileSync(
    graphFile,
    JSON.stringify({
      nodes: [
        { id: "s", label: "scale()", source_file: "src/price.ts" },
        { id: "t", label: "total", source_file: "src/cart.ts", source_location: "L2" },
        { id: "f", label: "fine", source_file: "src/ok.ts" },
      ],
      links: [{ source: "t", target: "s", relation: "calls" }],
    }),
  )
  const p = impactPack({ dir, wt: dir, diff: DIFF, run, maxSymbols: 15, graphFile })
  assert.match(p, /scale \(src\/price\.ts, graph\):\n {2}src\/cart\.ts:1:[\s\S]*\n {2}src\/cart\.ts:2:/)
  assert.ok(!p.includes("src/ok.ts")) // ok.ts uses scale but the graph has no edge: only the graph's callers are shown
  writeFileSync(graphFile, "{ nope")
  assert.match(impactPack({ dir, wt: dir, diff: DIFF, run, maxSymbols: 15, graphFile }), /scale \(src\/price\.ts, grep\):[\s\S]*src\/cart\.ts:2:/) // unreadable graph = grep
})

test("nothing else uses the symbol, no exported change, or a failing grep: no section; the prompt tail carries it", () => {
  assert.equal(impactPack({ dir, wt: dir, diff: "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+const x = 1\n", run, maxSymbols: 15 }), "")
  assert.equal(impactPack({ dir, wt: dir, diff: DIFF, run: () => ({ ok: false, out: "" }), maxSymbols: 15 }), "")
  assert.match(extras(DEFAULTS, { impact: "IMPACT OUTSIDE THE DIFF x" }), /\n\nIMPACT OUTSIDE THE DIFF x$/)
  assert.equal(DEFAULTS.impact, true)
})

test("outsideDiff: callers outside the diff with file and line, tested flag, 10 callers max with the total; no graph = null", () => {
  const graphFile = `${dir}/graph-outside.json`
  const nodes = [
    { id: "s", label: "scale()", source_file: "src/price.ts" },
    { id: "t", label: "total", source_file: "src/cart.ts", source_location: "L2" },
    { id: "u", label: "fine", source_file: "src/ok.ts", source_location: "L2" },
    { id: "x", label: "cartTest", source_file: "tests/cart.test.ts", source_location: "L1" },
  ]
  const links = [
    { source: "t", target: "s" },
    { source: "u", target: "s" },
    { source: "x", target: "t" },
  ]
  writeFileSync(graphFile, JSON.stringify({ nodes, links }))
  const out = outsideDiff({ graphFile, diff: DIFF, maxSymbols: 15 })!
  assert.deepEqual(out, [
    {
      file: "src/price.ts",
      name: "scale",
      total: 2,
      callers: [
        { file: "src/cart.ts", line: 2, tested: true },
        { file: "src/ok.ts", line: 2, tested: false },
      ],
    },
  ])
  const many = Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, label: `c${i}`, source_file: `src/c${i}.ts` }))
  writeFileSync(graphFile, JSON.stringify({ nodes: [nodes[0], ...many], links: many.map((n) => ({ source: n.id, target: "s" })) }))
  const big = outsideDiff({ graphFile, diff: DIFF, maxSymbols: 15 })![0]
  assert.equal(big.total, 13)
  assert.equal(big.callers.length, 10)
  assert.equal(big.callers[0].line, null)
  assert.equal(outsideDiff({ graphFile: `${dir}/missing.json`, diff: DIFF, maxSymbols: 15 }), null)
  writeFileSync(graphFile, "{ nope")
  assert.equal(outsideDiff({ graphFile, diff: DIFF, maxSymbols: 15 }), null)
})
