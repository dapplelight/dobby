// Intake splits a done-when with more than split.maxParts numbered parts into chained medium tickets; the scheduler holds a ticket
// whose guessed files overlap a running ticket of the same project (builders.waitOnOverlap); the builder role carries the context guard. Offline.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-split-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_PROJECTS = `${dir}/projects`
mkdirSync(`${dir}/projects`)
const proj = (n: string, extra = "") => writeFileSync(`${dir}/projects/${n}.md`, `---\nrepo: ~/projects/${n}\npriority: 5\n${extra}---\n## Goal\nx\n`)
proj("alpha")
proj("nosplit", "split_max_parts: 0\noverlap_wait: off\n")
proj("wide", "split_max_parts: 5\n")
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const L = await import("../src/lib.ts")

const parts = (n: number) => Array.from({ length: n }, (_, i) => `(${i + 1}) part ${i + 1} work`).join(" ")

test("defaults: split.maxParts and builders.waitOnOverlap are unset in config, meaning 3 and on", () => {
  assert.equal(config().split?.maxParts, undefined)
  assert.equal(L.splitLimit("alpha"), 3)
  assert.equal(config().builders?.waitOnOverlap, undefined)
})

test("numberedParts: inline (1) (2), line lists, and a stray number is no part", () => {
  assert.deepEqual(L.numberedParts("Lead. (1) a (2) b")?.parts, ["a", "b"])
  assert.deepEqual(L.numberedParts("1. a\n2. b\n3) c")?.parts, ["a", "b", "c"])
  assert.equal(L.numberedParts("Shipped 2026. Then (4) x (5) y"), null)
  assert.equal(L.numberedParts("only (1) one"), null)
})

test("splitChunks: 3 parts stay whole, 7 become 3+3+1 keeping the lead-in and the numbers, 0 turns it off", () => {
  assert.equal(L.splitChunks(parts(3), 3), null)
  const c = L.splitChunks(`Evidence here. ${parts(7)}`, 3)!
  assert.equal(c.length, 3)
  assert.ok(c.every((x) => x.startsWith("Evidence here.")))
  assert.match(c[1], /\(4\) part 4 work\n\(5\) part 5 work\n\(6\) part 6 work$/)
  assert.match(c[2], /\(7\) part 7 work$/)
  assert.equal(L.splitChunks(parts(7), 0), null)
})

test("addTicket with split: 8 parts become 3 chained medium tickets; the first keeps the id, each waits for the one before", () => {
  const db = open(":memory:")
  const r = L.addTicket(db, { project: "alpha", title: "Big one", done_when: parts(8), size: "L", split: true, depends_on: null })
  assert.equal(r.parts.length, 2)
  const t = [r.id, ...r.parts].map((id) => L.getTicket(db, id)!)
  assert.deepEqual(
    t.map((x) => x.title),
    ["Big one (part 1/3)", "Big one (part 2/3)", "Big one (part 3/3)"],
  )
  assert.deepEqual(
    t.map((x) => x.size),
    ["M", "M", "M"],
  )
  assert.deepEqual(
    t.map((x) => x.depends_on),
    [null, r.id, r.parts[0]],
  )
  assert.match(L.waitsOn(db, t[1]), /waits for #\d+/)
  assert.equal(L.waitsOn(db, t[0]), "")
})

test("addTicket: no split flag, 3 parts, a PR ticket, or a project with split_max_parts 0 stay one ticket; split_max_parts 5 allows 5", () => {
  const db = open(":memory:")
  assert.equal(L.addTicket(db, { project: "alpha", title: "t", done_when: parts(8) }).parts.length, 0)
  assert.equal(L.addTicket(db, { project: "alpha", title: "t", done_when: parts(3), split: true }).parts.length, 0)
  assert.equal(L.addTicket(db, { project: "alpha", title: "t", done_when: parts(8), split: true, onto: "feat" }).parts.length, 0)
  assert.equal(L.addTicket(db, { project: "nosplit", title: "t", done_when: parts(8), split: true }).parts.length, 0)
  assert.equal(L.addTicket(db, { project: "wide", title: "t", done_when: parts(5), split: true }).parts.length, 0)
  assert.equal(L.addTicket(db, { project: "wide", title: "t", done_when: parts(6), split: true }).parts.length, 1)
})

test("addTicket status is kept on every part (agent filed: backlog)", () => {
  const db = open(":memory:")
  const r = L.addTicket(db, { project: "alpha", title: "t", done_when: parts(4), split: true, status: "backlog" })
  assert.deepEqual(
    [r.id, ...r.parts].map((id) => L.getTicket(db, id)!.status),
    ["backlog", "backlog"],
  )
})

test("guessPaths: files and folders in the text, not words, URLs or and/or", () => {
  const g = L.guessPaths({ title: "Fix src/lib.ts", done_when: "Edit tests/a.test.ts and src/graphs/, see https://x.io/a/b.ts. e.g. and/or lib.ts. Ship it.", design: null })
  assert.deepEqual(g.sort(), ["lib.ts", "src/graphs", "src/lib.ts", "tests/a.test.ts"].sort())
})

test("guessPaths: paths a ticket only reads (design docs, specs, 'from', 'using only') are not guessed; paths it writes still are", () => {
  const g = (title: string, done_when = "", design: string | null = null) => L.guessPaths({ title, done_when, design }).sort()
  assert.deepEqual(g("Build login in packages/auth/src/login.ts per docs/design/v2/FLOW.md"), ["packages/auth/src/login.ts"])
  assert.deepEqual(g("Add cart", "Read the spec docs/design/v2/FLOW.md. Edit packages/cart/index.ts."), ["packages/cart/index.ts"])
  assert.deepEqual(g("Add cart", "Using only docs/a.md and docs/b.md, write src/cart.ts"), ["src/cart.ts"])
  assert.deepEqual(g("Port x", "Copy the flow from docs/FLOW.md, then update src/x.ts"), ["src/x.ts"])
  assert.deepEqual(g("Add cart", "read docs/FLOW.md and edit src/cart.ts"), ["src/cart.ts"], "a write verb after the cue ends reading")
  assert.deepEqual(g("Rewrite docs/FLOW.md"), ["docs/FLOW.md"], "a doc the ticket writes counts")
  assert.deepEqual(g("Add cart", "see the spec", "design doc: docs/FLOW.md\npackages/cart/index.ts"), ["packages/cart/index.ts"])
})

test("guessPaths: a write verb before a read cue keeps its paths as writes (move/extract from, add the following)", () => {
  const g = (title: string, done_when = "") => L.guessPaths({ title, done_when, design: null }).sort()
  assert.deepEqual(g("Move src/a.ts from src/old.ts"), ["src/a.ts", "src/old.ts"], "move takes code out of the from path")
  assert.deepEqual(g("Extract the parser into src/parse.ts from src/big.ts, per docs/FLOW.md"), ["src/big.ts", "src/parse.ts"])
  assert.deepEqual(g("Add the following files: src/a.ts, src/b.ts"), ["src/a.ts", "src/b.ts"], "'the following' starts a list, not a read cue")
  assert.deepEqual(g("Add the following: src/a.ts per docs/FLOW.md"), ["src/a.ts"], "the doc after 'per' is still read-only")
  assert.deepEqual(g("Add src/a.ts from docs/FLOW.md"), ["src/a.ts"], "add is no source verb: 'from' still marks reading")
})

test("guessPaths: ordinary words (from, spec, references) are read cues only before a doc path", () => {
  const g = (title: string, done_when = "") => L.guessPaths({ title, done_when, design: null }).sort()
  assert.deepEqual(g("Remove the unused import from src/a.ts"), ["src/a.ts"])
  assert.deepEqual(g("Delete foo from src/lib.ts"), ["src/lib.ts"])
  assert.deepEqual(g("Fix the spec parser in src/spec.ts"), ["src/spec.ts"])
  assert.deepEqual(g("Update references in src/a.ts"), ["src/a.ts"])
  assert.deepEqual(g("Add cart", "Follow the design docs docs/FLOW.md and the references: docs/b.md"), [], "doc paths after the cue are still read-only")
  assert.deepEqual(g("Add src/a.ts per the spec docs/FLOW.md"), ["src/a.ts"])
})

test("guessPaths: a read cue never hides a source file, only a doc path", () => {
  const g = (title: string, done_when = "") => L.guessPaths({ title, done_when, design: null }).sort()
  assert.deepEqual(g("Add per-ticket caps in src/sizes.ts"), ["src/sizes.ts"])
  assert.deepEqual(g("Crash when reading settings in src/settings.ts"), ["src/settings.ts"])
  assert.deepEqual(g("See src/lib.ts:1345, null deref"), ["src/lib.ts"])
  assert.deepEqual(g("Stop using X in src/a.ts"), ["src/a.ts"])
  assert.deepEqual(g("Fix src/a.ts per docs/FLOW.md"), ["src/a.ts"])
})

test("overlapWhy: tickets that share one design doc but write different packages run in parallel; the same written file still waits", () => {
  const db = open(":memory:")
  const spec = "Read docs/design/v2/FLOW.md first"
  for (let i = 1; i <= 20; i++) add(db, "alpha", `Journey ${i}`, i === 1 ? "running" : "ready", `${spec}. Edit packages/j${i}/src/index.ts per docs/design/v2/FLOW.md`)
  for (let i = 2; i <= 20; i++) assert.equal(L.overlapWhy(db, L.getTicket(db, i)!), "", `journey ${i} does not wait on journey 1`)
  const clash = add(db, "alpha", "Journey 1 again", "ready", `${spec}. Edit packages/j1/src/index.ts`)
  assert.match(L.overlapWhy(db, L.getTicket(db, clash)!), /packages\/j1\/src\/index\.ts.*running #1/)
})

const add = (db: any, project: string, title: string, status: string, done_when = "") =>
  Number(
    db.prepare("INSERT INTO tickets (project,title,done_when,status,created_at,updated_at) VALUES (?,?,?,?,datetime('now'),datetime('now'))").run(project, title, done_when, status).lastInsertRowid,
  )

test("nextTicket: a ticket on the same files as a running one of its project waits; another project or other files do not", () => {
  const db = open(":memory:")
  add(db, "alpha", "Rework scheduler", "running", "change src/lib.ts nextTicket")
  const same = add(db, "alpha", "Add a guard", "ready", "edit src/lib.ts")
  const inDir = add(db, "alpha", "Docs for graphs", "ready", "touch src/graphs/ files")
  const running = add(db, "alpha", "Other graph", "running", "edit src/graphs/lead.ts")
  const other = add(db, "alpha", "Elsewhere", "ready", "edit docs/x.md")
  const bare = add(db, "alpha", "Bare name", "ready", "fix lib.ts")
  assert.match(L.overlapWhy(db, L.getTicket(db, same)!), /src\/lib\.ts.*running #\d+/)
  assert.match(L.overlapWhy(db, L.getTicket(db, inDir)!), new RegExp(`running #${running}`))
  assert.match(L.overlapWhy(db, L.getTicket(db, bare)!), /lib\.ts/)
  assert.equal(L.nextTicket(db)?.id, other, "the ones on running files are passed over, the free one is taken")
  db.prepare("UPDATE tickets SET status='shipped' WHERE status='running'").run()
  assert.equal(L.nextTicket(db)?.id, same, "once the running ones finish it starts")
  const b = add(db, "beta", "Same file, other project", "running", "edit src/lib.ts")
  assert.equal(L.overlapWhy(db, L.getTicket(db, same)!), "", "a running ticket of another project is no overlap")
  assert.ok(b)
})

test("overlap wait off: config builders.waitOnOverlap false, or dobby.md overlap_wait: off, starts them in parallel", () => {
  const db = open(":memory:")
  add(db, "nosplit", "Running", "running", "edit src/lib.ts")
  const t = add(db, "nosplit", "Ready", "ready", "edit src/lib.ts")
  assert.equal(L.overlapWhy(db, L.getTicket(db, t)!), "", "overlap_wait: off in dobby.md")
  add(db, "alpha", "Running", "running", "edit src/x.ts")
  const a = add(db, "alpha", "Ready", "ready", "edit src/x.ts")
  assert.notEqual(L.overlapWhy(db, L.getTicket(db, a)!), "")
  setConfig({ ...config(), builders: { waitOnOverlap: false } })
  try {
    assert.equal(L.overlapWhy(db, L.getTicket(db, a)!), "", "config builders.waitOnOverlap false")
  } finally {
    setConfig(undefined)
  }
})

test("the builder role carries the context guard", () => {
  assert.match(readFileSync(new URL("../roles/builder.md", import.meta.url), "utf8"), /Context guard[\s\S]*line ranges[\s\S]*commit after each step/)
})
