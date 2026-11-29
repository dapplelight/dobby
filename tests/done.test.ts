// `dobby done`: a ticket whose work landed elsewhere is marked shipped (a named PR must be merged), its dependants start, and the
// merged line goes to the project's releases channel. Offline: temp data dir, fake git, gh and notify; nothing else is reachable.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-done-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt` // missing: nothing can reach Discord or GitHub
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))
writeFileSync(`${dir}/projects/tally/dobby.md`, "---\nbase: main\n---\n## Goals\n- Ship")
const { open } = await import("../src/db.ts")
const { addTicket, getTicket, setTicket, waitsOn } = await import("../src/lib.ts")
const { doneText, parsePrRef, runAction } = await import("../src/actions.ts")

const db = open()
const mk = (status: string, depends_on?: number) => {
  const { id } = addTicket(db, { project: "tally", title: `T ${status}`, depends_on })
  setTicket(db, id, { status: status as never })
  return id
}
const gitCalls: string[][] = []
const git = (a: string[]) => (gitCalls.push(a), "git@github.com:o/tally.git\n")
const ghCalls: string[][] = []
const gh = (state: string) => (_c: string, args: string[]) => (
  ghCalls.push(args),
  { ok: true, out: JSON.stringify({ state, url: `https://github.com/${args[args.indexOf("-R") + 1]}/pull/${args[2]}` }) }
)
const posts: { text: string; kind: string; project?: string }[] = []
const post = (async (text: string, _f: unknown, _b: unknown, e: { kind: string; project?: string }) => (posts.push({ text, kind: e.kind, project: e.project }), true)) as never

test("parsePrRef: a link, owner/repo#n, or a number in the ticket's own repo", () => {
  assert.deepEqual(parsePrRef("https://github.com/acme/widget/pull/42", null), { slug: "acme/widget", n: 42 })
  assert.deepEqual(parsePrRef("acme/widget#7", null), { slug: "acme/widget", n: 7 })
  assert.deepEqual(parsePrRef("12", "o/tally"), { slug: "o/tally", n: 12 })
  assert.equal(parsePrRef("soon", "o/tally"), null)
})

test("done with a merged PR: shipped, the PR in the note, dependants unblocked, merged line to the project's releases", async () => {
  const parent = mk("declined") // cancelled earlier: done still ships it
  const child = mk("ready", parent)
  assert.notEqual(waitsOn(db, getTicket(db, child)!), "")
  const out = await doneText(db, parent, "acme/widget#42", git, undefined, gh("MERGED"), post)
  assert.match(out, /marked shipped[\s\S]*No longer waiting on it: #\d+/)
  const t = getTicket(db, parent)!
  assert.equal(t.status, "shipped")
  assert.match(t.note!, /https:\/\/github\.com\/acme\/widget\/pull\/42/)
  assert.deepEqual(ghCalls.at(-1), ["pr", "view", "42", "-R", "acme/widget", "--json", "state,url"])
  assert.equal(waitsOn(db, getTicket(db, child)!), "", "the child can start")
  assert.equal(posts.at(-1)?.kind, "shipped")
  assert.equal(posts.at(-1)?.project, "tally")
  assert.match(posts.at(-1)!.text, /^✅ Shipped · tally · .+\nYou marked it done\.\n\[PR\]\(https:\/\/github\.com\/acme\/widget\/pull\/42\)$/)
  assert.equal(gitCalls.length, 0, "a full reference needs no git")
})

test("done with a bare PR number reads the repo from origin; an open PR changes nothing", async () => {
  const id = mk("ready")
  await assert.rejects(doneText(db, id, "12", git, undefined, gh("OPEN"), post), /open, not merged/)
  assert.equal(getTicket(db, id)!.status, "ready")
  assert.deepEqual(gitCalls.at(-1), ["remote", "get-url", "origin"])
  await doneText(db, id, "12", git, undefined, gh("MERGED"), post)
  assert.match(getTicket(db, id)!.note!, /o\/tally\/pull\/12/)
})

test("done without a PR ships it and asks GitHub nothing; refuses running and shipped tickets", async () => {
  const n = ghCalls.length
  const id = mk("failed")
  await doneText(db, id, undefined, git, undefined, gh("MERGED"), post)
  assert.equal(getTicket(db, id)!.status, "shipped")
  assert.equal(ghCalls.length, n)
  for (const s of ["running", "shipped"]) {
    const x = mk(s)
    await assert.rejects(doneText(db, x, undefined, git, undefined, gh("MERGED"), post), /running|already/)
    assert.equal(getTicket(db, x)!.status, s)
  }
  await assert.rejects(doneText(db, 9999, undefined, git), /no ticket/)
})

test("over MCP an agent needs the merged PR as evidence", async () => {
  const id = mk("ready")
  await assert.rejects(runAction(db, "done", { id, agent: true }), /only with the merged PR/)
  assert.equal(getTicket(db, id)!.status, "ready")
})
