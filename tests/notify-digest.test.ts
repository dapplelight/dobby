// notify.digest: urgent/digest score (rule fallback, Jev answer), the held batch and when it goes out.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

process.env.DOBBY_DIR = mkdtempSync(`${tmpdir()}/dobby-notify-digest-`)
process.env.JEV_API_KEY = "" // no key: the rule decides
const { open } = await import("../src/db.ts")
const { urgentByRule, urgent, holdForDigest, flushDigest, digestText } = await import("../src/notify.ts")

const step = { kind: "ticket", project: "shop", ticket: 7, title: "Add cart", step: "building" } as const

test("rule: progress is digest; buttons, approvals, stuck, health and failed tickets are urgent", async () => {
  assert.equal(urgentByRule(step), false)
  assert.equal(urgentByRule({ kind: "shipped", project: "shop" }), false)
  assert.equal(urgentByRule(step, [{ text: "Approve", data: "approve 7" }]), true)
  assert.equal(urgentByRule({ ...step, step: "failed" }), true)
  for (const kind of ["approval", "stuck", "health", "review", "brief", "ask"] as const) assert.equal(urgentByRule({ kind }), true, kind)
  assert.equal(urgentByRule(undefined), true, "no event = the approval default = urgent")
  assert.equal(await urgent("building…", step), false, "no Jev key: the rule score stands")
})

test("a Jev key alone sends nothing: the jev tool is opt-in", async () => {
  process.env.JEV_API_KEY = "test-key-not-real"
  const calls: string[] = []
  const f = (async (u: string) => (calls.push(u), new Response("{}", { status: 500 }))) as unknown as typeof fetch
  try {
    assert.equal(await urgent("building…", step, undefined, f), false)
  } finally {
    process.env.JEV_API_KEY = ""
  }
  assert.deepEqual(calls, [])
})

test("held messages go out as one digest once the oldest has waited the hours; off = at once", async () => {
  const db = open(":memory:")
  const t0 = Date.parse("2026-11-15T08:00:00Z")
  holdForDigest(db, "Add cart: building\nmore", step, t0)
  holdForDigest(db, "Shipped fix", { kind: "shipped", project: "shop" }, t0 + 60_000)
  const sent: string[] = []
  const send = async (t: string) => void sent.push(t)
  assert.equal(await flushDigest(db, { now: t0 + 3 * 3600_000, send, on: true, hours: 4 }), 0, "3h of 4h: still held")
  assert.equal(await flushDigest(db, { now: t0 + 4 * 3600_000, send, on: true, hours: 4 }), 2)
  assert.equal(sent.length, 1, "one message for both")
  assert.match(sent[0], /2 updates since the last digest\n• shop: Add cart: building\n• shop: Shipped fix/)
  assert.equal(await flushDigest(db, { now: t0 + 9 * 3600_000, send, on: true }), 0, "nothing left")
  holdForDigest(db, "late", step, t0)
  assert.equal(await flushDigest(db, { now: t0, send, on: false }), 1, "digest turned off: flush now")
})

test("digest text caps at 30 lines", () => {
  const t = digestText(Array.from({ length: 33 }, (_, i) => ({ project: "", line: `n${i}` })))
  assert.equal(t.split("\n").length, 32)
  assert.match(t, /…and 3 more$/)
})
