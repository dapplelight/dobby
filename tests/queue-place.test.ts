// A newcomer's place in line on status and the dashboard queue, and the builders `dobby init` suggests. Offline.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-place-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const { queuePlace, suggestWorkers } = await import("../src/queue-place.ts")
const { statusText } = await import("../src/view.ts")
const { queueView } = await import("../src/dashboard.ts")

const NOW = Date.parse("2026-11-16T12:00:00Z")
const add = (db: any, project: string, status: string) =>
  Number(
    db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES (?,?,?,?,?)").run(project, "A thing", status, "2026-11-16T10:00:00Z", "2026-11-16T11:00:00Z").lastInsertRowid,
  )
const onboarded = (db: any, project: string, at: string) => db.prepare("INSERT INTO kv VALUES (?, ?)").run(`onboarded:${project}`, at)

test("a newcomer's tickets: queued count, which one is building, next in the usual build time", () => {
  const db = open(":memory:")
  onboarded(db, "authlib", "2026-11-16T09:00:00Z")
  add(db, "authlib", "running")
  add(db, "authlib", "ready")
  add(db, "authlib", "ready")
  assert.deepEqual(queuePlace(db, NOW), ["3 queued for authlib, building 1 of 3"]) // no finished builds yet: no estimate
  for (const ms of [10, 20, 30].map((m) => m * 60_000)) db.prepare("INSERT INTO runs (at,project,kind,ok,duration_ms) VALUES (?,?,?,?,?)").run("2026-11-16T10:30:00Z", "x", "build", 1, ms)
  assert.deepEqual(queuePlace(db, NOW), ["3 queued for authlib, building 1 of 3, next in ~20 min"])
  add(db, "authlib", "shipped") // one already shipped from this batch: the next one is the 2nd of 4
  assert.deepEqual(queuePlace(db, NOW), ["3 queued for authlib, building 2 of 4, next in ~20 min"])
})

test("nothing building: waits for a builder; a project onboarded long ago shows nothing", () => {
  const db = open(":memory:")
  onboarded(db, "authlib", "2026-11-16T09:00:00Z")
  onboarded(db, "old", "2026-09-01T09:00:00Z")
  add(db, "authlib", "ready")
  add(db, "old", "ready")
  add(db, "old", "running")
  assert.deepEqual(queuePlace(db, NOW), ["1 queued for authlib, waiting for a builder"])
})

test("status and the dashboard queue carry the line", () => {
  const db = open(":memory:")
  add(db, "authlib", "running")
  add(db, "authlib", "ready") // not onboarded yet counts as new
  assert.match(statusText(db, Date.now()), /2 queued for authlib, building 1 of 2/)
  assert.deepEqual(queueView(db, Date.now()).places, ["2 queued for authlib, building 1 of 2"])
})

test("suggestWorkers: a quarter of the memory in GB, held down by the plan", () => {
  assert.deepEqual(suggestWorkers(16), { n: 4, why: "16 GB memory" })
  assert.equal(suggestWorkers(8).n, 2)
  assert.equal(suggestWorkers(3).n, 1)
  assert.equal(suggestWorkers(64).n, 8)
  assert.deepEqual(suggestWorkers(32, 20), { n: 2, why: "32 GB memory, your $20 plan" })
  assert.equal(suggestWorkers(32, 100).n, 4)
  assert.equal(suggestWorkers(32, 20, true).n, 8) // an API key has no plan window
})
