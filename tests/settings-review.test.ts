// review.strictReviewer, review.preexistingToBacklog and review.conflictRereview: each setting flipped, the behaviour checked.
// Fully offline: gh/git/claude are hand-written fakes, :memory: db.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-setrev-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.txt`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
const { open } = await import("../src/db.ts")
const rv = await import("../src/graphs/review.ts")
const cfg = await import("../src/config.ts")
const { planFor } = await import("../src/conflicts.ts")

const base = cfg.config()
const withReview = async <T>(review: Record<string, unknown>, fn: () => Promise<T>): Promise<T> => {
  cfg.setConfig({ ...base, paths: { ...base.paths, projects: `${dir}/projects` }, review: { auto: "drafts", earlyCheck: false, ...review } } as typeof base)
  try {
    return await fn()
  } finally {
    cfg.setConfig(base)
  }
}

const DIFF = "diff --git a/src/footer.tsx b/src/footer.tsx\n--- a/src/footer.tsx\n+++ b/src/footer.tsx\n@@ -1,3 +1,4 @@\n line1\n-old2\n+new2\n+new3\n line4\n"
const prInfo = (sha: string) => ({ title: "Fix the footer", headRefName: "fix/footer", body: "", headRefOid: sha, isDraft: false, author: { login: "ownerdev" }, baseRefName: "main" })
const finding = (o: object) => ({ path: "src/footer.tsx", line: 3, side: "RIGHT", severity: "high", problem: "total is wrong", trigger: "two imports", fix: "sum once", ...o })
const report = (findings: object[]) =>
  "```json\n" + JSON.stringify({ summary: "Fixes the footer total.", changes: [{ path: "src/footer.tsx", change: "sums once" }], risk: "low", findings, owner: [] }) + "\n```"

function fakes(sha: string, review: string) {
  const prompts: { model: string; kind: string }[] = []
  const run = (cmd: string, args: string[], cwd?: string) => {
    const path = args.find((a) => a.startsWith("repos/")) ?? ""
    if (args[0] === "remote") return cwd && !cwd.startsWith(`${dir}/projects/`) ? { ok: false, out: "" } : { ok: true, out: "https://github.com/ownerdev/tally.git\n" }
    if (args[0] === "pr" && args[1] === "view") return { ok: true, out: JSON.stringify(prInfo(sha)) }
    if (args[0] === "pr" && args[1] === "diff") return { ok: true, out: args.includes("--name-only") ? "src/footer.tsx" : DIFF }
    if (args[0] === "api" && args[1] === "user") return { ok: true, out: "ownerdev\n" }
    if (args[0] === "api" && args[1] === "graphql") return { ok: true, out: "[]" }
    if (args[0] === "api" && path.endsWith("/files")) return { ok: true, out: "src/footer.tsx\t12\n" }
    if (path.endsWith("/reviews")) return { ok: true, out: "{}" }
    return { ok: true, out: "" }
  }
  const claude = (async (_db: unknown, c: { model: string; kind: string }) => {
    prompts.push({ model: c.model, kind: c.kind })
    if (c.kind === "review-gate") return { ok: true, text: "haiku", cost: 0.001 } // the gate's small model says: haiku is enough
    return { ok: true, text: review, cost: 0.4 }
  }) as any
  const projects = { tally: { name: "tally", repo: `${dir}/projects/tally`, base: "develop", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" } }
  return { prompts, deps: { run, claude, notify: (async () => true) as any, ping: async () => {}, settle: async () => {}, projects } }
}

test("review.strictReviewer opus (default): a sensitive ticket's PR is reviewed by Opus whatever the gate would pick", async () => {
  const f = fakes("sr-opus", report([]))
  await withReview({ strictReviewer: "opus" }, () => rv.runReview(open(":memory:"), "ownerdev/tally", 7, { deps: f.deps, useJev: false, strict: true }))
  assert.deepEqual(
    f.prompts.filter((p) => p.kind === "review").map((p) => p.model),
    ["opus"],
  )
  assert.equal(
    f.prompts.some((p) => p.kind === "review-gate"),
    false,
    "no gate question asked",
  )
})

test("review.strictReviewer auto: the gate picks for a sensitive ticket on a non-risk path, never below Sonnet", async () => {
  const f = fakes("sr-auto", report([]))
  const db = open(":memory:")
  await withReview({ strictReviewer: "auto" }, () => rv.runReview(db, "ownerdev/tally", 7, { deps: f.deps, useJev: false, strict: true }))
  assert.deepEqual(
    f.prompts.filter((p) => p.kind === "review").map((p) => p.model),
    ["sonnet"],
    "Haiku's pick is floored to sonnet",
  )
  assert.equal((db.prepare("SELECT choice, by FROM reviews WHERE sha='sr-auto'").get() as { choice: string; by: string }).by, "jev-strict")
})

const preexisting = (n: number) => [...Array(n)].map((_, i) => finding({ severity: "preexisting", line: 3, path: `src/old${i}.ts`, problem: `old bug ${i}` }))
const backlog = (db: ReturnType<typeof open>) => db.prepare("SELECT project, title, status FROM tickets ORDER BY id").all()

test("review.preexistingToBacklog on: each preexisting finding becomes a backlog ticket of the project, at most 3 per PR", async () => {
  const db = open(":memory:")
  const f = fakes("pre-on", report(preexisting(5)))
  await withReview({ preexistingToBacklog: true }, () => rv.runReview(db, "ownerdev/tally", 7, { deps: f.deps, useJev: false }))
  assert.deepEqual(
    backlog(db),
    [0, 1, 2].map((i) => ({ project: "tally", title: `Pre-existing bug: old bug ${i}`, status: "backlog" })),
  )
})

test("review.preexistingToBacklog off: the same review files nothing", async () => {
  const db = open(":memory:")
  const f = fakes("pre-off", report(preexisting(2)))
  await withReview({ preexistingToBacklog: false }, () => rv.runReview(db, "ownerdev/tally", 7, { deps: f.deps, useJev: false }))
  assert.deepEqual(backlog(db), [])
})

test("review.preexistingToBacklog: a review of the next head does not file the same finding twice", async () => {
  const db = open(":memory:")
  await withReview({ preexistingToBacklog: true }, async () => {
    for (const sha of ["pre-a", "pre-b"]) await rv.runReview(db, "ownerdev/tally", 7, { deps: fakes(sha, report(preexisting(1))).deps, useJev: false })
  })
  assert.equal(backlog(db).length, 1)
})

test("review.conflictRereview: the conflict plan says whether a merged PR is reviewed again before it lands", async () => {
  const db = open(":memory:")
  const rereview = (v: boolean) => withReview({ conflictRereview: v }, async () => (await planFor(db, "tally", undefined, undefined, "", null)).rereview)
  assert.equal(await rereview(true), true)
  assert.equal(await rereview(false), false)
})

test("review.conflictFreshBuilds: the plan carries the number of fresh builds allowed", async () => {
  const db = open(":memory:")
  const n = (v: number) => withReview({ conflictFreshBuilds: v }, async () => (await planFor(db, "tally", undefined, undefined, "", null)).freshBuilds)
  assert.equal(await n(0), 0)
  assert.equal(await n(5), 5)
})
