// Needs-you cleans itself: failed tickets on a merged/closed PR are declined as stale, identical failed tickets fold into the newest. Offline: fake gh.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-nyc-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.JEV_API_KEY = ""
const { open } = await import("../src/db.ts")
const { addTicket, setTicket } = await import("../src/lib.ts")
const { cleanNeedsYou } = await import("../src/needs-you-clean.ts")
const { needsMe } = await import("../src/dashboard.ts")

const db = open()
const fail = (project: string, title: string, note: string) => { const { id } = addTicket(db, { project, title }); setTicket(db, id, { status: "failed", note }); return id }
const state = (id: number) => db.prepare("SELECT status, note, dup_of FROM tickets WHERE id=?").get(id) as { status: string; note: string; dup_of: string | null }
const T = 1e10 // a clock far from 0, so the first pass is never inside the hourly throttle
const gh =(s: string) => () => ({ ok: true, out: `${s}\n` })

test("15 identical failed tickets and 3 on merged PRs leave 1 in needs-you", () => {
  const same = Array.from({ length: 15 }, () => fail("tally", "Add the thing", "verify failed: 2 tests"))
  const merged = [1, 2, 3].map((n) => fail("tally", `Other ${n}`, `review still fails\nhttps://github.com/o/tally/pull/${n}`))
  const other = fail("tally", "Different title", "verify failed: 2 tests")
  assert.equal(cleanNeedsYou(db, 60, gh("MERGED"), T).length, 3 + 14)
  assert.equal(state(same[14]).status, "failed")
  assert.equal(state(same[0]).dup_of, `t${same[14]}`)
  assert.match(state(same[0]).note, /^folded into #\d+/)
  for (const id of merged) assert.match(state(id).note, /^closed as stale: its PR .* is merged/)
  const groups = needsMe(db, Date.now()).flatMap((g) => g.items.filter((i) => i.title.startsWith("Add the thing")))
  assert.equal(groups.length, 1)
  assert.match(groups[0].title, /\(15 identical failures\)/)
  assert.equal(state(other).status, "failed")
})

test("an open PR is left alone, and a second pass within the hour does nothing", () => {
  const id = fail("tally", "Open one", "review still fails\nhttps://github.com/o/tally/pull/9")
  assert.deepEqual(cleanNeedsYou(db, 60, gh("MERGED"), T + 1000), []) // under an hour since the last pass: skipped, gh not asked
  assert.equal(state(id).status, "failed")
  assert.deepEqual(cleanNeedsYou(db, 60, gh("OPEN"), T + 61 * 60_000), [])
  assert.equal(state(id).status, "failed")
  assert.deepEqual(cleanNeedsYou(db, 0, gh("MERGED"), 9e12), []) // 0 = off
  assert.equal(state(id).status, "failed")
})
