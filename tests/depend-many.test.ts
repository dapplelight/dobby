// A ticket can wait on several tickets: add takes a list, edit changes it, readiness needs every one shipped, old single depends_on values still work. Offline, :memory: db.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-depmany-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const A = await import("../src/actions.ts")

const mk = (db: ReturnType<typeof open>, title: string, project = "alpha") => L.addTicket(db, { project, title }).id

test("add with a list: ready only once every parent shipped (mixed states)", () => {
  const db = open(":memory:")
  const [a, b, c] = [mk(db, "a"), mk(db, "b"), mk(db, "c")]
  const kid = L.addTicket(db, { project: "alpha", title: "kid", depends_on: [a, b, c] }).id
  assert.deepEqual(L.depsOf(db, kid), [a, b, c])
  assert.equal(L.waitsCount(db, kid), "waits on 3 of 3")
  L.setTicket(db, a, { status: "shipped" })
  assert.equal(L.waitsCount(db, kid), "waits on 2 of 3")
  L.setTicket(db, b, { status: "declined" }) // a declined parent never shipped: it still holds the ticket
  assert.equal(L.waitsCount(db, kid), "waits on 2 of 3")
  assert.match(L.waitsOn(db, L.getTicket(db, kid)!), /waits on 2 of 3 tickets to ship \(#\d+, #\d+\)/)
  assert.notEqual(L.nextTicket(db)?.id, kid, "the queue does not hand it out")
  L.setTicket(db, b, { status: "shipped" })
  assert.match(L.waitsOn(db, L.getTicket(db, kid)!), /waits for #\d+ /, "one left: the single-parent wording")
  assert.notEqual(L.nextTicket(db)?.id, kid)
  L.setTicket(db, c, { status: "shipped" })
  assert.equal(L.waitsOn(db, L.getTicket(db, kid)!), "")
  assert.equal(L.nextTicket(db)?.id, kid)
})

test("a legacy single depends_on value (no ticket_deps row) still holds the ticket and shows in show", async () => {
  const db = open(":memory:")
  const p = mk(db, "old parent"),
    kid = mk(db, "old kid")
  db.prepare("UPDATE tickets SET depends_on=? WHERE id=?").run(p, kid)
  assert.deepEqual(L.depsOf(db, kid), [p])
  assert.notEqual(L.waitsOn(db, L.getTicket(db, kid)!), "")
  assert.match(await A.showText(db, kid, "short"), new RegExp(`waits on: #${p} old parent \\[ready\\]`))
  L.setTicket(db, p, { status: "shipped" })
  assert.equal(L.waitsOn(db, L.getTicket(db, kid)!), "")
})

test("editTicketText --after: replaces the list, none drops it, loops and other projects refused", () => {
  const db = open(":memory:")
  const [a, b, c, kid] = [mk(db, "a"), mk(db, "b"), mk(db, "c"), mk(db, "kid")]
  const other = mk(db, "elsewhere", "beta")
  assert.match(A.editTicketText(db, kid, { after: [a, b] }), /waits on #\d+, #\d+ \(waits on 2 of 2\)/)
  assert.deepEqual(L.depsOf(db, kid), [a, b])
  assert.match(A.editTicketText(db, kid, { after: [c] }), /waits on #\d+/)
  assert.deepEqual(L.depsOf(db, kid), [c], "the list is replaced, not added to")
  assert.equal(L.getTicket(db, kid)?.depends_on, c)
  assert.throws(() => A.editTicketText(db, c, { after: [kid] }), /loop/)
  assert.throws(() => A.editTicketText(db, kid, { after: [kid] }), /itself/)
  assert.throws(() => A.editTicketText(db, kid, { after: [other] }), /own project/)
  assert.throws(() => A.editTicketText(db, kid, { after: [9999] }), /no ticket #9999/)
  assert.deepEqual(L.depsOf(db, kid), [c], "a refused edit changes nothing")
  assert.match(A.editTicketText(db, kid, { after: null }), /waits on nothing/)
  assert.deepEqual(L.depsOf(db, kid), [])
  assert.equal(L.getTicket(db, kid)?.depends_on, null)
  L.setTicket(db, a, { status: "shipped" })
  assert.throws(() => A.editTicketText(db, a, { after: [b] }), /already shipped/, "a shipped ticket is not edited")
})

test("show lists every dependency with its state; list says waits on N of M; --after parses a list", async () => {
  const db = open(":memory:")
  const [a, b] = [mk(db, "first"), mk(db, "second")]
  L.setTicket(db, a, { status: "shipped" })
  const kid = mk(db, "third")
  A.editTicketText(db, kid, { after: [a, b] })
  const shown = await A.showText(db, kid, "short")
  assert.match(shown, /waits on: #\d+ first \[shipped\] \(done, no longer holds it\)/)
  assert.match(shown, /waits on: #\d+ second \[ready\]\n/)
  assert.match(A.listText(db, true), /third\s+\(waits on 1 of 2\)/)
  assert.match(A.listText(db), /waits on 1 of 2/)
  assert.deepEqual(A.afterIds("12,15, 20"), [12, 15, 20])
  assert.deepEqual(A.afterIds("none"), [])
  assert.throws(() => A.afterIds("12,x"), /--after takes ticket ids/)
})

test("a chained split part: the first part waits on the list, the next on the one before", () => {
  const db = open(":memory:")
  const [a, b] = [mk(db, "a"), mk(db, "b")]
  const text = Array.from({ length: 8 }, (_, i) => `(${i + 1}) part ${i + 1}`).join(" ")
  const r = L.addTicket(db, { project: "alpha", title: "Big", done_when: text, size: "L", split: true, depends_on: [a, b] })
  assert.deepEqual(L.depsOf(db, r.id), [a, b])
  assert.deepEqual(L.depsOf(db, r.parts[0]), [r.id])
})

test("a failed dependency is named in every status line, and the owner is told once", async () => {
  const db = open(":memory:")
  const [a, b] = [mk(db, "Parent job"), mk(db, "Other job")]
  const kid = L.addTicket(db, { project: "alpha", title: "kid", depends_on: [a] }).id
  const kid2 = L.addTicket(db, { project: "alpha", title: "kid two", depends_on: [a, b] }).id
  for (const k of [kid, kid2]) L.setTicket(db, k, { status: "ready" })
  L.setTicket(db, a, { status: "failed", note: "needs you: pick one" })
  assert.equal(L.waitsCount(db, kid), "waits on Parent job, which failed")
  assert.equal(L.waitsCount(db, kid2), "waits on Parent job, which failed (+1 more)")
  assert.equal(L.waitsOn(db, L.getTicket(db, kid)!), "waits on Parent job, which failed")
  assert.match(A.listText(db), /kid {2}\(alpha.*\n {4}waits on Parent job, which failed\n/)
  assert.match(A.listText(db, true), /kid.*\(waits on Parent job, which failed\)/)
  assert.match((await import("../src/view.ts")).statusText(db, Date.now(), undefined, undefined, true), /kid waits on Parent job, which failed/)
  const dash = (await import("../src/dashboard.ts")).queueView(db, Date.now())
  assert.ok(dash.order.some((r: { id: number; state: string }) => r.id === kid && r.state === "Waits on Parent job, which failed"))
  assert.match(L.waitsOn(db, L.getTicket(db, kid2)!), /^waits on Parent job, which failed \(\+1 more\)$/)
  const first = [...L.depNotices(db)]
  assert.equal(first.length, 1, "one notice for the one failed parent")
  assert.match(first[0].text, / failed, so 2 ticket\(s\).*kid \(alpha, ticket \d+\); kid two \(alpha, ticket \d+\)/s)
  assert.equal([...L.depNotices(db)].length, 0, "the next cycle says nothing more")
  L.setTicket(db, a, { status: "ready", note: "" }) // re-queued: no longer failed, so the plain count is back
  assert.equal(L.waitsCount(db, kid), "waits on 1 of 1")
  assert.equal(L.waitsCount(db, kid2), "waits on 2 of 2")
  // a second failed parent is its own notice; taking only the first leaves the second for the next cycle
  L.setTicket(db, a, { status: "failed" })
  L.setTicket(db, b, { status: "failed" })
  db.prepare("UPDATE tickets SET updated_at='2099-01-01T00:00:00Z' WHERE id=?").run(a) // failed again: a new state, a new notice
  const gen = L.depNotices(db)
  assert.equal(gen.next().done, false)
  assert.equal([...L.depNotices(db)].length, 1, "the one not taken yet is still owed")
})
