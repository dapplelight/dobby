// dobby_read status since=<token or time>: one "no change" line while ticket states, inbox and pauses stay the same; the full text plus a token otherwise. Offline.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-since-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const { runAction } = await import("../src/actions.ts")
const { setPause } = await import("../src/pause.ts")

const status = async (db: any, since?: string) => (await runAction(db, "status", { since, detail: "full" })).text
const tokenOf = (t: string) => t.match(/token: (s-\w+)/)![1]

test("status since: a token returns one line while nothing changed, the full text and a new token after a change", async () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES ('tally','Add thing','ready',datetime('now'),datetime('now'))").run()
  const first = await status(db, "now")
  assert.match(first, /Building now/)
  const token = tokenOf(first)
  const same = await status(db, token)
  assert.match(same, /^no change since .+\. token: s-\w+$/)
  assert.equal(tokenOf(same), token)
  assert.equal(same.split("\n").length, 1)
  db.prepare("UPDATE tickets SET status='running'").run()
  const changed = await status(db, token)
  assert.match(changed, /Building now/)
  assert.notEqual(tokenOf(changed), token)
  assert.match(await status(db), /Building now/) // no since: the text as before, no token
  assert.doesNotMatch(await status(db), /token: s-/)
})

test("status since a time: no change when the state was first seen before it; builders paused and idle say so with the pause start", async () => {
  const db = open(":memory:")
  await status(db) // records the state
  const later = new Date(Date.now() + 60_000).toISOString()
  assert.match(await status(db, later), /^no change since /)
  setPause(db, { kind: "builders" }, true, "me", { now: Date.now() })
  const changed = await status(db, later)
  assert.match(changed, /Paused/)
  const idle = await status(db, tokenOf(changed))
  assert.match(idle, /^no change since .+ Builders paused since .+, nothing running\. token: s-\w+$/)
  db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES ('tally','Busy','running',datetime('now'),datetime('now'))").run()
  assert.match(await status(db, tokenOf(changed)), /Building now/)
})

test("status since: an inbox item's age ticking does not change the token", async () => {
  const db = open(":memory:")
  const old = new Date(Date.now() - 4 * 60_000).toISOString()
  db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES ('tally','Wait for OK','approval',?,?)").run(old, old)
  const token = tokenOf(await status(db, "now"))
  const aged = new Date(Date.now() - 3 * 3_600_000).toISOString() // the row's age text goes from minutes to hours
  db.prepare("UPDATE tickets SET updated_at=?").run(aged)
  assert.match(await status(db, token), /^no change since /)
  db.prepare("UPDATE tickets SET status='merged'").run() // the item leaves the inbox: a real change
  assert.doesNotMatch(await status(db, token), /^no change since /)
})
