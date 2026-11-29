// #1776: builderVerify. Off: the builder's prompt and tools are what they were. On with a verify skill: the instruction, the browser tool and
// the closing "Verify:" line reach the stamp. The chat lines are in tests/appcheck.test.ts. On without the skill: skipped, one chat line.
import assert from "node:assert/strict"
import { test } from "node:test"
import { world } from "./harness.ts"

const TICKET = ["Add a farewell helper", "src/farewell.js exports farewell(name) and a test covers it"] as const
const SKILL = { ".claude/skills/verify/SKILL.md": "---\nname: verify\ndescription: run the app\n---\nStart the app, open it, check it.\n" }
const build = (reply: string) => ({
  roles: {
    build: [
      {
        files: {
          "src/farewell.js": "export const farewell = (name) => `Goodbye, ${name}`\n",
          "test/farewell.test.js":
            'import assert from "node:assert/strict"\nimport { test } from "node:test"\nimport { farewell } from "../src/farewell.js"\n\ntest("farewell", () => assert.equal(farewell("Asha"), "Goodbye, Asha"))\n',
        },
        reply,
      },
    ],
  },
})
const stamp = (w: ReturnType<typeof world>) =>
  w
    .sql<{ verified: string }>("SELECT verified FROM tickets ORDER BY id")
    .map((r) => r.verified)
    .join("\n")

test("builderVerify off (the default): no verify text, no browser tool, verify=none", () => {
  const w = world({ scenario: build("Added the helper."), files: SKILL })
  try {
    w.addTicket(...TICKET)
    w.runUntilIdle()
    const call = w.log().find((c) => c.role === "build")!
    assert.doesNotMatch(call.prompt ?? "", /VERIFY IN THE RUNNING APP/)
    assert.ok(!call.args.includes("--mcp-config") && !call.args.join(" ").includes("mcp__playwright"), "no browser tool")
    assert.match(stamp(w), / flows=none verify=none$/m)
    assert.equal(w.sql("SELECT k FROM kv WHERE k LIKE 'verifyskip:%'").length, 0, "no skip line sent")
  } finally {
    w.clean()
  }
})

test("builderVerify on with a verify skill: the instruction and the browser tool are there; pass reaches the stamp", () => {
  const w = world({ scenario: build("Added the helper.\nVerify: pass - opened the app, called farewell('Asha') and saw Goodbye, Asha"), files: SKILL, project: ["builderVerify: on"] })
  try {
    w.addTicket(...TICKET)
    w.runUntilIdle()
    const call = w.log().find((c) => c.role === "build")!
    assert.match(call.prompt ?? "", /VERIFY IN THE RUNNING APP: before you finish, read \.claude\/skills\/verify\/SKILL\.md/)
    const allowed = call.args[call.args.indexOf("--allowedTools") + 1].split(",")
    assert.ok(allowed.includes("mcp__playwright") && allowed.includes("Skill"), "the browser tool and the Skill tool are allowed")
    assert.ok(call.args.includes("--mcp-config"), "a Playwright MCP server is configured")
    assert.ok(
      !w
        .log()
        .filter((c) => c.role !== "build")
        .some((c) => (c.prompt ?? "").includes("VERIFY IN THE RUNNING APP")),
      "only the builder is asked",
    )
    assert.match(stamp(w), / flows=none verify=pass$/m)
  } finally {
    w.clean()
  }
})

test("builderVerify on, no verify skill in the repo: skipped, one chat line", () => {
  const w = world({ scenario: build("Added the helper."), project: ["builderVerify: on"] })
  try {
    w.addTicket(...TICKET)
    w.runUntilIdle()
    assert.doesNotMatch(w.log().find((c) => c.role === "build")!.prompt ?? "", /VERIFY IN THE RUNNING APP/)
    assert.match(stamp(w), / verify=skipped$/m)
    assert.equal(w.sql("SELECT k FROM kv WHERE k LIKE 'verifyskip:%'").length, 1, "the skip line is sent once per ticket")
    assert.equal(w.sql("SELECT id FROM gate_events WHERE gate='verify'").length, 0, "gates.verify never runs, so it never blocks, before the skill exists")
  } finally {
    w.clean()
  }
})

test("the 'Write the verify skill' ticket (no skill yet): the builder gets the write-and-prove instruction and the browser tool, and the run is traced", () => {
  const reply = "Wrote the skill.\nVerify-step: start | pass | started the app | ms=1000\nVerify-step: check | pass | home page loads | ms=500\nVerify: pass - app started, home page loaded"
  const w = world({ scenario: build(reply), project: ["builderVerify: on"] })
  try {
    w.addTicket("Write the verify skill", "Write .claude/skills/verify/SKILL.md and prove it on main")
    w.runUntilIdle()
    const call = w.log().find((c) => c.role === "build")!
    assert.match(call.prompt ?? "", /WRITE THE VERIFY SKILL: this repo has no \.claude\/skills\/verify\/SKILL\.md yet/)
    assert.doesNotMatch(call.prompt ?? "", /VERIFY IN THE RUNNING APP/)
    assert.ok(call.args.join(" ").includes("mcp__playwright") && call.args.includes("--mcp-config"), "the browser tool is there")
    assert.deepEqual(
      w.sql<{ name: string; ok: number }>("SELECT name, ok FROM trace WHERE name LIKE 'verify attempt%'").map((r) => [r.name, r.ok]),
      [["verify attempt 1", 1]],
    )
    assert.equal(w.sql("SELECT k FROM kv WHERE k LIKE 'verifyskip:%'").length, 0, "no skip line: this ticket is what writes the skill")
  } finally {
    w.clean()
  }
})

test("gates.verify observe (the default): a build with no Verify line ships, the gate records would-block", () => {
  const w = world({ scenario: build("Added the helper."), files: SKILL, project: ["builderVerify: on"] })
  try {
    w.addTicket(...TICKET)
    w.runUntilIdle()
    assert.equal(w.log().filter((c) => c.role === "build").length, 1, "not sent back")
    assert.match(stamp(w), / verify=none$/m)
    assert.deepEqual(
      w.sql<{ outcome: string }>("SELECT outcome FROM gate_events WHERE gate='verify'").map((r) => r.outcome),
      ["would-block"],
    )
  } finally {
    w.clean()
  }
})

test("gates.verify enforce: a build with no Verify line is sent back; the second try reports a pass and ships", () => {
  const second = build("Added the helper.\nVerify: pass - opened the app and called farewell").roles.build[0]
  const first = build("Added the helper.").roles.build[0]
  const w = world({ scenario: { roles: { build: [first, second] } }, files: SKILL, project: ["builderVerify: on", "gates_verify: enforce"] })
  try {
    w.addTicket(...TICKET)
    w.runUntilIdle()
    assert.equal(w.log().filter((c) => c.role === "build").length, 2, "sent back once")
    assert.match(w.log().filter((c) => c.role === "build")[1].prompt ?? "", /Builder verify: the builder reported no verify result/)
    assert.deepEqual(
      w.sql<{ outcome: string }>("SELECT outcome FROM gate_events WHERE gate='verify' ORDER BY id").map((r) => r.outcome),
      ["block", "pass"],
    )
    assert.match(stamp(w), / verify=pass$/m)
  } finally {
    w.clean()
  }
})

test("the verify run is a run-trace stage with its steps; a skill-caused failure is on the trace", () => {
  const reply =
    "Added the helper.\nVerify-step: start | pass | started | ms=1000\nVerify-step: check | fail | the skill names a button that is gone | ms=500 | cause=skill\nVerify: fail - skill out of date"
  const w = world({ scenario: build(reply), files: SKILL, project: ["builderVerify: on"] })
  try {
    w.addTicket(...TICKET)
    w.runUntilIdle()
    assert.deepEqual(
      w.sql<{ name: string; ok: number }>("SELECT name, ok FROM trace WHERE name LIKE 'verify attempt%'").map((r) => [r.name, r.ok]),
      [["verify attempt 1", 0]],
    )
    assert.deepEqual(
      w.sql<{ kind: string; cause: string }>("SELECT kind, cause FROM verify_steps ORDER BY id").map((r) => [r.kind, r.cause]),
      [
        ["start", ""],
        ["check", "skill"],
      ],
    )
    assert.match(stamp(w), / verify=fail$/m)
  } finally {
    w.clean()
  }
})
