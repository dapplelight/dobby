// Merge gate (#2310): never merge a head the reviewer did not pass. gh is stubbed, git is real, GitHub is never touched.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-mergegate-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
const { open } = await import("../src/db.ts")
const { run } = await import("../src/graphs/review.ts")
const { config, setConfig } = await import("../src/config.ts")
const { landPr, rebaseAndPush } = await import("../src/merge.ts")
const { mergedOnFail, mergedOnFailLine } = await import("../src/verify-board.ts")

const REPO = "o/tally"
const stub =
  (calls: string[], merges: string[] = []) =>
  (cmd: string, args: string[]) => {
    const a = args.join(" ")
    calls.push(a)
    if (a.includes("pr checks")) return { ok: true, out: "[]" }
    if (a.includes("pr merge")) {
      merges.push(a.split(" ").pop()!)
      return { ok: true, out: "" }
    }
    if (a.includes("pr view")) return { ok: true, out: merges.length ? "MERGED" : "OPEN" }
    if (a.includes("compare/")) return { ok: true, out: "2" } // the head is behind main
    return { ok: true, out: "" }
  }
const review = (db: any, sha: string, verdict: string) => db.prepare("INSERT OR REPLACE INTO reviews (repo,pr,sha,verdict,at) VALUES (?,7,?,?,?)").run(REPO, sha, verdict, new Date().toISOString())
const base = { repo: REPO, pr: 7, merge: ["pr", "merge", "7"], sleep: () => {} }

test("a head whose finished review is fail is never merged; an accepted one is", async () => {
  const db = open(":memory:")
  review(db, "rev1", "fail")
  const merges: string[] = []
  const no = await landPr(stub([], merges), { ...base, sha: "rev1", db, rebase: () => assert.fail("no rebase") })
  assert.equal(no.ok, false)
  assert.match(no.out, /review failed on head rev1; not merging/)
  assert.deepEqual(merges, [])
  review(db, "rev1", "accepted") // Accept anyway rewrites the fail row
  assert.equal((await landPr(stub([], merges), { ...base, sha: "rev1", db, rebase: () => assert.fail("no rebase") })).ok, true)
  assert.deepEqual(merges, ["rev1"])
})

test("456: the old head passed, the rebase changed the head, the new head's review fails: no merge", async () => {
  const db = open(":memory:")
  review(db, "e3a32be", "pass")
  const merges: string[] = []
  const asked: string[] = []
  const out = await landPr(stub([], merges), {
    ...base,
    sha: "e3a32be",
    base: "main",
    db,
    rebase: () => ({ ok: true, out: "", sha: "6976bf1", changed: true }),
    reviewHead: (sha) => (asked.push(sha), review(db, sha, "fail"), { ok: false, out: "fail (opus)" }),
  })
  assert.deepEqual([out.ok, asked, merges], [false, ["6976bf1"], []])
  assert.match(out.out, /rebased head 6976bf1 was reviewed and did not pass/)
})

test("a rebase that changed the head merges only after the new head's review passes, and merges that head", async () => {
  const db = open(":memory:")
  const merges: string[] = []
  const out = await landPr(stub([], merges), {
    ...base,
    sha: "rev1",
    base: "main",
    db,
    rebase: () => ({ ok: true, out: "", sha: "rev2", changed: true }),
    reviewHead: (sha) => (review(db, sha, "pass"), { ok: true, out: "pass" }),
  })
  assert.equal(out.ok, true)
  assert.deepEqual(merges, ["rev2"])
})

test("a clean rebase (empty range-diff) merges as before, with no review of the new head", async () => {
  const merges: string[] = []
  const out = await landPr(stub([], merges), {
    ...base,
    sha: "rev1",
    base: "main",
    db: open(":memory:"),
    rebase: () => ({ ok: true, out: "", sha: "rev2", changed: false }),
    reviewHead: () => assert.fail("no review of a clean rebase"),
  })
  assert.deepEqual([out.ok, merges], [true, ["rev2"]])
})

test("a changed head with no way to review it here is left open as transient (the sweep reviews it); merge.reviewNewHead false merges as before", async () => {
  const merges: string[] = []
  const rebase = () => ({ ok: true, out: "", sha: "rev2", changed: true })
  const held = await landPr(stub([], merges), { ...base, sha: "rev1", base: "main", rebase })
  assert.deepEqual([held.ok, held.transient, merges], [false, true, []])
  const before = config()
  setConfig({ ...before, merge: { ...before.merge, reviewNewHead: false } })
  try {
    assert.equal((await landPr(stub([], merges), { ...base, sha: "rev1", base: "main", rebase })).ok, true)
  } finally {
    setConfig(before)
  }
  assert.deepEqual(merges, ["rev2"])
})

test("rebaseAndPush: a rebase onto an unrelated base commit is unchanged; one that shifts the PR's context, or a base merge, is changed", async () => {
  const root = mkdtempSync(`${tmpdir()}/dobby-mergegate-git-`)
  const g = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" })
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  const commit = (f: string, text: string) => {
    writeFileSync(`${repo}/${f}`, text)
    g(repo, "add", ".")
    g(repo, "commit", "-qm", `edit ${f}`)
  }
  const lines = (n: number, set: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => set[i + 1] ?? `line${i + 1}`).join("\n") + "\n"
  commit("a.txt", lines(20))
  commit("other.txt", "x\n")
  g(repo, "push", "-q", "origin", "HEAD:main")
  const branch = (name: string, text: string) => {
    g(repo, "checkout", "-qb", name, "main")
    commit("a.txt", text)
    g(repo, "push", "-qu", "origin", name)
    g(repo, "checkout", "-q", "main")
  }
  branch("dobby/1", lines(20, { 10: "mine" }))
  branch("dobby/2", lines(20, { 10: "mine" }))
  commit("other.txt", "y\n")
  g(repo, "push", "-q", "origin", "main") // main moved on a file the PRs do not touch
  const rb = (b: string, w: string) => rebaseAndPush(run, repo, `${root}/${w}`, b, "main", () => ({ ok: true, out: "" }))
  const clean = await rb("dobby/1", "wt1")
  assert.deepEqual([clean.ok, clean.changed], [true, false])
  commit("a.txt", lines(20, { 8: "main edit in its context" }))
  g(repo, "push", "-q", "origin", "main") // main edits a line inside the PR patch's context
  const shifted = await rb("dobby/2", "wt2")
  assert.deepEqual([shifted.ok, shifted.changed], [true, true])
})

test("the board lists shipped PRs whose last review failed, and `show`-style helper agrees", () => {
  const db = open(":memory:")
  const NOW = Date.parse("2026-11-24T00:00:00Z"),
    at = new Date(NOW - 86_400_000).toISOString()
  const ship = (pr: number) =>
    db.prepare("INSERT INTO tickets (project,title,status,size,note,created_at,updated_at) VALUES ('tally','t','shipped','S',?,?,?)").run(`https://github.com/${REPO}/pull/${pr}`, at, at)
  const rv = (pr: number, sha: string, verdict: string, t: string) => db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES (?,?,?,?,?)").run(REPO, pr, sha, verdict, t)
  ship(1)
  rv(1, "a", "pass", at)
  rv(1, "b", "fail", new Date(NOW - 3_600_000).toISOString()) // 456's shape: passed, then the merged head's review failed
  ship(2)
  rv(2, "a", "fail", at)
  rv(2, "b", "pass", new Date(NOW - 3_600_000).toISOString()) // fixed, passed
  ship(3)
  rv(3, "a", "accepted", at) // owner accepted
  assert.deepEqual(
    mergedOnFail(db, 7, NOW).map((x) => `${x.repo}#${x.pr}`),
    [`${REPO}#1`],
  )
  assert.equal(mergedOnFailLine(db, 7, NOW), "1 pull request merged in the last 7 days although the last review failed: t (tally PR 1).")
  assert.equal(mergedOnFailLine(open(":memory:"), 7, NOW), "No pull request merged with a failed review in the last 7 days.")
})
