// dobby status <project>: every section narrows to one project; no argument is unchanged; an unknown name lists the known ones.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-status-project-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const { statusText, costLine, healthLine } = await import("../src/view.ts")
const { setPause } = await import("../src/pause.ts")
const { runAction } = await import("../src/actions.ts")

const NOW = Date.parse("2026-11-16T12:00:00Z")
const add = (db: any, project: string, title: string, status: string) =>
  Number(db.prepare("INSERT INTO tickets (project,title,status,created_at,updated_at) VALUES (?,?,?,?,?)").run(project, title, status, "2026-11-16T10:00:00Z", "2026-11-16T11:30:00Z").lastInsertRowid)

function world() {
  const db = open(":memory:")
  for (const p of ["alpha", "beta"]) {
    add(db, p, `${p} building`, "running")
    add(db, p, `${p} fixing`, "fixing")
    add(db, p, `${p} shipped`, "shipped")
    add(db, p, `${p} failed`, "failed")
    add(db, p, `${p} queued`, "ready")
  }
  const costly = add(db, "beta", "beta costly", "running")
  db.prepare("INSERT INTO runs (at,project,ticket,kind,ok,cost_usd) VALUES (?,?,?,?,?,?)").run("2026-11-16T11:00:00Z", "beta", costly, "build", 1, 40)
  const cheap = add(db, "alpha", "alpha costly", "running")
  db.prepare("INSERT INTO runs (at,project,ticket,kind,ok,cost_usd) VALUES (?,?,?,?,?,?)").run("2026-11-16T11:00:00Z", "alpha", cheap, "build", 1, 10)
  db.prepare("INSERT INTO kv VALUES (?, ?)").run(
    "health:pipeline",
    JSON.stringify({
      checks: [
        { check: "stuck", ok: false, text: "1 ticket(s) have not moved: beta building" },
        { check: "jobs", ok: true, text: "ok" },
      ],
    }),
  )
  setPause(db, { project: "alpha" }, true, "owner", { now: NOW })
  setPause(db, { project: "beta" }, true, "owner", { now: NOW })
  return db
}

test("one project: every section shows only that project", () => {
  const db = world()
  const t = statusText(db, NOW, undefined, "alpha", true)
  assert.match(t, /Building now \(2\): alpha building, alpha costly/)
  assert.match(t, /Waiting on a review fix \(1\)/)
  assert.match(t, /Shipped today \(1\)/)
  assert.match(t, /Needs you \(1\):\n\nalpha failed \(alpha, ticket \d+\)\n  Not finished: no reason was recorded/)
  assert.match(t, /Paused: project alpha/)
  assert.doesNotMatch(t, /beta/)
  assert.doesNotMatch(statusText(db, NOW, undefined, "beta"), /alpha/)
})

test("one project: costliest and health narrow too", () => {
  const db = world()
  assert.match(costLine(db, NOW)[0], /beta costly/) // all projects: beta is the costliest
  assert.match(costLine(db, NOW, "alpha")[0], /alpha costly/)
  assert.doesNotMatch(costLine(db, NOW, "alpha")[0], /beta/)
  assert.match(healthLine(db, "beta"), /beta building/)
  assert.equal(healthLine(db, "alpha"), "Health: no problems for alpha")
  assert.match(healthLine(db), /beta building/) // unfiltered: unchanged
})

test("one project: pipeline-wide health problems still show", () => {
  const db = world()
  db.prepare("UPDATE kv SET v=? WHERE k='health:pipeline'").run(
    JSON.stringify({
      checks: [
        { check: "stuck", ok: false, text: "1 ticket(s) have not moved: beta building" },
        { check: "claude", ok: false, text: "Claude has been signed out for 45 minutes (run claude, then /login)" },
      ],
    }),
  )
  assert.match(healthLine(db, "alpha"), /signed out/)
  assert.doesNotMatch(healthLine(db, "alpha"), /beta/)
})

test("no argument keeps the whole board", () => {
  const db = world()
  const t = statusText(db, NOW, undefined, undefined, true)
  assert.match(t, /Building now \(4\)/)
  assert.match(t, /Needs you \(2\)/)
  assert.match(t, /project alpha.*project beta/)
  assert.equal(statusText(db, NOW, undefined, undefined, true), t)
})

test("unknown project: the known names, as a refusal", async () => {
  const db = world()
  await assert.rejects(runAction(db, "status", { project: "nope" }), (e: Error & { code?: string }) => /No project "nope"\. Known projects: alpha, beta/.test(e.message))
  assert.match((await runAction(db, "status", { project: "alpha", detail: "full" })).text, /Building now \(2\)/)
  assert.match((await runAction(db, "status", { detail: "full" })).text, /Building now \(4\)/)
})
