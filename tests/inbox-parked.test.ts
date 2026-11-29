// Owner inbox (ticket #2318): items older than inbox.staleDays are parked and come back on one tap; the needs-a-person check stops tickets no builder can do
// (triage.needsPerson); a ticket blocked twice for the same reason is offered Edit ticket and Decline, never Retry. Offline.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-parked-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` }, triage: { needsPerson: "enforce" } }))
mkdirSync(`${dir}/projects/calm`, { recursive: true })
writeFileSync(`${dir}/projects/calm/dobby.md`, "---\nbase: main\nverify: npm test\ngates_needsPerson: observe\n---\n## Goals\n- Ship")
writeFileSync(`${dir}/projects/tally/dobby.md`, "---\nbase: main\nverify: npm test\n---\n## Goals\n- Ship")
const { open } = await import("../src/db.ts")
const { addTicket } = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")
const { inbox, snapshot } = await import("../src/dashboard.ts")
const { Snapshot } = await import("../src/api-schema.ts")
const { runAction } = await import("../src/actions.ts")
const { actionArgs, DASHBOARD_ACTIONS } = await import("../src/dashboard-server.ts")
const { inboxText, parkedText } = await import("../src/mcp-apps.ts")
const { briefSections } = await import("../src/brief.ts")
const { needsPerson, needsPersonRules } = await import("../src/needs-person.ts")
const { noteBlocked, blockedCount, sameReason } = await import("../src/blocked-twice.ts")
const { groupInbox, OFFER_WORDS, OFFER_KEYS } = await import("../dashboard/design/inbox.ts")
const { ticketActions } = await import("../dashboard/design/ticket.ts")
const { compileTicketGraph, thread, Command } = await import("../src/graphs/ticket.ts")

const NOW = Date.parse("2026-11-24T12:00:00Z")
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString()
const add = (db: any, status: string, title: string, note: string | null, days: number) =>
  Number(db.prepare("INSERT INTO tickets (project,title,status,note,created_at,updated_at) VALUES ('tally',?,?,?,?,?)").run(title, status, note, daysAgo(days), daysAgo(days)).lastInsertRowid)

test("an item that waited over inbox.staleDays leaves the inbox for parked; a merge never parks; nothing is declined", () => {
  const db = open(":memory:")
  const fresh = add(db, "failed", "Fresh stuck", "Something odd happened", 2)
  const old = add(db, "failed", "Old stuck", "Something odd happened", 20)
  const oldAsk = add(db, "failed", "Old question", "BLOCKED: needs an answer from the owner: which colour?", 31)
  const oldMerge = add(db, "approval", "Old merge", "https://github.com/o/tally/pull/3", 40)
  const edge = add(db, "failed", "Exactly fourteen days", "Something odd happened", 14)
  const i = inbox(db, NOW)
  assert.equal(i.staleDays, 14)
  assert.deepEqual(i.rows.map((r) => r.id).sort(), [fresh, oldMerge, edge].sort(), "14 days is not over the limit; a merge waits for the owner however old")
  assert.equal(i.total, 3, "parked items are not counted as needing the owner")
  assert.deepEqual(i.parked.map((r) => r.id).sort(), [old, oldAsk].sort())
  for (const r of i.parked) assert.deepEqual([r.offers, r.primary], [["unpark"], "Bring back"])
  assert.match(i.parked.find((r) => r.id === oldAsk)!.status, /which colour/, "the row keeps the reason it was waiting")
  assert.equal((db.prepare("SELECT status FROM tickets WHERE id=?").get(old) as { status: string }).status, "failed", "parking changes nothing on the ticket")
  assert.ok(Snapshot.parse(snapshot(db, NOW)).inbox.parked.length === 2, "the snapshot schema carries the parked list")
  assert.match(inboxText(db, NOW), /2 parked/)
})

test("inbox.staleDays is a setting", () => {
  const db = open(":memory:")
  add(db, "failed", "Three weeks", "Something odd happened", 21)
  const was = config()
  try {
    setConfig({ ...was, inbox: { staleDays: 30 } })
    assert.deepEqual([inbox(db, NOW).rows.length, inbox(db, NOW).parked.length, inbox(db, NOW).staleDays], [1, 0, 30])
    setConfig({ ...was, inbox: { staleDays: 7 } })
    assert.deepEqual([inbox(db, NOW).rows.length, inbox(db, NOW).parked.length], [0, 1])
  } finally {
    setConfig(was)
  }
})

test("one tap brings a parked item back (dobby unpark, the dashboard's unpark action, MCP op); dobby parked lists them", async () => {
  const db = open(":memory:")
  const id = add(db, "failed", "Old stuck", "Something odd happened", 25)
  assert.match(parkedText(db, NOW), new RegExp(`#${id} Old stuck`))
  const plan = actionArgs(db, { action: "unpark", id })
  assert.deepEqual(plan, { args: ["unpark", String(id)], direct: true })
  assert.ok((DASHBOARD_ACTIONS as readonly string[]).includes("unpark"))
  assert.match((actionArgs(db, { action: "unpark", id: 9999 }) as { error: string }).error, /no ticket/)
  assert.equal((await runAction(db, "unpark", { id })).text, "Brought back to your inbox")
  const after = inbox(db, Date.now())
  assert.deepEqual([after.rows.map((r) => r.id), after.parked.length], [[id], 0])
  assert.match(parkedText(db, Date.now()), /Nothing is parked/)
})

test("Monday's brief says how many items are parked, only when there are some", () => {
  const brief = (parked: number) => ({
    day: "2026-11-23",
    doFirst: null,
    forYou: [],
    shipped: [],
    failed: [],
    building: [],
    paused: [],
    budget: { fiveHourPct: null, weekPct: null, landsPct: null, resetAt: null, stopPct: 50 },
    week: { opened: 1, sentBack: 0, merged: 1, parked, worst: [] },
    lost: [],
  })
  assert.match(briefSections(brief(5) as never).join("\n"), /5 items parked this week\. They wait under Parked on Home, and one tap brings each back\./)
  assert.match(briefSections(brief(1) as never).join("\n"), /1 item parked this week\. It waits under Parked on Home, and one tap brings it back\./)
  assert.doesNotMatch(briefSections(brief(0) as never).join("\n"), /parked/)
})

test("Home groups: parked rows come from the server and are not in the groups or the count; the words and keys exist", () => {
  const db = open(":memory:")
  add(db, "failed", "Fresh stuck", "Something odd happened", 1)
  add(db, "failed", "Old stuck", "Something odd happened", 40)
  const g = groupInbox({ inbox: inbox(db, NOW), needsMe: [] } as never, new Set())
  assert.deepEqual([g.count, g.parkedRows.length, g.staleDays], [1, 1, 14])
  assert.deepEqual([OFFER_WORDS.unpark, OFFER_WORDS.editTicket, OFFER_KEYS.editTicket], ["Bring back", "Edit ticket", "e"])
})

test("needs-a-person rules: a CA, a real phone, an account, an answer, board grooming, mocks and a missing tool; a plain ticket builds", async () => {
  const cases: [string, string, RegExp][] = [
    ["Trust the proxy", "Install the company CA certificate and check the app loads", /certificate or key/],
    ["Check the camera screen", "A person with a real phone scans a card and it is read", /real phone/],
    ["Publish the listing", "Sign in with the owner's account and submit it", /account/],
    ["Pick a name", "Waiting for the owner's decision on the name", /answer or decision/],
    ["Tidy", "Groom the board and close what is old", /groomed/],
    ["Redesign the header", "Use the mockups from the designer", /design mocks/],
    ["Desktop shell", "Needs Tauri installed on the build machine", /needs Tauri installed/],
  ]
  for (const [title, done, why] of cases) assert.match(needsPersonRules(title, done), why, title)
  assert.equal(needsPersonRules("Add a CSV export button", "The export downloads a file with every row"), "")
  assert.deepEqual(await needsPerson("Add a CSV export button", "downloads", false), { needs: false, reason: "", by: "none" })
})

test("needs-a-person: Jev decides only when rules find nothing and the project allows it; anything unsure is build", async () => {
  const say = (choice: string, confidence = 1) => (async () => new Response(JSON.stringify({ answers: { need: { choice, confidence } } }))) as unknown as typeof fetch
  process.env.JEV_API_KEY = "test-key"
  try {
    assert.deepEqual((await needsPerson("Match the brand", "It looks right", true, say("person"))).reason, "needs a person (an answer, a device or an account)")
    assert.equal((await needsPerson("Match the brand", "It looks right", true, say("tool"))).reason, "needs a tool that is not installed")
    assert.equal((await needsPerson("Match the brand", "It looks right", true, say("build"))).needs, false)
    assert.equal((await needsPerson("Match the brand", "It looks right", true, say("person", 0.5))).needs, false, "under the confidence floor: build")
    assert.equal(
      (
        await needsPerson("Match the brand", "It looks right", true, (async () => {
          throw new Error("offline")
        }) as never)
      ).needs,
      false,
      "Jev down: build",
    )
    assert.equal((await needsPerson("Match the brand", "It looks right", false, say("person"))).needs, false, "jev off for the project: never asked")
  } finally {
    process.env.JEV_API_KEY = ""
  }
})

test("enforce: a ticket that needs a person stops before any build and shows as a question with Answer and Decline; the check runs once", async () => {
  const db = open()
  const { id } = addTicket(db, { project: "tally", title: "Check the scanner", done_when: "A person with a real phone scans a card and it is read" })
  const app = compileTicketGraph(db)
  const out = await app.invoke(new Command({ goto: "design", update: { ticketId: id, wt: `${dir}/none`, branch: "dobby/x", builds: 0 } }), thread(id))
  assert.equal(out.outcome, "failed: needs a person")
  const t = db.prepare("SELECT status, note FROM tickets WHERE id=?").get(id) as { status: string; note: string }
  assert.deepEqual([t.status, t.note], ["failed", "needs you: before a build: needs a person with a real phone"])
  assert.equal((db.prepare("SELECT COUNT(*) n FROM runs WHERE ticket=? AND kind='build'").get(id) as { n: number }).n, 0, "no build was spent")
  const g = db.prepare("SELECT gate, mode, outcome, reason FROM gate_events WHERE subject=?").all(`ticket:${id}`)
  assert.deepEqual(g, [{ gate: "needsPerson", mode: "enforce", outcome: "block", reason: "needs a person with a real phone" }])
  assert.ok(db.prepare("SELECT 1 FROM kv WHERE k=?").get(`person-checked:${id}`))
  const row = inbox(db, Date.now()).rows.find((r) => r.id === id)!
  assert.deepEqual([row.kind, row.status, row.offers, row.primary], ["answer", "Needs you before a build: needs a person with a real phone", ["answer", "decline"], "Answer"])
})

test("blocked twice for the same reason: the row offers Edit ticket and Decline, never Retry; an edit or new words start the count again", async () => {
  const db = open(":memory:")
  const id = add(db, "failed", "Sign the build", "BLOCKED: needs the owner's CA certificate to sign the build", 1)
  assert.equal(noteBlocked(db, id, "BLOCKED: needs the owner's CA certificate to sign the build"), 1)
  let row = inbox(db, NOW).rows.find((r) => r.id === id)!
  assert.ok(row.offers.includes("retry"), "once: Retry is still offered")
  assert.equal(noteBlocked(db, id, "BLOCKED: I need the owner's CA certificate so I can sign this build"), 2, "reworded, same reason")
  row = inbox(db, NOW).rows.find((r) => r.id === id)!
  assert.deepEqual([row.offers, row.primary], [["editTicket", "decline"], "Edit ticket"])
  assert.match(row.status, /^Blocked twice for the same reason: needs the owner's CA certificate/)
  assert.doesNotMatch(row.detail ?? "", /Retry/)
  assert.deepEqual(ticketActions("failed", row as never), ["decline", "done"], "the ticket page hides Retry and Queue it too")
  assert.equal(noteBlocked(db, id, "BLOCKED: the build machine has no network at all"), 1, "another reason starts again")
  assert.equal(noteBlocked(db, id, "BLOCKED: the build machine has no network at all"), 2)
  await runAction(db, "edit", { id, done_when: "The build is signed with the test key instead" })
  assert.equal(blockedCount(db, id), 0, "the owner's edit clears it")
  assert.ok(
    inbox(db, NOW)
      .rows.find((r) => r.id === id)!
      .offers.includes("retry"),
  )
  noteBlocked(db, id, "BLOCKED: x same words here again")
  noteBlocked(db, id, "BLOCKED: x same words here again")
  await runAction(db, "hint", { id, text: "use the test key" })
  assert.equal(blockedCount(db, id), 0, "so does a hint or an answer")
  assert.ok(sameReason("BLOCKED: Needs Tauri installed", "blocked: needs tauri installed!") && !sameReason("needs Tauri installed", "no network on the machine"))
})

test("observe (a project's gates_needsPerson line wins over triage.needsPerson): it records would-block and the ticket goes on to a build", async () => {
  const db = open()
  const { id } = addTicket(db, { project: "calm", title: "Check the scanner", done_when: "A person with a real phone scans a card and it is read" })
  const app = compileTicketGraph(db)
  await assert.rejects(
    app.invoke(new Command({ goto: "design", update: { ticketId: id, wt: `${dir}/none`, branch: "dobby/x", builds: 0 } }), thread(id)),
    /Claude did not start/,
    "it went on to the build",
  )
  assert.deepEqual(db.prepare("SELECT mode, outcome FROM gate_events WHERE subject=?").all(`ticket:${id}`), [{ mode: "observe", outcome: "would-block" }])
  assert.notEqual((db.prepare("SELECT note FROM tickets WHERE id=?").get(id) as { note: string }).note, "needs you: before a build: needs a person with a real phone")
})
