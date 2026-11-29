// dobby edit <id> --title/--done-when: the stored text changes, `dobby show` shows it and the edit log, shipped tickets are refused, an agent's edit waits for a tap.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-edit-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.txt`
const { open } = await import("../src/db.ts")
const A = await import("../src/actions.ts")
const S = await import("../src/dashboard-server.ts")

const stamp = new Date().toISOString()
const add = (db: any, status: string, title = "Old title", doneWhen = "old rule") =>
  Number(db.prepare("INSERT INTO tickets (project,title,done_when,status,created_at,updated_at) VALUES ('tally',?,?,?,?,?)").run(title, doneWhen, status, stamp, stamp).lastInsertRowid)
const row = (db: any, id: number) => db.prepare("SELECT title, done_when FROM tickets WHERE id=?").get(id) as { title: string; done_when: string }
const inbox: string[] = []
const d = { ...A.real, inbox: async (_t: string, b: any) => void inbox.push(b[0].data) } as any

test("edit changes the stored title and done-when, and dobby show shows them with the edit log", async () => {
  const db = open(":memory:"),
    id = add(db, "running")
  assert.match((await A.runAction(db, "edit", { id, done_when: "new rule" }, d)).text, /#\d+ edited \(done-when\); the Tester reads the new text at its next check/)
  assert.deepEqual(row(db, id), { title: "Old title", done_when: "new rule" })
  await A.runAction(db, "edit", { id, title: "New title", done_when: "newer rule" }, d)
  assert.deepEqual(row(db, id), { title: "New title", done_when: "newer rule" })
  const shown = await A.showText(db, id, "full")
  assert.match(shown, /New title\n {2}done when: newer rule/)
  assert.match(shown, /edited done-when: done-when was "old rule"/)
  assert.match(shown, /edited title and done-when: title was "Old title"; done-when was "new rule"/)
  assert.match((await A.runAction(db, "edit", { id, title: "New title" }, d)).text, /nothing changed/)
})

test("edit refuses a shipped or declined ticket, an empty or too long text, and nothing to change", async () => {
  const db = open(":memory:")
  for (const status of ["shipped", "declined"]) await assert.rejects(A.runAction(db, "edit", { id: add(db, status), title: "x" }, d), /already (shipped|declined)/)
  const id = add(db, "backlog")
  await assert.rejects(A.runAction(db, "edit", { id, title: "  " }, d), /1 to 300/)
  await assert.rejects(A.runAction(db, "edit", { id, title: "x".repeat(301) }, d), /1 to 300/)
  await assert.rejects(A.runAction(db, "edit", { id, done_when: "x".repeat(2001) }, d), /under 2000/)
  await assert.rejects(A.runAction(db, "edit", { id }, d), /Nothing to change/)
  await assert.rejects(A.runAction(db, "edit", { id: 999, title: "x" }, d), /no ticket #999/)
  assert.deepEqual(row(db, id), { title: "Old title", done_when: "old rule" })
})

test("an agent's edit waits for the owner's tap; the tap writes it once", async () => {
  const db = open(":memory:"),
    id = add(db, "ready")
  const o = await A.runAction(db, "edit", { id, title: "Agent title", agent: true }, d)
  assert.equal(o.pending, true)
  assert.equal(row(db, id).title, "Old title")
  const key = inbox.at(-1)!.split(" ")[1]
  assert.match(A.applyAgentEdit(db, key), /edited \(title\)/)
  assert.equal(row(db, id).title, "Agent title")
  assert.match(A.applyAgentEdit(db, key), /already applied/)
})

test("POST /api/action edit maps to the CLI verb and refuses a bad body", () => {
  const db = open(":memory:"),
    id = add(db, "ready")
  assert.deepEqual(S.actionArgs(db, { action: "edit", id, title: "T", done_when: "D" }), { args: ["edit", String(id), "--title", "T", "--done-when", "D"], direct: true })
  assert.deepEqual(S.actionArgs(db, { action: "edit", id, done_when: "" }), { args: ["edit", String(id), "--done-when", ""], direct: true })
  for (const b of [{ action: "edit" }, { action: "edit", id }, { action: "edit", id, title: " " }, { action: "edit", id, title: 5 }, { action: "edit", id, done_when: "x".repeat(2001) }])
    assert.ok("error" in S.actionArgs(db, b as any), JSON.stringify(b))
  assert.equal((S.actionArgs(db, { action: "edit", id: 999, title: "T" }) as any).code, 404)
})
