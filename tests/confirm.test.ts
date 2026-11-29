// A project joined with `dobby init <project>` is `confirmed: false` until the owner confirms: its tickets are not claimed. --yes and every older project are not held.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-confirm-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_PROJECTS = `${dir}/drafts`
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(process.env.DOBBY_SECRETS, "")
mkdirSync(`${dir}/drafts`, { recursive: true })
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { runAction } = await import("../src/actions.ts")
const { joinDraft } = await import("../src/detect.ts")
const { queueView, inbox } = await import("../src/dashboard.ts")

const body = "## Goal\nShip the tally app.\n\n## Agents may do on their own\nFix bugs.\n\n## Always ask me\nAnything with payments.\n"
const file = (name: string, extra: string) => writeFileSync(`${dir}/drafts/${name}.md`, `---\nrepo: ${dir}/${name}\nbase: main\n${extra}install: npm ci\nverify: npm test\n---\n${body}`)
const ready = (db: ReturnType<typeof open>, project: string) => {
  const { id } = L.addTicket(db, { project, title: "do a thing", size: "S" })
  L.setTicket(db, id, { status: "ready" })
  return id
}

test("an unconfirmed project's ticket is not claimed and waits with the reason; confirm releases it", async () => {
  file("newapp", "confirmed: false\n")
  const db = open(":memory:")
  const id = ready(db, "newapp")
  assert.equal(L.nextTicket(db), undefined)
  assert.equal(L.waitsOn(db, L.getTicket(db, id)!), "confirm projects/newapp.md (goal, rules, verify)")
  const row = queueView(db, Date.now()).order.find((r) => r.id === id)!
  assert.equal(row.state, "Waiting: confirm projects/newapp.md (goal, rules, verify)")
  assert.ok(inbox(db, Date.now()).rows.some((r) => r.kind === "confirm" && r.project === "newapp" && r.offers[0] === "confirm"))

  const out = (await runAction(db, "confirm", { project: "newapp" })).text
  for (const want of ["Goal: Ship the tally app.", "Verify: npm test", "Install: npm ci", "Agents may do on their own: Fix bugs.", "Always ask: Anything with payments."])
    assert.ok(out.includes(want), want)
  assert.doesNotMatch(readFileSync(`${dir}/drafts/newapp.md`, "utf8"), /confirmed/)
  assert.equal(L.nextTicket(db)?.id, id)
  assert.ok(!inbox(db, Date.now()).rows.some((r) => r.kind === "confirm"))
  assert.match((await runAction(db, "confirm", { project: "newapp" })).text, /already confirmed/)
  assert.match((await runAction(db, "confirm", { project: "nope" })).text, /No project called nope/)
})

test("a project without the confirmed line (every existing project) is not held", () => {
  file("oldapp", "")
  const db = open(":memory:")
  const id = ready(db, "oldapp")
  assert.equal(L.waitsOn(db, L.getTicket(db, id)!), "")
  assert.equal(L.nextTicket(db)?.id, id)
})

test("init --yes writes no confirmed line; plain init writes confirmed: false", () => {
  assert.doesNotMatch(joinDraft("~/x", { base: "main", confirmed: true }), /confirmed/)
  assert.match(joinDraft("~/x", { base: "main", confirmed: false }), /\nconfirmed: false\n/)
  assert.doesNotMatch(joinDraft("~/x", { base: "main" }), /confirmed/)
})

test("an unconfirmed project gets no chat channels from the tick's housekeeping; confirmed and older projects do", () => {
  file("heldapp", "confirmed: false\n")
  file("liveapp", "")
  const names = L.chatProjects()
  assert.ok(!names.includes("heldapp"))
  assert.ok(names.includes("liveapp"))
})
