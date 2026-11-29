// Experiments part 3 (#1800): the safety stop fires at the margin and not before expStopAfter tickets, a stopped arm's tickets fall back to the control arm,
// and promote writes the winner's overrides to the config with a backup (and promotes nothing on its own). Offline, in-memory DB, temp files.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-expstop-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
const { open } = await import("../src/db.ts")
const { baseConfig, experimentSchema } = await import("../src/config.ts")
const X = await import("../src/experiments.ts")
const { stopScan } = await import("../src/experiment-stop.ts")

const exp = (o: Record<string, unknown> = {}) =>
  experimentSchema.parse({
    name: "x",
    arms: [
      { name: "a", set: { retryLimit: 1 } },
      { name: "b", set: { retryLimit: 5 } },
    ],
    ...o,
  })
const cfgOf = (e: ReturnType<typeof exp>, extra: Record<string, unknown> = {}) => ({ ...baseConfig(), ...extra, experiments: [e] })
let pr = 1000
/** `ok` tickets in an arm whose first review passed, `bad` whose first review failed (all shipped, with a PR). */
function fill(db: any, arm: string, ok: number, bad: number) {
  for (let i = 0; i < ok + bad; i++) {
    const n = ++pr
    db.prepare("INSERT INTO tickets (project,title,status,note,experiment,created_at,updated_at) VALUES ('tally',?,'shipped',?,?,datetime('now'),datetime('now'))").run(
      `T${n}`,
      `https://github.com/acme/tally/pull/${n}`,
      `x/${arm}`,
    )
    db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES ('acme/tally',?,'s',?,datetime('now'))").run(n, i < ok ? "pass" : "fail")
  }
}

test("an arm 10 points worse than the control after 20 tickets stops, and the owner's line says why", async () => {
  const db = open(":memory:")
  fill(db, "a", 18, 2) // control 90%
  fill(db, "b", 16, 4) // 80%: exactly 10 points worse
  const lines = await stopScan(db, cfgOf(exp()))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /arm b was stopped\. Reason: first-review pass 80% against 90% for a \(10 points worse; margin 10, after 20 tickets\)/)
  assert.ok(X.armStoppedWhy(db, "x/b"))
  assert.equal(X.armStoppedWhy(db, "x/a"), undefined, "the control is never stopped")
  assert.deepEqual(await stopScan(db, cfgOf(exp())), [], "stopped once, told once")
})

test("just under the margin, or under expStopAfter tickets, does not stop; the margin and the count are configurable", async () => {
  let db = open(":memory:")
  fill(db, "a", 18, 2)
  fill(db, "b", 17, 3) // 85%: 5 points
  assert.deepEqual(await stopScan(db, cfgOf(exp())), [])
  assert.equal((await stopScan(db, cfgOf(exp(), { expStopMargin: 5 }))).length, 1, "expStopMargin 5 stops it")
  db = open(":memory:")
  fill(db, "a", 10, 0)
  fill(db, "b", 0, 10) // 100 points worse, but only 10 tickets
  assert.deepEqual(await stopScan(db, cfgOf(exp())), [], "before expStopAfter")
  fill(db, "a", 10, 0)
  fill(db, "b", 0, 9) // 19 tickets
  assert.deepEqual(await stopScan(db, cfgOf(exp())), [], "19 is still before 20")
  fill(db, "b", 0, 1)
  assert.equal((await stopScan(db, cfgOf(exp()))).length, 1, "the 20th ticket")
  db = open(":memory:")
  fill(db, "a", 5, 0)
  fill(db, "b", 0, 5)
  assert.equal((await stopScan(db, cfgOf(exp({ stopAfter: 5 })))).length, 1, "the experiment's own stopAfter")
})

test("shipped and reverted count too, and a stopped experiment is left alone", async () => {
  const db = open(":memory:")
  const add = (arm: string, status: string, reverted = false) => {
    const id = Number(
      db.prepare("INSERT INTO tickets (project,title,status,experiment,created_at,updated_at) VALUES ('tally','t',?,?,datetime('now'),datetime('now'))").run(status, `x/${arm}`).lastInsertRowid,
    )
    if (reverted) db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,human) VALUES (datetime('now'),'tally','build',?,1,'reverted')").run(id)
  }
  for (let i = 0; i < 20; i++) {
    add("a", "shipped")
    add("b", "shipped", i < 4)
  } // arm b reverted 20% vs 0%
  assert.deepEqual(await stopScan(db, cfgOf(exp({ stopped: true }))), [])
  const lines = await stopScan(db, cfgOf(exp()))
  assert.match(lines[0], /reverted 20% against 0% for a \(20 points worse/)
})

test("a stopped arm gets no new tickets and its tickets run the control arm", () => {
  const db = open(":memory:")
  const t = (project = "tally") =>
    Number(db.prepare("INSERT INTO tickets (project,title,status,size,created_at,updated_at) VALUES (?,'t','ready','S',datetime('now'),datetime('now'))").run(project).lastInsertRowid)
  const e = exp(),
    cfg = cfgOf(e)
  const first = t(),
    mineB = [] as number[]
  for (let i = 0; i < 6; i++) {
    const id = t()
    if (X.assigned(db, id, cfg)?.label === "x/b") mineB.push(id)
  }
  assert.ok(mineB.length, "some tickets drew arm b")
  X.stopArm(db, "x/b", "test")
  assert.equal(X.assigned(db, mineB[0], cfg)!.arm.name, "a", "an assigned ticket falls back to the control")
  assert.equal(X.assigned(db, mineB[0], cfg)!.label, "x/a")
  assert.equal((db.prepare("SELECT experiment FROM tickets WHERE id=?").get(mineB[0]) as { experiment: string }).experiment, "x/b", "the ticket keeps its label for the report")
  for (let i = 0; i < 10; i++) assert.equal(X.assigned(db, t(), cfg)!.arm.name, "a", "new tickets never draw the stopped arm")
  assert.ok(first)
})

test("promote writes the arm's overrides to the config after a backup, and nothing promotes by itself", async () => {
  const file = `${dir}/promote.json`
  const before = JSON.stringify({ timezone: "UTC", experiments: [exp()] }, null, 2) + "\n"
  writeFileSync(file, before)
  // a stop alone never touches the file
  const db = open(":memory:")
  fill(db, "a", 18, 2)
  fill(db, "b", 10, 10)
  await stopScan(db, cfgOf(exp()))
  assert.equal(readFileSync(file, "utf8"), before)
  const msg = X.promoteExperiment("x", "b", { file, now: new Date("2026-11-19T10:00:00Z") })
  const written = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(written.retryLimit, 5)
  assert.equal(written.timezone, "UTC", "the rest of the file is kept")
  const bak = readdirSync(dir).filter((f) => f.startsWith("promote.json.bak-"))
  assert.equal(bak.length, 1)
  assert.equal(readFileSync(`${dir}/${bak[0]}`, "utf8"), before, "the backup is the file as it was")
  assert.match(msg, /retryLimit=5.*backup/)
  assert.throws(() => X.promoteExperiment("x", "nope", { file }), /no arm nope/)
  assert.throws(() => X.promoteExperiment("nope", "a", { file }), /no experiment nope/)
  assert.ok(existsSync(file))
})

test("promote refuses an arm with nothing to write and a protected key without allowProtected", () => {
  const file = `${dir}/promote2.json`
  writeFileSync(file, JSON.stringify({ experiments: [exp({ arms: [{ name: "a" }, { name: "b" }] })] }))
  assert.throws(() => X.promoteExperiment("x", "b", { file }), /no config overrides/)
  writeFileSync(file, JSON.stringify({ experiments: [{ name: "y", arms: [{ name: "a" }, { name: "b", set: { "safety.preset": "strict" } }] }] }))
  assert.throws(() => X.promoteExperiment("y", "b", { file }), /protected|allowProtected/)
})
