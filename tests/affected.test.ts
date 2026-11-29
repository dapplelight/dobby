import assert from "node:assert/strict"
import { test } from "node:test"
import { affected, slowFiles, type ImportMap } from "../scripts/affected.ts"

const tests = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/cli.test.ts"]
const map: ImportMap = {
  "tests/a.test.ts": ["src/x.ts"],
  "src/x.ts": ["src/y.ts"], // a -> x -> y
  "tests/b.test.ts": ["src/z.ts"],
  "tests/c.test.ts": [],
  "tests/cli.test.ts": [],
}
const cli = (t: string) => t === "tests/cli.test.ts"

test("a test runs when it changed, or imports a changed file directly or through another file", () => {
  assert.deepEqual(affected(["tests/c.test.ts"], map, tests, cli), [["tests/c.test.ts", "changed"]])
  assert.deepEqual(affected(["src/x.ts"], map, tests), [["tests/a.test.ts", "imports src/x.ts"]])
  assert.deepEqual(affected(["src/y.ts"], map, tests), [["tests/a.test.ts", "imports src/y.ts"]])
})

test("a test that runs the CLI depends on all of src", () => {
  assert.deepEqual(affected(["src/z.ts"], map, tests, cli), [
    ["tests/b.test.ts", "imports src/z.ts"],
    ["tests/cli.test.ts", "runs the CLI, which uses all of src"],
  ])
  assert.deepEqual(affected(["README.md"], map, tests, cli), [])
})

test("scripts, package files, tsconfig and shared test files run everything; nothing affected is empty", () => {
  for (const f of ["scripts/test.ts", "package.json", "package-lock.json", "tsconfig.json", "tests/helpers.ts", "tests/fixtures/x.txt"]) assert.equal(affected([f], map, tests, cli), "all")
  assert.deepEqual(affected([], map, tests, cli), [])
})

test("a cycle between imports does not hang", () => {
  assert.deepEqual(affected(["src/q.ts"], { "tests/a.test.ts": ["src/p.ts"], "src/p.ts": ["src/p.ts"] }, ["tests/a.test.ts"]), [])
})

test("slowFiles sums testcase time per file and lists those over the limit", () => {
  const xml = `<testcase name="1" time="3.0" classname="t" file="/r/tests/a.test.ts"/><testcase name="2" time="2.5" classname="t" file="/r/tests/a.test.ts"/><testcase name="3" time="4.9" classname="t" file="/r/tests/b.test.ts"/>`
  assert.deepEqual(slowFiles(xml), [["/r/tests/a.test.ts", 5.5]])
})
