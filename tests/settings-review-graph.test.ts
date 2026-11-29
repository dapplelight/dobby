// review.* settings that act inside the review graph and that no other test names: strictReviewer, ticketCheck, preexistingToBacklog.
// Offline: gh, git and Claude are stubs; nothing leaves the machine.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { afterEach, test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-settings-review-graph-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
const { open } = await import("../src/db.ts")
const rv = await import("../src/graphs/review.ts")
const cfg = await import("../src/config.ts")
const base = cfg.config()
const withReview = (review: object) => cfg.setConfig({ ...base, review })
afterEach(() => cfg.setConfig(base))
withReview({})

const DIFF = "diff --git a/src/footer.tsx b/src/footer.tsx\n--- a/src/footer.tsx\n+++ b/src/footer.tsx\n@@ -1,3 +1,4 @@\n line1\n-old2\n+new2\n+new3\n line4\n"
const project = { name: "tally", repo: `${dir}/projects/tally`, base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" }
const report = (o: object = {}) =>
  "```json\n" + JSON.stringify({ summary: "Sorts the footer.", changes: [{ path: "src/footer.tsx", change: "sorts rows" }], risk: "low", findings: [], owner: [], ...o }) + "\n```"

/** One review of ownerdev/tally#7 (branch dobby/9, owner-authored). `gate` is what the cheap review-gate model answers; null = it does not answer. */
async function review(db: ReturnType<typeof open>, o: { force?: boolean; strict?: boolean; gate?: string | null; answer?: string } = {}) {
  const prompts: { kind: string; model: string; prompt: string }[] = [],
    calls: { args: string[]; body?: any }[] = []
  const run = (cmd: string, args: string[]) => {
    const i = args.indexOf("--input")
    calls.push({ args, ...(i >= 0 ? { body: JSON.parse(readFileSync(args[i + 1], "utf8")) } : {}) })
    const path = args.find((a) => a.startsWith("repos/")) ?? ""
    if (args[0] === "remote") return { ok: true, out: "https://github.com/ownerdev/tally.git\n" }
    if (args[0] === "merge-base") return { ok: false, out: "" }
    if (args[0] === "pr" && args[1] === "view")
      return { ok: true, out: JSON.stringify({ title: "Sort footer", headRefName: "dobby/9", body: "", headRefOid: "abc1234def", isDraft: false, author: { login: "ownerdev" }, baseRefName: "main" }) }
    if (args[0] === "pr" && args[1] === "diff") return { ok: true, out: DIFF }
    if (args[0] === "api" && args[1] === "user") return { ok: true, out: "ownerdev\n" }
    if (args[0] === "api" && args[1] === "graphql") return { ok: true, out: "[]" }
    if (args[0] === "api" && path.endsWith("/files")) return { ok: true, out: "src/footer.tsx\t4\n" }
    if (args.includes("--paginate") && /issues\/\d+\/comments$/.test(path)) return { ok: true, out: "" }
    if (i >= 0) return { ok: true, out: "https://github.com/ownerdev/tally/pull/7#issuecomment-1\n" }
    return { ok: true, out: "" }
  }
  const claude = (async (_db: unknown, c: { kind: string; model: string; prompt: string }) => {
    prompts.push({ kind: c.kind, model: c.model, prompt: c.prompt })
    if (c.kind === "review-gate") return o.gate == null ? { ok: false, text: "", reason: "error", cost: 0 } : { ok: true, text: o.gate, cost: 0 }
    return { ok: true, text: o.answer ?? report(), cost: 0.1 }
  }) as any
  const deps = { run, claude, notify: (async () => true) as any, projects: { tally: project } }
  await rv.runReview(db, "ownerdev/tally", 7, { deps, useJev: false, strict: o.strict, force: o.force })
  return { prompts, calls, model: prompts.find((p) => p.kind === "review")?.model, prompt: prompts.find((p) => p.kind === "review")?.prompt }
}

test("review.strictReviewer: a sensitive ticket is reviewed by Opus (default); auto lets a cheap pick stand, but never below Sonnet, and Opus when nothing answers", async () => {
  assert.equal((await review(open(":memory:"), { strict: true, gate: "haiku" })).model, "opus", "default opus ignores the gate pick")
  withReview({ strictReviewer: "auto" })
  assert.equal((await review(open(":memory:"), { strict: true, gate: "haiku" })).model, "sonnet", "haiku is raised to the floor, sonnet")
  assert.equal((await review(open(":memory:"), { strict: true, gate: "opus" })).model, "opus")
  assert.equal((await review(open(":memory:"), { strict: true, gate: null })).model, "opus", "no answer: strict review")
  assert.equal((await review(open(":memory:"), { strict: false, gate: "haiku" })).model, "haiku", "not a sensitive ticket: the pick is used as it is")
})

test("review.ticketCheck: the PR is checked against its ticket's done-when only while this is on (default on)", async () => {
  const seed = () => {
    const db = open(":memory:")
    db.prepare("INSERT INTO tickets (id,project,title,done_when,status,created_at,updated_at) VALUES (9,'tally','Sort the footer','Rows sorted by date.','fixing','x','x')").run()
    return db
  }
  const asked = await review(seed())
  assert.match(asked.prompt ?? "", /TICKET \(Dobby ticket #9: Sort the footer\)[\s\S]*DONE WHEN: Rows sorted by date\./)
  withReview({ ticketCheck: false })
  const off = await review(seed())
  assert.doesNotMatch(off.prompt ?? "", /TICKET \(Dobby ticket/)
  assert.doesNotMatch(off.prompt ?? "", /DONE WHEN/)
})

test("review.preexistingToBacklog: a preexisting finding becomes one backlog ticket (default on), never twice; off files nothing", async () => {
  const answer = report({ findings: [{ path: "src/footer.tsx", line: 2, severity: "preexisting", problem: "rounding drops a cent on the base branch too", trigger: "odd totals", fix: "round once" }] })
  const tickets = (db: ReturnType<typeof open>) =>
    db
      .prepare("SELECT project, title, status FROM tickets ORDER BY id")
      .all()
      .map((t) => ({ ...(t as object) }))
  const db = open(":memory:")
  await review(db, { answer })
  assert.deepEqual(tickets(db), [{ project: "tally", title: "Pre-existing bug: rounding drops a cent on the base branch too", status: "backlog" }])
  await review(db, { answer, force: true })
  assert.equal(tickets(db).length, 1, "the same finding is filed once")
  withReview({ preexistingToBacklog: false })
  const off = open(":memory:")
  await review(off, { answer })
  assert.deepEqual(tickets(off), [])
})
