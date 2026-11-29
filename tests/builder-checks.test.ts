// #1788: builderChecklist, selfCheck and fixRoundScope are off by default; their text; a self-check is not a build against the cap; first-review pass rate.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-builder-checks-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open, logRun } = await import("../src/db.ts")
const { checksKey, checksFor } = await import("../src/misses.ts")
const { checklistSection, fixScopeSection, findingFiles, selfCheckAsk, firstReviewRate, firstReviewLine } = await import("../src/builder-checks.ts")
const { openFindings } = await import("../src/graphs/review.ts")
const { appCfgFor, projectApp } = await import("../src/appcheck.ts")
const { DEFAULTS } = await import("../src/reviewer/settings.ts")
const { buildsUsed } = await import("../src/lib.ts")
const { SELF_CHECK } = await import("../src/savings.ts")

const SLUG = "acme/widgets"
const checks = [
  { id: 1, text: "Check that a refund never leaves a negative total", source: "", paths: [], words: ["refund"], fires: 0, catches: 0 },
  { id: 2, text: "Check that a new route has an auth guard", source: "", paths: ["src/routes/**"], words: [], fires: 0, catches: 0 },
  { id: 3, text: "Check that dates are parsed in UTC", source: "", paths: [], words: ["timezone"], fires: 0, catches: 0 },
]
// a repo whose base branch has a REVIEW.md
const withRules = (text: string) => (cmd: string, args: string[]) => ({ ok: true, out: args[0] === "ls-tree" ? "REVIEW.md\n" : text })
const none = () => ({ ok: false, out: "" })
const base = { wt: "/x", base: "origin/main", slug: SLUG, files: [] as string[], diff: "", ticketText: "", set: { ...DEFAULTS, traceMisses: true } } // the reviewer's own switch for past-miss checks

test("the three settings are off by default, and a project's dobby.md lines turn them on", () => {
  const d = appCfgFor(undefined, {})
  assert.deepEqual([d.builderChecklist, d.selfCheck, d.fixRoundScope], [false, false, "full"])
  const mine = projectApp({ builderChecklist: "true", selfCheck: "true", fixRoundScope: "findings" })
  const on = appCfgFor(mine, {})
  assert.deepEqual([on.builderChecklist, on.selfCheck, on.fixRoundScope], [true, true, "findings"])
  assert.equal(appCfgFor(undefined, { selfCheck: true }).selfCheck, true, "the global key works too")
  assert.equal(projectApp({ fixRoundScope: "some" }), undefined, "an unknown value is dropped")
})

test("the checklist has the REVIEW.md rules and only the past-miss checks this diff or the ticket triggers", () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES (?, ?)").run(checksKey(SLUG), JSON.stringify(checks))
  const text = checklistSection({ ...base, db, run: withRules("- Never swallow errors."), files: ["src/routes/a.ts"], diff: "+await db.insert(x)", ticketText: "Add refund endpoint\nrefund works" })
  assert.match(text, /REVIEW CHECKLIST/)
  assert.match(text, /Never swallow errors/)
  assert.match(text, /refund never leaves a negative total/, "fired by a word in the ticket")
  assert.match(text, /new route has an auth guard/, "fired by a changed path")
  assert.doesNotMatch(text, /parsed in UTC/, "not triggered")
  assert.equal(
    checksFor(db, SLUG).every((c) => c.fires === 0),
    true,
    "only a review counts a fire",
  )
})

test("the checklist is empty with no REVIEW.md and no check that fires, and with traceMisses off", () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES (?, ?)").run(checksKey(SLUG), JSON.stringify(checks))
  assert.equal(checklistSection({ ...base, db, run: none, ticketText: "Rename a variable" }), "")
  assert.match(checklistSection({ ...base, db, run: none, ticketText: "refund" }), /negative total/)
  assert.equal(checklistSection({ ...base, db, run: none, ticketText: "refund", set: { ...DEFAULTS, traceMisses: false } }), "")
})

test("a fix round with findings scope names the findings' files; with none named it adds nothing", () => {
  const doneWhen = "Every open finding on https://github.com/a/b/pull/3 is fixed:\n- src/a.ts:10 [medium] no null check\n- src/a.ts:40 [high] swallowed error\n- web/b.tsx:2 [medium] missing test"
  assert.deepEqual(findingFiles(doneWhen), ["src/a.ts", "web/b.tsx"])
  const s = fixScopeSection(doneWhen)
  assert.match(s, /fixRoundScope findings/)
  assert.match(s, /src\/a\.ts, web\/b\.tsx/)
  assert.equal(fixScopeSection("fix the review"), "")
  assert.equal(fixScopeSection(null), "")
})

test("findingFiles reads the done-when fixReview builds from openFindings: [sev] path:line and thread lines", () => {
  const lines = openFindings(
    [
      { path: "src/a.ts", line: 42, severity: "medium", problem: "no null check", trigger: "x is empty", fix: "guard it" },
      { path: "web/b.tsx", line: 2, severity: "high", problem: "bug" },
    ] as never,
    [
      { id: "t1", path: "src/c.ts", line: null, body: "**Missing** test" },
      { id: "t2", path: "src/d.ts", line: 7, body: "swallowed error" },
    ] as never,
    [],
  )
  assert.match(lines[0], /^\[medium\] src\/a\.ts:42 /)
  assert.ok(lines.some((l) => l.startsWith("src/c.ts:? ")))
  const doneWhen = `Every open Claude Review finding on https://github.com/a/b/pull/3 is fixed:\n${lines.map((l) => `- ${l}`).join("\n")}`
  assert.deepEqual(findingFiles(doneWhen), ["src/a.ts", "web/b.tsx", "src/c.ts", "src/d.ts"])
  assert.match(fixScopeSection(doneWhen), /src\/a\.ts, web\/b\.tsx, src\/c\.ts, src\/d\.ts/)
})

test("the self-check asks for edge cases, error handling and missing tests, and carries the checklist", () => {
  const t = selfCheckAsk("main", "\n\nREVIEW CHECKLIST (x)")
  for (const w of [/edge cases/, /error handling/, /missing tests/, /origin\/main\.\.\.HEAD/, /REVIEW CHECKLIST/, /SELF-CHECK:/]) assert.match(t, w)
})

test("a self-check run does not count as a build against the retry cap", () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO tickets (project,title,created_at,updated_at) VALUES ('widgets','t',?,?)").run("2026-11-01", "2026-11-01")
  const id = (db.prepare("SELECT id FROM tickets").get() as { id: number }).id
  logRun(db, { project: "widgets", kind: "build", ticket: id, model: "sonnet", ok: true })
  logRun(db, { project: "widgets", kind: "build", ticket: id, model: "sonnet", ok: true })
  assert.equal(buildsUsed(db, id), 2)
  db.prepare("UPDATE runs SET reason=? WHERE rowid=(SELECT MAX(rowid) FROM runs)").run(SELF_CHECK)
  assert.equal(buildsUsed(db, id), 1)
})

test("first-review pass rate: the first pass-or-fail review of each PR in the window; later rounds do not count", () => {
  const db = open(":memory:")
  const now = Date.parse("2026-11-19T12:00:00Z"),
    day = 86_400_000
  const rev = (pr: number, sha: string, verdict: string, ago: number, repo = SLUG) =>
    db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES (?,?,?,?,?)").run(repo, pr, sha, verdict, new Date(now - ago * day).toISOString())
  rev(1, "a", "fail", 5)
  rev(1, "b", "pass", 4) // failed first, passed on round 2: counts as a fail
  rev(2, "c", "pass", 3)
  rev(3, "d", "pass", 2)
  rev(3, "e", "skip", 1)
  rev(4, "f", "fail", 30)
  rev(4, "g", "pass", 29) // first review is outside 14 days
  rev(5, "h", "fail", 2, "acme/other") // another repo
  rev(6, "i", "running", 1)
  const r = firstReviewRate(db, SLUG, 14, now)
  assert.deepEqual(r, { prs: 3, passed: 2, pct: 67 })
  assert.equal(firstReviewRate(db, "acme/none", 14, now).pct, 0)
  assert.match(firstReviewLine("widgets", "fail", r), /widgets: 67% of PRs pass the first review \(2 of 3, last 14 days\)/)
})
