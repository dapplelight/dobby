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
const fail = (project: string, title: string, note: string) => {
  const { id } = addTicket(db, { project, title })
  setTicket(db, id, { status: "failed", note })
  return id
}
const state = (id: number) => db.prepare("SELECT status, note, dup_of FROM tickets WHERE id=?").get(id) as { status: string; note: string; dup_of: string | null }
const T = 1e10 // a clock far from 0, so the first pass is never inside the hourly throttle
const gh = (s: string) => () => ({ ok: true, out: `${s}\n` })
// answers `s` only for pull/<pr>, OPEN for every other PR, and counts the asks about that PR: other failed tickets in the shared db must not be shipped
const ghFor = (pr: string, s: string, seen?: { calls: number; limit?: number }) => (_c: string, a: string[], _d?: string, t?: number) => {
  if (a[2] !== pr) return { ok: true, out: "OPEN\n" }
  if (seen) {
    seen.calls++
    seen.limit = t
  }
  return { ok: true, out: `${s}\n` }
}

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

test("a failed ticket whose PR merged ships, and its waiting dependent becomes buildable", async () => {
  const { shipMerged } = await import("../src/needs-you-clean.ts")
  const { unblocked } = await import("../src/lib.ts")
  const free = (id: number) => !!db.prepare(`SELECT 1 FROM tickets WHERE id=? AND ${unblocked()}`).get(id)
  const parent = fail("shipme", "Parent", "ship failed after rebase\nhttps://github.com/o/shipme/pull/40")
  const { id: kid } = addTicket(db, { project: "shipme", title: "Kid", depends_on: parent, status: "ready" })
  assert.equal(free(kid), false) // held while the parent is failed
  assert.deepEqual(shipMerged(db, 5, gh("OPEN"), T), [])
  assert.equal(state(parent).status, "failed")
  assert.equal(shipMerged(db, 5, ghFor("40", "MERGED"), T + 6 * 60_000).length, 1)
  assert.equal(state(parent).status, "shipped")
  assert.match(state(parent).note, /pull\/40/)
  assert.equal(free(kid), true)
})

test("shipMerged asks gh with a timeout, and at most once per its interval", async () => {
  const { shipMerged } = await import("../src/needs-you-clean.ts")
  const id = fail("shipthrottle", "Slow", "ship failed\nhttps://github.com/o/shipthrottle/pull/50")
  const seen = { calls: 0, limit: undefined as number | undefined }
  const g = (s: string) => ghFor("50", s, seen)
  assert.deepEqual(shipMerged(db, 5, g("OPEN"), 2 * T), [])
  assert.equal(seen.calls, 1)
  assert.ok(seen.limit && seen.limit > 0) // a hung gh cannot freeze the tick
  assert.deepEqual(shipMerged(db, 5, g("MERGED"), 2 * T + 60_000), []) // under 5 min since the last pass: gh not asked
  assert.equal(seen.calls, 1)
  assert.equal(state(id).status, "failed")
  assert.deepEqual(shipMerged(db, 0, g("MERGED"), 2 * T + 9e9), []) // 0 = off
  assert.equal(seen.calls, 1)
  assert.equal(shipMerged(db, 5, g("MERGED"), 2 * T + 6 * 60_000).length, 1)
  assert.equal(state(id).status, "shipped")
})
