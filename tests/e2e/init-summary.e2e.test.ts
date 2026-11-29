// #1730: `dobby init <repo> --yes` says how many backlog tickets onboarding filed (id range, how to see and queue them), and queues none.
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { test } from "node:test"
import { world } from "./harness.ts"

const reply = [
  { type: "ticket", title: "Add a farewell helper", done_when: "farewell() exists", size: "S", source: "README.md" },
  { type: "ticket", title: "Document the install steps", done_when: "README has an install section", size: "S", source: "README.md" },
  { type: "idea", title: "Add a changelog", source: "README.md" },
  {
    type: "rules",
    goal: "A small greeting library",
    deadline: "none",
    scope: "greetings",
    may_do: "small fixes",
    always_ask: "publishing",
    specialists: "none",
    verify: "node --test",
    install: "true",
  },
]
  .map((l) => JSON.stringify(l))
  .join("\n")

test("init <repo> --yes: names the tickets filed (#A to #B), how to list them, and leaves every one in backlog", () => {
  const w = world({ scenario: { roles: { onboard: [{ reply }] } } })
  try {
    const d = `${w.dir.projects}/widget`
    mkdirSync(d)
    w.git(d, "init", "-q", "-b", "main")
    w.git(d, "commit", "-q", "--allow-empty", "-m", "x")
    const r = w.dobby("init", "widget", "--yes")
    assert.equal(r.code, 0, r.out)
    const rows = w.sql<{ id: number; status: string }>("SELECT id, status FROM tickets WHERE project='widget' ORDER BY id")
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map((t) => t.status),
      ["backlog", "backlog"],
    )
    assert.equal(w.sql("SELECT 1 FROM tickets WHERE status='ready'").length, 0)
    const [a, b] = rows.map((t) => t.id)
    assert.match(r.out, new RegExp(`Filed 2 backlog tickets from the docs \\(#${a} to #${b}\\)\\. Nothing runs until you queue one\\.`))
    assert.match(r.out, new RegExp(`See them: dobby list --all · queue one: dobby queue ${a}`))
    assert.match(r.out, /Saved 1 idea: dobby ideas widget/)
    assert.match(r.out, /Notes: .*widget\.onboard\.md, .*widget\.knowledge\.md/)
    assert.doesNotMatch(r.out, /onboarded widget:/)
    assert.ok(w.kv("promote-hold:widget"), "the Lead still holds the first backlog")
  } finally {
    w.clean()
  }
})

test("init <repo> --yes with lead.onboardPromote auto: does not say nothing runs, no hold is set", () => {
  const w = world({ config: { lead: { onboardPromote: "auto" } }, scenario: { roles: { onboard: [{ reply }] } } })
  try {
    const d = `${w.dir.projects}/widget`
    mkdirSync(d)
    w.git(d, "init", "-q", "-b", "main")
    w.git(d, "commit", "-q", "--allow-empty", "-m", "x")
    const r = w.dobby("init", "widget", "--yes")
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /Filed 2 backlog tickets from the docs \(#\d+ to #\d+\)\. The Lead may queue some \(lead\.onboardPromote: auto\)\./)
    assert.doesNotMatch(r.out, /Nothing runs until/)
    assert.equal(w.kv("promote-hold:widget"), undefined)
  } finally {
    w.clean()
  }
})

test("init <repo> --yes: no tickets from the docs says so, and leaves out the ideas line", () => {
  const w = world({
    scenario: {
      roles: {
        onboard: [{ reply: JSON.stringify({ type: "rules", goal: "g", deadline: "none", scope: "s", may_do: "m", always_ask: "a", specialists: "none", verify: "node --test", install: "true" }) }],
      },
    },
  })
  try {
    const d = `${w.dir.projects}/widget`
    mkdirSync(d)
    w.git(d, "init", "-q", "-b", "main")
    w.git(d, "commit", "-q", "--allow-empty", "-m", "x")
    const r = w.dobby("init", "widget", "--yes")
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /No backlog tickets filed from the docs\./)
    assert.doesNotMatch(r.out, /Saved \d+ idea|dobby list --all/)
  } finally {
    w.clean()
  }
})
