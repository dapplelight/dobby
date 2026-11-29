// GitHub issue label -> ticket (github.issueLabel): offline, a fake gh and a neutral fixture project.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-gh-issues-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
const { open } = await import("../src/db.ts")
const cfg = await import("../src/config.ts")
const { issueIntake, intakeKey } = await import("../src/gh-issues.ts")
const { kvGet } = await import("../src/db.ts")

mkdirSync(`${dir}/projects/widget`, { recursive: true })
writeFileSync(`${dir}/projects/widget/dobby.md`, "---\nrepo: " + `${dir}/projects/widget` + "\n---\nrules\n")
const base = cfg.config()
const set = (github: object) => cfg.setConfig({ ...base, paths: { ...base.paths, projects: `${dir}/projects` }, github: { ...base.github, owner: "ann", ...github } })

const issues = [
  { number: 1, title: "Add dark mode", body: "Please.", login: "stranger", url: "https://github.com/acme/widget/issues/1" },
  { number: 2, title: "Fix typo", body: "Teh.", login: "bob", url: "https://github.com/acme/widget/issues/2" },
  { number: 3, title: "Dobby's own mirror", body: "x\n\n—\nDobby ticket #9. Dobby keeps this issue in sync", login: "ann", url: "https://github.com/acme/widget/issues/3" },
]
const labeler: Record<number, string> = { 1: "ann 2026-01-02T00:00:00Z", 2: "bob 2026-01-02T00:00:00Z" } // who put the label on, and when
const edited: Record<number, string> = {} // issue body lastEditedAt
const renamed: Record<number, string> = {} // title rename event times, one per line
function fake() {
  const added: { title: string; done_when: string; role?: string }[] = []
  const run = (cmd: string, args: string[]) => {
    if (cmd === "git") return { ok: true, out: "https://github.com/acme/widget.git\n" }
    if (args[1] === "graphql") return { ok: true, out: edited[Number(args.find((a) => a.startsWith("i="))?.slice(2) ?? args[args.indexOf("-F") + 1].slice(2))] ?? "" }
    const path = args.find((a) => a.startsWith("repos/")) ?? ""
    if (path.includes("/issues?")) return { ok: true, out: issues.map((i) => JSON.stringify(i)).join("\n") }
    const n = Number(path.match(/issues\/(\d+)\/events/)?.[1])
    if (args.at(-1)?.includes("renamed")) return { ok: true, out: renamed[n] ?? "" }
    return { ok: true, out: labeler[n] ?? "" }
  }
  const add = async (_db: unknown, a: { project: string; title: string; done_when: string }, role?: string) => (
    added.push({ title: a.title, done_when: a.done_when, role }),
    `#${10 + added.length} size S, risk low (words)`
  )
  return { run, add, added }
}

test("issue intake: off until github.issueLabel is set", async () => {
  set({})
  const f = fake()
  assert.deepEqual(await issueIntake(open(":memory:"), f), [])
  assert.equal(f.added.length, 0)
})

test("issue intake: the owner's label files a normal ticket, anyone else's an agent-filed one; a mirrored issue is skipped; once only", async () => {
  set({ issueLabel: "dobby" })
  const db = open(":memory:")
  const f = fake()
  const log = await issueIntake(db, f)
  assert.deepEqual(
    f.added.map((a) => [a.title, a.role]),
    [
      ["Add dark mode", undefined],
      ["Fix typo", "github-issue"],
    ],
  ) // ann = owner; bob's label = agent-filed; #3 is Dobby's mirror
  assert.match(f.added[0].done_when, /Please\.\n\nFrom https:\/\/github\.com\/acme\/widget\/issues\/1$/)
  assert.equal(log.length, 2)
  assert.match(log[1], /agent-filed/)
  assert.equal(kvGet(db, "gh:issue:11"), issues[0].url) // linked back: its PR closes the issue, the board does not open a second one
  assert.ok(kvGet(db, intakeKey("acme/widget", 2)))
  assert.deepEqual(await issueIntake(db, f), []) // the next scan takes nothing twice
  assert.equal(f.added.length, 2)
})

test("issue intake: an unreadable label history falls back to the author, so a stranger is never the owner", async () => {
  set({ issueLabel: "dobby" })
  const f = fake()
  for (const k of Object.keys(labeler)) delete labeler[Number(k)]
  await issueIntake(open(":memory:"), f)
  assert.deepEqual(
    f.added.map((a) => a.role),
    ["github-issue", "github-issue"],
  ) // authors stranger and bob; ann's #3 is the mirror
})

test("issue intake: a stranger's issue edited after the owner's label is agent-filed; an edit before it, or the owner's own issue, stays normal", async () => {
  set({ issueLabel: "dobby" })
  labeler[1] = "ann 2026-01-02T00:00:00Z"
  const f = fake()
  edited[1] = "2026-01-03T00:00:00Z" // edited after the label
  await issueIntake(open(":memory:"), f)
  assert.equal(f.added[0].role, "github-issue")
  edited[1] = "2026-01-01T00:00:00Z" // edited before the label
  const g = fake()
  await issueIntake(open(":memory:"), g)
  assert.equal(g.added[0].role, undefined)
  issues[0].login = "ann" // the owner's own issue: nobody else's edit to worry about
  edited[1] = "2026-01-03T00:00:00Z"
  const h = fake()
  await issueIntake(open(":memory:"), h)
  assert.equal(h.added[0].role, undefined)
})

test("issue intake: a stranger's issue renamed after the owner's label is agent-filed; a rename before it stays normal", async () => {
  set({ issueLabel: "dobby" })
  issues[0].login = "stranger"
  labeler[1] = "ann 2026-01-02T00:00:00Z"
  edited[1] = ""
  renamed[1] = "2026-01-03T00:00:00Z" // renamed after the label
  const f = fake()
  await issueIntake(open(":memory:"), f)
  assert.equal(f.added[0].role, "github-issue")
  renamed[1] = "2026-01-01T00:00:00Z" // renamed before the label
  const g = fake()
  await issueIntake(open(":memory:"), g)
  assert.equal(g.added[0].role, undefined)
  delete renamed[1]
})
