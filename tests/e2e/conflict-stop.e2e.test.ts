// A branch that conflicts with main costs nothing: no build runs on it (issue 365). Dobby restarts the ticket once from today's main
// on a new branch (10 Nov: parallel tickets on the same files rot each other); only a fix ticket or a second clash waits for the owner.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { test } from "node:test"
import { world } from "./harness.ts"

test("a ticket branch that conflicts with main is not built on: restarted once from main on a fresh branch", () => {
  const w = world({ scenario: "happy-path" })
  try {
    const id = w.addTicket("Change the greeting", "src/greet.js says hi")
    const edit = (text: string) => {
      writeFileSync(`${w.repo}/src/greet.js`, text)
      w.git(w.repo, "commit", "-qam", text)
    }
    w.git(w.repo, "checkout", "-qb", `dobby/${id}`)
    edit("export const greet = (name) => `Hi, ${name}`\n")
    w.git(w.repo, "push", "-q", "origin", `dobby/${id}`)
    w.git(w.repo, "checkout", "-q", "main")
    edit("export const greet = (name) => `Hey, ${name}`\n")
    w.git(w.repo, "push", "-q", "origin", "main")
    const t = w.tick()
    assert.ok(!w.roles().includes("build"), "no build ran on the conflicting branch")
    assert.equal(w.ticket(id).status, "ready")
    assert.equal(w.ticket(id).branch, `dobby/${id}-fresh`)
    assert.match(w.ticket(id).note ?? "", /^restarted fresh from main: the old branch conflicted in src\/greet\.js/)
    assert.match(t.out, /restarted fresh on dobby\/\d+-fresh/)
    w.tick()
    assert.ok(w.roles().includes("build"), "the next tick builds it from today's main")
  } finally {
    w.clean()
  }
})
