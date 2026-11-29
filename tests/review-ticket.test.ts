// Ticket check, offline: a fixture ticket with two requirements, one missed, and one change nobody asked for.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-review-ticket-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
const { open } = await import("../src/db.ts")
const rv = await import("../src/graphs/review.ts")
const tk = await import("../src/reviewer/ticket.ts")
const { extras } = await import("../src/reviewer/prompt.ts")
const { DEFAULTS } = await import("../src/reviewer/settings.ts")
const cfg = await import("../src/config.ts")
cfg.setConfig({ ...cfg.config(), review: {} })

const DIFF = "diff --git a/src/footer.tsx b/src/footer.tsx\n--- a/src/footer.tsx\n+++ b/src/footer.tsx\n@@ -1,3 +1,4 @@\n line1\n-old2\n+new2\n+new3\n line4\n"
const project = { name: "tally", repo: `${dir}/projects/tally`, base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" }
const answer =
  "```json\n" +
  JSON.stringify({
    summary: "Sorts the footer and renames a helper.",
    changes: [{ path: "src/footer.tsx", change: "sorts rows" }],
    risk: "low",
    findings: [],
    owner: [],
    requirements: [
      { text: "The footer rows are sorted by date", status: "met", note: "sort added in footer.tsx" },
      { text: "The footer shows a total", status: "missed", note: "no total anywhere in the diff" },
    ],
    extra: [{ path: "src/rename.ts", change: "renames an unrelated helper" }],
  }) +
  "\n```"

function run(o: { body?: string; issue?: object }) {
  const calls: { cmd: string; args: string[]; body?: any }[] = []
  const prompts: string[] = []
  const r = (cmd: string, args: string[]) => {
    const i = args.indexOf("--input")
    calls.push({ cmd, args, ...(i >= 0 ? { body: JSON.parse(readFileSync(args[i + 1], "utf8")) } : {}) })
    const path = args.find((a) => a.startsWith("repos/")) ?? ""
    if (args[0] === "remote") return { ok: true, out: "https://github.com/ownerdev/tally.git\n" }
    if (args[0] === "merge-base") return { ok: false, out: "" }
    if (args[0] === "issue") return o.issue ? { ok: true, out: JSON.stringify(o.issue) } : { ok: false, out: "not found" }
    if (args[0] === "pr" && args[1] === "view")
      return {
        ok: true,
        out: JSON.stringify({ title: "Sort footer", headRefName: "dobby/9", body: o.body ?? "", headRefOid: "abc1234def", isDraft: false, author: { login: "ownerdev" }, baseRefName: "main" }),
      }
    if (args[0] === "pr" && args[1] === "diff") return { ok: true, out: DIFF }
    if (args[0] === "api" && args[1] === "user") return { ok: true, out: "ownerdev\n" }
    if (args[0] === "api" && args[1] === "graphql") return { ok: true, out: "[]" }
    if (args[0] === "api" && path.endsWith("/files")) return { ok: true, out: "src/footer.tsx\t4\nsrc/rename.ts\t2\n" }
    if (args.includes("--paginate") && /issues\/\d+\/comments$/.test(path)) return { ok: true, out: "" }
    if (i >= 0) return { ok: true, out: "https://github.com/ownerdev/tally/pull/7#issuecomment-1\n" }
    return { ok: true, out: "" }
  }
  const claude = (async (_db: unknown, c: { kind: string; prompt: string }) => (c.kind === "review" && prompts.push(c.prompt), { ok: true, text: answer, cost: 0.1 })) as any
  return { deps: { run: r, claude, notify: (async () => true) as any, projects: { tally: project } }, calls, prompts }
}

test("a Dobby ticket PR: the review lists each requirement and flags the extra change", async () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO tickets (id,project,title,done_when,status,created_at,updated_at) VALUES (9,'tally','Sort the footer','Rows sorted by date. A total is shown.','fixing','x','x')").run()
  const m = run({})
  const r = await rv.runReview(db, "ownerdev/tally", 7, { deps: m.deps, useJev: false })
  assert.equal(r.state, "success") // informational: a missed requirement is not a defect finding
  assert.match(m.prompts[0], /TICKET \(Dobby ticket #9: Sort the footer\)[\s\S]*DONE WHEN: Rows sorted by date\. A total is shown\./)
  const body = m.calls.find((c) => c.body?.body)!.body.body as string
  assert.match(body, /\*\*Ticket check\*\* \(Dobby ticket #9: Sort the footer\)/)
  assert.match(body, /- ✅ met: The footer rows are sorted by date/)
  assert.match(body, /- ❌ missed: The footer shows a total · no total anywhere in the diff/)
  assert.match(body, /Not asked for by the ticket:\n {2}- `src\/rename\.ts` renames an unrelated helper/)
})

test("a Dobby-named branch whose ticket is another project's is not read", () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO tickets (id,project,title,done_when,status,created_at,updated_at) VALUES (5,'secret-client','Private','Private done-when','fixing','x','x')").run()
  const m = run({})
  assert.equal(rv.ticketSpec(db, m.deps as any, "ownerdev/tally", { headRefName: "dobby/5", body: "" }), null)
})

test("an outside PR: the issue it closes is the ticket; another repo's issue, a quoted one, or none is not", () => {
  const db = open(":memory:")
  const issue = { title: "Footer total", body: "Show a total under the rows." }
  const spec = rv.ticketSpec(db, run({ issue }).deps as any, "ownerdev/tally", { headRefName: "fix/footer", body: "Fixes #12" })
  assert.deepEqual(spec, { ref: "issue #12", title: "Footer total", text: "Footer total\n\nShow a total under the rows." })
  assert.equal(tk.issueOf("Closes ownerdev/tally#3", "ownerdev/tally"), 3)
  assert.equal(tk.issueOf("Closes other/repo#3", "ownerdev/tally"), null)
  assert.equal(tk.issueOf("`Closes #3`\n> Fixes #4\nsee #5", "ownerdev/tally"), null)
  assert.equal(rv.ticketSpec(db, run({}).deps as any, "ownerdev/tally", { headRefName: "fix/footer", body: "Closes #12" }), null) // unreadable issue: normal review
})

test("no ticket: no TICKET section, no Ticket check", async () => {
  const db = open(":memory:")
  const m = run({ body: "just a fix" })
  await rv.runReview(db, "ownerdev/tally", 7, {
    deps: {
      ...m.deps,
      run: (c: string, a: string[]) =>
        a[0] === "pr" && a[1] === "view"
          ? { ok: true, out: JSON.stringify({ title: "Fix", headRefName: "fix/x", body: "just a fix", headRefOid: "abc1234def", isDraft: false, author: { login: "ownerdev" }, baseRefName: "main" }) }
          : m.deps.run(c, a),
    },
    useJev: false,
  })
  assert.doesNotMatch(m.prompts[0], /TICKET \(/)
  assert.equal(tk.checkSection(undefined, { requirements: [{ text: "x", status: "met", note: "" }], extra: [] }), "")
  assert.equal(extras(DEFAULTS, {}), "") // nothing to add without a ticket
})

test("wide PRs: a requirement met in any chunk counts as met", () => {
  const a = { requirements: [{ text: "r1", status: "missed" as const, note: "" }], extra: [] }
  const b = { requirements: [{ text: "r1", status: "met" as const, note: "in b" }], extra: [{ path: "x.ts", change: "c" }] }
  const m = tk.mergeCheck([a, b])
  assert.deepEqual(
    m.requirements.map((r) => r.status),
    ["met"],
  )
  assert.equal(m.extra.length, 1)
})

test("incremental re-review: the TICKET section judges requirements against the whole PR, not the new commits", () => {
  const s = tk.ticketSection({ ref: "Dobby ticket #1", title: "t", text: "DONE WHEN: x" })
  assert.match(s, /whole PR, git diff BASE\.\.\.HEAD, whatever SCOPE/)
})
