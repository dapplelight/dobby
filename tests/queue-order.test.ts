// The queue views (dashboard, `dobby status`, `dobby list`) list ready tickets in the order nextTicket takes them, with why one is passed over. Offline.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-queue-order-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.DOBBY_PROJECTS = `${dir}/drafts`
mkdirSync(`${dir}/drafts`)
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/drafts` } }))
writeFileSync(`${dir}/drafts/beta.md`, `---\nrepo: ${dir}/beta\nbase: main\ninstall: npm ci\nverify: npm test\nsize_L: action=split\n---\n## Goal\nShip beta.\n`) // in beta an L ticket is split first, not built
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { queueView } = await import("../src/dashboard.ts")
const { statusText } = await import("../src/view.ts")
const { listText } = await import("../src/actions.ts")
const { parsePause } = await import("../src/pause.ts")
const { pauseAct, reorderText } = await import("../src/actions.ts")

const add = (db: any, project: string, title: string, status: string, o: { size?: string; priority?: number; done_when?: string } = {}) =>
  Number(
    db
      .prepare("INSERT INTO tickets (project,title,done_when,size,priority,status,created_at,updated_at) VALUES (?,?,?,?,?,?,datetime('now'),datetime('now'))")
      .run(project, title, o.done_when ?? "", o.size ?? "S", o.priority ?? 50, status).lastInsertRowid,
  )

test("the queue shows ready tickets in nextTicket's order, with the reason a builder passes one over", async () => {
  const db = open(":memory:")
  add(db, "alpha", "Running work", "running", { done_when: "edit src/lib.ts" })
  const a1 = add(db, "alpha", "Alpha first", "ready", { priority: 80 })
  const child = add(db, "alpha", "Alpha child", "ready", { priority: 90 })
  L.setDeps(db, child, [a1]) // blocked until a1 ships
  const clash = add(db, "alpha", "Alpha same files", "ready", { priority: 85, done_when: "edit src/lib.ts" })
  const b1 = add(db, "beta", "Beta first", "ready", { priority: 50 })
  const b2 = add(db, "beta", "Beta second", "ready", { priority: 40 })
  const big = add(db, "beta", "Beta big", "ready", { priority: 95, size: "L" })
  const held = add(db, "beta", "Beta held", "ready", { priority: 60 })
  await pauseAct(db, parsePause(`pause ticket ${held}`)!)

  const reasons = (id: number) => queueView(db, Date.now()).order.find((r) => r.id === id)!
  assert.match(reasons(child).waitsOn!, /#\d+/)
  assert.match(reasons(clash).waitsOn!, /src\/lib\.ts.*running #1/)
  assert.match(reasons(clash).state, /^Skipped/)
  assert.match(reasons(big).waitsOn!, /not a build size/)
  assert.equal(reasons(held).waitsOn, "paused")

  // beta has nothing running, alpha has one: beta first, then alpha; each step the top unskipped row is the ticket the next free builder takes
  const picks: number[] = []
  for (;;) {
    const top = queueView(db, Date.now()).order.find((r) => !r.running && r.waitsOn === null)
    const got = L.nextTicket(db)
    assert.equal(got?.id, top?.id, "the top unskipped row is what nextTicket takes")
    if (!got) break
    picks.push(got.id)
    db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(got.id)
  }
  assert.deepEqual(picks, [b1, a1, b2])

  // the ready rows follow the same rule when nothing is passed over: fewest running in the project, then priority, then id
  const order = queueView(db, Date.now())
    .order.filter((r) => !r.running)
    .map((r) => r.id)
  assert.deepEqual(
    order,
    [...L.readyQueue(db)].map((r) => r.t.id),
  )

  // `dobby status` and `dobby list` name the same reasons
  const status = statusText(db, Date.now(), undefined, undefined, true)
  assert.match(status, /Waiting on other tickets \(1\): Alpha child/)
  assert.match(status, /Passed over by builders \(3\)/)
  const list = listText(db)
  assert.match(list, /Alpha same files[^\n]*\n\s+Passed over: touches src\/lib\.ts/)
  assert.match(list, /Beta big[^\n]*\n\s+Passed over: not a build size/)
})

test("the ready list sorts by the shared rule: fewest running in the project, then priority, then id", () => {
  const db = open(":memory:")
  add(db, "alpha", "Running", "running")
  const a = add(db, "alpha", "A high", "ready", { priority: 90 }),
    b = add(db, "beta", "B low", "ready", { priority: 10 }),
    c = add(db, "beta", "B same", "ready", { priority: 10 })
  assert.deepEqual(
    [...L.readyQueue(db)].map((r) => r.t.id),
    [b, c, a],
  )
  assert.deepEqual(
    queueView(db, Date.now())
      .order.map((r) => r.id)
      .slice(1),
    [b, c, a],
  )
  const text = listText(db).split("\n"),
    ready = text.slice(text.findIndex((l) => l.startsWith("Ready")))
  assert.deepEqual(
    ready.filter((l) => /^  \w/.test(l)).map((l) => l.trim().split(/\s+/)[0] + " " + l.trim().split(/\s+/)[1]),
    ["B low", "B same", "A high"],
  )
})

test("reorder works on the order the queue shows and says when a ticket cannot move above a quieter project's", () => {
  const db = open(":memory:")
  add(db, "alpha", "Running", "running")
  const a1 = add(db, "alpha", "A1", "ready", { priority: 80 }),
    b1 = add(db, "beta", "B1", "ready", { priority: 50 }),
    b2 = add(db, "beta", "B2", "ready", { priority: 40 })
  const shown = () =>
    queueView(db, Date.now())
      .order.filter((r) => !r.running)
      .map((r) => r.id)
  assert.deepEqual(shown(), [b1, b2, a1])
  const reply = reorderText(db, a1, b2) // a1 sits last: alpha has a build running, beta none
  assert.match(reply, new RegExp(`#${a1} is now 3 of 3.*cannot go above #${b2}`))
  assert.deepEqual(shown(), [b1, b2, a1])
  assert.equal(reorderText(db, b2, b1), `#${b2} is now 1 of 3 in the queue.`) // within one project it moves as asked
  assert.deepEqual(shown(), [b2, b1, a1])
})

test("reorder leaves other projects' priorities alone", () => {
  const db = open(":memory:")
  add(db, "alpha", "Running", "running")
  const a1 = add(db, "alpha", "A1", "ready", { priority: 80 }),
    b1 = add(db, "beta", "B1", "ready", { priority: 50 }),
    b2 = add(db, "beta", "B2", "ready", { priority: 40 })
  const prio = (id: number) => (db.prepare("SELECT priority p FROM tickets WHERE id=?").get(id) as { p: number }).p
  reorderText(db, b2, b1)
  assert.equal(prio(a1), 80, "alpha was not touched")
  assert.deepEqual([prio(b2), prio(b1)], [50, 40], "beta's own priorities, swapped")
  reorderText(db, a1, b1) // across projects: only a1 moves
  assert.deepEqual([prio(a1), prio(b1), prio(b2)], [41, 40, 50])
})
