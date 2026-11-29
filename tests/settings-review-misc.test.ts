// review.* settings that no other test names: impactMaxSymbols, overlapSimilarity, ignoredAfterDays, maxLearnings. Each value is set the way the owner sets it
// (review.* in the config, through resolve) and the behaviour it promises is checked.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { afterEach, test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-settings-review-misc-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const { resolve } = await import("../src/reviewer/settings.ts")
const { outsideReader } = await import("../src/diffstat.ts")
const { findOverlaps } = await import("../src/reviewer/overlap.ts")
const { quietKinds } = await import("../src/findings.ts")
const { learn, rulesOf } = await import("../src/reviewer/commands.ts")

const c0 = config()
afterEach(() => setConfig(c0))
const withReview = (review: object) => setConfig({ ...c0, review: { ...c0.review, ...review } })

test("review.impactMaxSymbols: only this many changed exported symbols get a usages lookup on the PR page (default 15)", () => {
  mkdirSync(`${dir}/graphify-out`, { recursive: true })
  const graphFile = `${dir}/graphify-out/graph.json`
  const names = ["alpha", "bravo", "charlie"]
  writeFileSync(
    graphFile,
    JSON.stringify({
      nodes: [...names.map((n) => ({ id: n, label: `${n}()`, source_file: "src/api.ts" })), { id: "use", label: "use", source_file: "src/app.ts", source_location: "L4" }],
      links: names.map((n) => ({ source: "use", target: n })),
    }),
  )
  const diff = [
    "diff --git a/src/api.ts b/src/api.ts",
    "--- a/src/api.ts",
    "+++ b/src/api.ts",
    "@@ -1,3 +1,3 @@",
    ...names.flatMap((n) => [`-export function ${n}(a) {}`, `+export function ${n}(a, b) {}`]),
    "",
  ].join("\n")
  const read = outsideReader(() => ({ web: { repo: dir } }) as never)
  assert.deepEqual(
    read("web", "acme/web", diff)!.map((s) => s.name),
    names,
  )
  withReview({ impactMaxSymbols: 2 })
  assert.deepEqual(
    read("web", "acme/web", diff)!.map((s) => s.name),
    ["alpha", "bravo"],
  )
  withReview({ impactMaxSymbols: 1 })
  assert.deepEqual(
    read("web", "acme/web", diff)!.map((s) => [s.name, s.total]),
    [["alpha", 1]],
  )
})

test("review.overlapSimilarity: two open PRs with this much title overlap are named as possible duplicates", () => {
  const pr = (number: number, title: string) => ({ number, title, files: [{ path: `src/f${number}.ts`, patch: "@@ -1 +1 @@\n-a\n+b", lines: 2 }] })
  const mine = pr(1, "Add retry to payment client calls")
  const theirs = pr(2, "Add retry for payment client")
  // words over 2 letters: {add, retry, payment, client, calls} vs {add, retry, for, payment, client}: 4 shared of 6 = 0.67
  const reasons = (s: number) => findOverlaps(mine, [theirs], { maxPrs: 20, similarity: s }).map((h) => h.duplicate)
  assert.deepEqual(reasons(resolve(config().review).overlapSimilarity), ["similar title"], "default 0.6")
  withReview({ overlapSimilarity: 0.9 })
  assert.deepEqual(reasons(resolve(config().review).overlapSimilarity), [])
  withReview({ overlapSimilarity: 0.5 })
  assert.deepEqual(reasons(resolve(config().review).overlapSimilarity), ["similar title"])
})

test("review.ignoredAfterDays: a finding still open after this many days counts as ignored, which can make its category quiet", () => {
  const NOW = Date.parse("2026-11-20T12:00:00Z"),
    DAY = 86_400_000
  const db = open(":memory:")
  const add = (line: number, ageDays: number, state: string) =>
    db
      .prepare("INSERT INTO findings (repo, pr, sha, path, line, severity, kind, problem, state, at) VALUES ('acme/web', 1, 'abc', 'a.ts', ?, 'high', 'bug', 'p', ?, ?)")
      .run(line, state, new Date(NOW - ageDays * DAY).toISOString())
  add(1, 1, "fixed")
  add(2, 10, "open")
  add(3, 10, "open")
  add(4, 10, "open")
  // 1 fixed and 3 open ten days old: fixed over decided
  const quiet = () => [...quietKinds(db, "acme/web", resolve({ quietBelow: 0.5, quietMinFindings: 2, ...config().review }), NOW)]
  assert.deepEqual(quiet(), [], "default 14 days: the open ones are undecided, only 1 decided finding (needs 2)")
  withReview({ ignoredAfterDays: 7 })
  assert.deepEqual(quiet(), ["bug"], "past 7 days they are ignored: 1 fixed of 4 decided = 0.25, under 0.5")
  withReview({ ignoredAfterDays: 11 })
  assert.deepEqual(quiet(), [], "10 days is not yet past 11")
})

test("review.maxLearnings: a repo keeps this many known-intentional learnings, newest first", () => {
  const db = open(":memory:")
  const keep = () => resolve(config().review, "acme/web").maxLearnings
  const add = (n: number) => learn(db, "acme/web", { path: `src/f${n}.ts`, problem: `p${n}` }, keep(), 1_000_000 + n)
  withReview({ maxLearnings: 2 })
  assert.equal(add(1) && add(2) && add(3), true)
  assert.deepEqual(
    rulesOf(db, "acme/web").map((l) => l.problem),
    ["p3", "p2"],
    "the oldest fell off",
  )
  assert.equal(add(3), false, "a repeat is not stored twice")
  withReview({ maxLearnings: 3 })
  add(4)
  assert.deepEqual(
    rulesOf(db, "acme/web").map((l) => l.problem),
    ["p4", "p3", "p2"],
  )
})

test("review.maxMissChecks: a repo keeps this many approved past-miss checks, newest first", async () => {
  const { tapMiss, checksFor } = await import("../src/misses.ts")
  const db = open(":memory:")
  const miss = (n: number) => db.prepare("INSERT INTO misses (repo, pr, source, what, rule, verdict, at) VALUES ('acme/web', ?, 'bug', 'w', ?, 'v', 'x')").run(n, `Check ${n}`)
  const max = (repo: string) => resolve(config().review, repo).maxMissChecks
  withReview({ maxMissChecks: 2 })
  for (const n of [1, 2, 3]) {
    miss(n)
    assert.match(tapMiss(db, "misscheck", n, max), /^Check added for acme\/web/)
  }
  assert.deepEqual(
    checksFor(db, "acme/web").map((c) => c.text),
    ["Check 3", "Check 2"],
    "the oldest check fell off",
  )
  withReview({ maxMissChecks: 3 })
  miss(4)
  tapMiss(db, "misscheck", 4, max)
  assert.deepEqual(
    checksFor(db, "acme/web").map((c) => c.text),
    ["Check 4", "Check 3", "Check 2"],
  )
})

test("review.conflictRereview and review.conflictFreshBuilds: the conflict plan carries both for the ticket graph (default re-review on, 2 fresh builds)", async () => {
  const { planFor, freshRestart } = await import("../src/conflicts.ts")
  const db = open(":memory:")
  const plan = async () => {
    const p = await planFor(db, "web", "acme/web", undefined, "", null)
    return [p.rereview, p.freshBuilds]
  }
  assert.deepEqual(await plan(), [true, 2])
  withReview({ conflictRereview: false, conflictFreshBuilds: 0 })
  assert.deepEqual(await plan(), [false, 0])
  const fresh = (builds: number, max: number) => freshRestart({ onto: false, restarted: false, openPr: false, builds, max })
  assert.deepEqual([fresh(1, 2), fresh(2, 2), fresh(0, 0)], [true, false, false], "0 = never restart, always ask the owner")
  withReview({ conflictFreshBuilds: 5 })
  assert.equal((await planFor(db, "web", "acme/web", undefined, "", null)).freshBuilds, 5)
})
