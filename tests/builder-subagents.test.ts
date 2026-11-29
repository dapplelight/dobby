// #1724: builders cannot start subagents (unless builder.allowSubagents), and a failure sent back to the next build names file:line.
import assert from "node:assert/strict"
import { test } from "node:test"
import { Schema } from "../src/config.ts"
import { BUILDER_DENY, builderDeny, failureLocations, retrySection } from "../src/graphs/ticket.ts"

test("builder denies Agent and Task by default; builder.allowSubagents lifts only those two", () => {
  assert.ok(BUILDER_DENY.includes("Agent") && BUILDER_DENY.includes("Task"))
  assert.deepEqual(builderDeny({}), BUILDER_DENY)
  assert.deepEqual(builderDeny({ builder: { allowSubagents: false } }), BUILDER_DENY)
  assert.deepEqual(
    builderDeny({ builder: { allowSubagents: true } }),
    BUILDER_DENY.filter((d) => d !== "Agent" && d !== "Task"),
  )
  assert.ok(builderDeny({ builder: { allowSubagents: true } }).includes("WebFetch"))
  assert.equal(Schema.shape.builder.parse({ allowSubagents: true })?.allowSubagents, true)
})

test("failureLocations lists in-worktree file:line from stack frames, tsc and prose, once each", () => {
  const wt = "/var/tmp/dobby/wt/p-1"
  const out = [
    `✖ parses a thing (3ms)`,
    `    at TestContext.<anonymous> (file://${wt}/tests/a.test.ts:12:7)`,
    `    at node:internal/test_runner/test.js:300:5`,
    `    at x (${wt}/node_modules/dep/index.js:9:1)`,
    `src/b.ts(40,5): error TS2322: Type 'x' is not assignable`,
    `src/b.ts:40:5 again`,
    `see https://example.com:443/x`,
  ].join("\n")
  const got = failureLocations(out, wt)
  assert.match(got, /^\n\nFix at exactly these places \(file:line\):\ntests\/a\.test\.ts:12\nsrc\/b\.ts:40$/)
})

test("failureLocations strips the macOS /private form of the worktree, whichever form wt has", () => {
  const out = "    at x (file:///private/var/tmp/dobby-u/wt/p-1/tests/a.test.ts:12:7)"
  const want = "\n\nFix at exactly these places (file:line):\ntests/a.test.ts:12"
  assert.equal(failureLocations(out, "/var/tmp/dobby-u/wt/p-1"), want)
  assert.equal(failureLocations(out, "/private/var/tmp/dobby-u/wt/p-1"), want)
})

test("failureLocations is empty when nothing names a place, and capped", () => {
  assert.equal(failureLocations("1 test failed"), "")
  const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts:${i + 1}`).join("\n")
  assert.equal(failureLocations(many).trim().split("\n").length, 1 + 15)
})

test("the retry prompt carries the locations and says to patch, not redo", () => {
  const s = retrySection(`Verify failed:\nboom${failureLocations("x src/a.ts:3 y")}`)
  assert.match(s, /src\/a\.ts:3/)
  assert.match(s, /do not redo the ticket/)
  assert.equal(retrySection(""), "")
})
