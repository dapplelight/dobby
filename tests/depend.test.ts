// dobby depend: set, drop, refuse loops and other projects; claimTicket lets only one process start a ticket. Offline, :memory: db.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-dep-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { dependText } = await import("../src/actions.ts")

test("dependText: waits on a parent, refuses loops and other projects, none drops it", () => {
  const db = open(":memory:")
  const a = L.addTicket(db, { project: "alpha", title: "parent" }).id
  const b = L.addTicket(db, { project: "alpha", title: "child" }).id
  const c = L.addTicket(db, { project: "beta", title: "elsewhere" }).id
  assert.match(dependText(db, b, a), /waits on #\d+ \(parent/)
  assert.equal(L.getTicket(db, b)?.depends_on, a)
  assert.notEqual(L.waitsOn(db, L.getTicket(db, b)!), "", "the queue holds it")
  assert.throws(() => dependText(db, a, b), /loop/)
  assert.throws(() => dependText(db, b, c), /own project/)
  assert.match(dependText(db, b, null), /waits on nothing/)
  assert.equal(L.getTicket(db, b)?.depends_on, null)
})

test("claimTicket: a second claim of a running ticket fails", () => {
  const db = open(":memory:")
  const id = L.addTicket(db, { project: "alpha", title: "x" }).id
  assert.equal(L.claimTicket(db, id), true)
  assert.equal(L.claimTicket(db, id), false, "another process already runs it")
})
