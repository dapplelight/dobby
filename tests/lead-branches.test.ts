// The Engineering Manager's plan: reading the model's JSON (parsePlan) and the rules that decide what a plan may do (applyPlan). :memory: db, no model.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-lead-branches-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_PROJECTS = `${dir}/drafts`
process.env.JEV_API_KEY = ""
writeFileSync(`${dir}/s.txt`, "")
mkdirSync(`${dir}/drafts`)
writeFileSync(`${dir}/drafts/manual.md`, "---\nverify: true\nauto_promote: off\n---\nrules\n")
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const lead = await import("../src/graphs/lead.ts")
const { MAX_PROMOTE, MAX_NEW, READY_CAP } = lead

const backlog = (db: ReturnType<typeof open>, title: string, o: { size?: string; project?: string } = {}) => {
  const { id } = L.addTicket(db, { project: o.project ?? "tally", title, size: o.size ?? "S" })
  db.prepare("UPDATE tickets SET status='backlog' WHERE id=?").run(id)
  return id
}
const status = (db: ReturnType<typeof open>, id: number) => (db.prepare("SELECT status FROM tickets WHERE id=?").get(id) as { status: string }).status
const plan = (o: Partial<import("../src/graphs/lead.ts").Plan>) => ({ promote: [], new: [], note: "", ...o })

test("parsePlan: the last JSON line wins; pretty-printed JSON is found by its outer braces; promote entries are ids or {id, engineer}", () => {
  const text = [
    'thinking {"promote":[1],"note":"first"}',
    '{"promote":[9],"note":"old"}',
    '{"promote":[1,"2",{"id":3,"engineer":"web"},{"id":4,"engineer":"cook"},{"id":"x"},2.5,null],"note":"last"}',
  ].join("\n")
  assert.deepEqual(
    lead.parsePlan(text),
    { promote: [1, 2, 3, 4, 0], new: [], note: "last", assign: { 3: "web" } },
    "null reads as id 0; non-numbers and 2.5 are dropped; an unknown engineer is ignored",
  )
  const pretty = `Here is the plan:\n{\n  "promote": [7],\n  "note": "pretty"\n}\nThat is all.`
  assert.deepEqual(lead.parsePlan(pretty), { promote: [7], new: [], note: "pretty" })
})

test("parsePlan: new tickets need a title; week and programs are kept only when well-formed; anything else is unreadable", () => {
  const p = lead.parsePlan(
    JSON.stringify({
      promote: "all",
      new: [{ title: " Fix totals ", size: "S" }, { title: "  " }, { size: "S" }, null, "x"],
      week: "  Ship totals  ",
      programs: [{ from: 3, tickets: [{ title: "a" }] }, { from: "3", tickets: [] }, { from: 4 }, null],
    }),
  )!
  assert.deepEqual(p.promote, [], "promote that is not a list is nothing")
  assert.deepEqual(
    p.new.map((n) => n.title),
    [" Fix totals "],
  )
  assert.equal(p.note, "")
  assert.equal(p.week, "Ship totals")
  assert.deepEqual(p.programs, [{ from: 3, tickets: [{ title: "a" }] }])
  assert.deepEqual(lead.parsePlan(JSON.stringify({ promote: [], week: "   ", programs: [] })), { promote: [], new: [], note: "" }, "blank week and empty programs are left out")
  assert.equal(lead.parsePlan("no json here"), null)
  assert.equal(lead.parsePlan(JSON.stringify({ unrelated: true })), null, "an object with neither promote nor new")
  assert.equal(lead.parsePlan("[1,2]"), null)
  assert.equal(lead.parsePlan('{"promote": [1,'), null, "cut off")
})

test("applyPlan: a project with auto_promote off promotes and queues nothing", () => {
  const db = open(":memory:")
  const id = backlog(db, "Tidy the footer", { project: "manual" })
  const out = lead.applyPlan(db, "manual", plan({ promote: [id], new: [{ title: "Add a header" }] }))
  assert.deepEqual(out, { promoted: [], created: [], needsOwner: [], skipped: ["manual has auto_promote: off, nothing is promoted or queued"] })
  assert.equal(status(db, id), "backlog")
})

test("applyPlan promote: a ticket not in the backlog, an L ticket planning must split, a waiting one are skipped with their reason; the engineer is kept", () => {
  const db = open(":memory:")
  const ok = backlog(db, "Tidy the footer"),
    big = backlog(db, "Rebuild checkout", { size: "L" }),
    parent = backlog(db, "Parent work"),
    child = backlog(db, "Child work")
  L.setDeps(db, child, [parent])
  const shipped = backlog(db, "Already out")
  db.prepare("UPDATE tickets SET status='shipped' WHERE id=?").run(shipped)
  const out = lead.applyPlan(db, "tally", plan({ promote: [ok, big, child, shipped, 999], assign: { [ok]: "backend" } }))
  assert.deepEqual(out.promoted, [`Tidy the footer · #${ok}`])
  assert.deepEqual(out.skipped, [
    `Rebuild checkout · #${big}: size L is split by planning first`,
    `Child work · #${child}: waits for #${parent} (Parent work) to ship`,
    `Already out · #${shipped}: not in the backlog`,
    "#999: not in the backlog",
  ])
  assert.equal(status(db, ok), "ready")
  assert.equal((db.prepare("SELECT engineer FROM tickets WHERE id=?").get(ok) as { engineer: string }).engineer, "backend")
  assert.equal(status(db, big), "backlog")
})

test(`applyPlan promote: at most ${MAX_PROMOTE} a run, and never past a full ready queue (${READY_CAP})`, () => {
  const db = open(":memory:")
  const ids = Array.from({ length: MAX_PROMOTE + 2 }, (_, i) => backlog(db, `Distinct job number ${"abcdefgh"[i]}`))
  const out = lead.applyPlan(db, "tally", plan({ promote: ids }))
  assert.equal(out.promoted.length, MAX_PROMOTE)
  assert.deepEqual(
    out.skipped,
    ids.slice(MAX_PROMOTE).map((id, i) => `Distinct job number ${"abcdefgh"[MAX_PROMOTE + i]} · #${id}: over ${MAX_PROMOTE} promotions this run`),
  )
  const full = open(":memory:")
  for (let i = 0; i < READY_CAP; i++) {
    const id = backlog(full, `Queued job ${"abcdefgh"[i]}`)
    full.prepare("UPDATE tickets SET status='ready' WHERE id=?").run(id)
  }
  const one = backlog(full, "One more job")
  assert.deepEqual(lead.applyPlan(full, "tally", plan({ promote: [one] })).skipped, [`One more job · #${one}: ready queue full (${READY_CAP})`])
  assert.equal(status(full, one), "backlog")
})

test("applyPlan new: created as ready (S/M) or backlog (L), priority clamped to 0-100, the why on the note; duplicates, twins and the per-run cap are skipped", () => {
  const db = open(":memory:")
  backlog(db, "Existing footer job")
  const twins = new Map([["Footer cleanup work", { id: 77, title: "Footer tidy", pr: true }]])
  const out = lead.applyPlan(
    db,
    "tally",
    plan({
      new: [
        { title: "Brand new job one", size: "S", priority: 250, why: "goal 1", engineer: "mobile" },
        { title: "Brand new job two", size: "L", priority: -5 },
        { title: "existing footer job" },
        { title: "Footer cleanup work" },
        { title: "Brand new job three", size: "M", priority: 20 },
        { title: "Brand new job four", size: "M" },
      ],
    }),
    false,
    undefined,
    twins,
  )
  assert.equal(out.created.length, MAX_NEW)
  assert.match(out.created[0], /^Brand new job one · #\d+ \(ready, S\)$/)
  assert.match(out.created[1], /^Brand new job two · #\d+ \(backlog, L\)$/)
  assert.deepEqual(out.skipped, ["new: existing footer job: duplicate", "new: Footer cleanup work: same work as Footer tidy · PR #77", `new: Brand new job four: over ${MAX_NEW} new this run`])
  const rows = db
    .prepare("SELECT title, status, priority, note, engineer FROM tickets WHERE title LIKE 'Brand new job%' ORDER BY id")
    .all()
    .map((r) => ({ ...(r as object) }))
  assert.deepEqual(rows, [
    { title: "Brand new job one", status: "ready", priority: 100, note: "Engineering Manager: goal 1", engineer: "mobile" },
    { title: "Brand new job two", status: "backlog", priority: 0, note: "Engineering Manager:", engineer: null },
    { title: "Brand new job three", status: "ready", priority: 20, note: "Engineering Manager:", engineer: null },
  ])
})

test("applyPlan dry run: says what would happen and changes nothing", () => {
  const db = open(":memory:")
  const id = backlog(db, "Tidy the footer")
  const out = lead.applyPlan(db, "tally", plan({ promote: [id], new: [{ title: "A new idea to try" }] }), true)
  assert.equal(out.promoted.length + out.created.length, 2)
  assert.equal(status(db, id), "backlog")
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tickets").get() as { n: number }).n, 1, "the new ticket was rolled back")
})

test("applyPlan programs: a split-size ticket with a PRD becomes one program of 2 to 6 build tickets; other cases are skipped with the reason", () => {
  const db = open(":memory:")
  const big = backlog(db, "Rebuild checkout", { size: "L" })
  const bare = backlog(db, "Rebuild search", { size: "L" })
  const small = backlog(db, "Tidy footer pieces", { size: "S" })
  db.prepare("UPDATE tickets SET prd='The PRD text' WHERE id IN (?, ?)").run(big, small)
  const parts = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Checkout step ${"abcdefghi"[i]}`, size: i === 0 ? "M" : "L", engineer: i === 1 ? "web" : undefined }))
  const first = lead.applyPlan(
    db,
    "tally",
    plan({
      programs: [
        { from: bare, tickets: parts(3) },
        { from: small, tickets: parts(3) },
        { from: 404, tickets: parts(3) },
        { from: big, tickets: parts(1) },
      ],
    }),
  )
  assert.equal(first.skipped.length, 4)
  assert.ok(first.skipped.every((s) => /^program from #\d+: (needs a ticket of a split size \(L\) with a PRD|fewer than 2 usable tickets)$/.test(s)))
  assert.equal(first.skipped[3], `program from #${big}: fewer than 2 usable tickets`)
  assert.equal(first.programs, undefined)
  const out = lead.applyPlan(
    db,
    "tally",
    plan({
      programs: [
        { from: big, title: "Checkout rebuild", tickets: [...parts(8), { title: "  " }] },
        { from: big, tickets: parts(3) },
      ],
    }),
  )
  assert.equal(out.programs!.length, 1)
  assert.match(out.programs![0], new RegExp(`^program #\\d+ from #${big}: #\\d+, #\\d+, #\\d+, #\\d+, #\\d+, #\\d+$`), "at most 6 tickets")
  assert.equal(out.skipped.length, 1)
  assert.match(out.skipped[0], new RegExp(`program from #${big}: needs a ticket of a split size`), "the source is now split, so a second program from it is refused")
  assert.equal(status(db, big), "split")
  const made = db.prepare("SELECT title, size, status, engineer, done_when FROM tickets WHERE title LIKE 'Checkout step%' ORDER BY id").all() as {
    title: string
    size: string
    status: string
    engineer: string | null
    done_when: string
  }[]
  assert.deepEqual(
    made.map((t) => [t.size, t.status, t.engineer]),
    [
      ["M", "backlog", null],
      ["S", "backlog", "web"],
      ["S", "backlog", null],
      ["S", "backlog", null],
      ["S", "backlog", null],
      ["S", "backlog", null],
    ],
    "L parts fall back to the smallest size",
  )
  assert.match(made[0].done_when, /Part of "Checkout rebuild" \(PRD on #\d+\)\.$/)
})

test("applyPlan programs: only one new program per run", () => {
  const db = open(":memory:")
  const a = backlog(db, "Rebuild checkout", { size: "L" }),
    b = backlog(db, "Rebuild search", { size: "L" })
  db.prepare("UPDATE tickets SET prd='PRD' WHERE id IN (?, ?)").run(a, b)
  const parts = (p: string) => [{ title: `${p} step one` }, { title: `${p} step two` }]
  const out = lead.applyPlan(
    db,
    "tally",
    plan({
      programs: [
        { from: a, tickets: parts("checkout") },
        { from: b, tickets: parts("search") },
      ],
    }),
  )
  assert.equal(out.programs!.length, 1)
  assert.deepEqual(out.skipped, [`program from #${b}: one new program per run`])
  assert.equal(status(db, b), "backlog")
})
