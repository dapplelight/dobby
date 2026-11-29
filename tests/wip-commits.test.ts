// builders.wipCommitMinutes: a killed build leaves a WIP commit, the next build resumes from it, the PR has none. Real local git, no GitHub.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-wip-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.DOBBY_BUILDER_SANDBOX = "off"
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects`, { recursive: true })
const { run } = await import("../src/graphs/review.ts")
const { setupWorktree, wipCommit, resumeNote, squashWip } = await import("../src/graphs/ticket.ts")
const { config } = await import("../src/config.ts")

const g = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim()
const subjects = (cwd: string, range: string) => g(cwd, "log", "--format=%s", range).split("\n").filter(Boolean)

test("a killed build leaves a WIP commit, the next build resumes from it, and the squashed branch has no WIP commits", async () => {
  assert.equal(config().builders?.wipCommitMinutes ?? 10, 10) // default: on, every 10 minutes
  const root = mkdtempSync(`${tmpdir()}/dobby-wip-repo-`)
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  writeFileSync(`${repo}/a.txt`, "base\n")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "base")
  g(repo, "push", "-q", "origin", "HEAD:main")
  const x = { repo, base: "main", install: "true", branch: "dobby/7", wt: `${root}/wt`, fresh: true }

  // first build: the builder edits a tracked file and adds a new one, then the machine goes off
  assert.equal(await setupWorktree(run, x), "")
  writeFileSync(`${x.wt}/a.txt`, "edited\n")
  writeFileSync(`${x.wt}/b.txt`, "new\n")
  assert.equal(await wipCommit(x.wt, "main", 7, "I changed a.txt and added b.txt; next: the tests"), true)
  assert.equal(await wipCommit(x.wt, "main", 7), false) // nothing new: no empty commit
  writeFileSync(`${x.wt}/c.txt`, "lost\n") // after the last save: gone with the crash
  assert.deepEqual(subjects(x.wt, "origin/main..HEAD"), ["dobby: work in progress (#7)"])

  // next build: a new worktree on the saved branch starts from the WIP commit
  assert.equal(await setupWorktree(run, { ...x, fresh: false }), "")
  assert.equal(readFileSync(`${x.wt}/a.txt`, "utf8"), "edited\n")
  assert.equal(readFileSync(`${x.wt}/b.txt`, "utf8"), "new\n")
  const note = await resumeNote(x.wt, "main")
  assert.match(note, /cut short/)
  assert.match(note, /a\.txt/)
  assert.match(note, /b\.txt/)
  assert.match(note, /next: the tests/)

  // it finishes with a real commit; before the PR everything becomes one commit with the same tree
  writeFileSync(`${x.wt}/d.txt`, "done\n")
  g(x.wt, "add", ".")
  g(x.wt, "commit", "-qm", "add d")
  const tree = g(x.wt, "rev-parse", "HEAD^{tree}")
  const from = g(x.wt, "merge-base", "origin/main", "HEAD")
  assert.equal(await squashWip(x.wt, from, 7, "Add things"), 1)
  assert.deepEqual(subjects(x.wt, "origin/main..HEAD"), ["dobby #7: Add things"])
  assert.match(g(x.wt, "log", "-1", "--format=%b"), /- add d/)
  assert.equal(g(x.wt, "rev-parse", "HEAD^{tree}"), tree)
  assert.equal(await squashWip(x.wt, from, 7, "Add things"), 0) // nothing left to squash
  assert.equal(await resumeNote(x.wt, "main"), "") // and no resume note without a WIP commit

  // a fix round whose branch caught up with base: the squash keeps the merge, so origin/main stays an ancestor of the PR head
  g(repo, "checkout", "-q", "-b", "side", "origin/main")
  writeFileSync(`${repo}/m.txt`, "m\n")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "base moves on")
  g(repo, "push", "-q", "origin", "HEAD:main")
  g(x.wt, "fetch", "-q", "origin")
  g(x.wt, "merge", "-q", "--no-edit", "origin/main")
  writeFileSync(`${x.wt}/e.txt`, "wip\n")
  assert.equal(await wipCommit(x.wt, "main", 7), true)
  const merged = g(x.wt, "rev-parse", "HEAD^{tree}")
  assert.equal(await squashWip(x.wt, from, 7, "Add things"), 1)
  assert.equal(g(x.wt, "rev-parse", "HEAD^{tree}"), merged)
  assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", "origin/main", "HEAD"], { cwd: x.wt }).status, 0)
  assert.deepEqual(subjects(x.wt, "origin/main..HEAD"), ["dobby #7: Add things"]) // one commit; its second parent is origin/main
})

test("a WIP commit made before the catch-up merge is squashed too, and origin/base stays an ancestor", async () => {
  const root = mkdtempSync(`${tmpdir()}/dobby-wip-repo-`)
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  writeFileSync(`${repo}/a.txt`, "base\n")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "base")
  g(repo, "push", "-q", "origin", "HEAD:main")
  const from = g(repo, "rev-parse", "HEAD")
  g(repo, "checkout", "-q", "-b", "dobby/8")
  writeFileSync(`${repo}/w.txt`, "wip\n")
  assert.equal(await wipCommit(repo, "main", 8, "step end"), true) // build 1's save
  g(repo, "checkout", "-q", "main")
  writeFileSync(`${repo}/m.txt`, "m\n")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "base moves on")
  g(repo, "push", "-q", "origin", "HEAD:main")
  g(repo, "checkout", "-q", "dobby/8")
  g(repo, "fetch", "-q", "origin")
  g(repo, "merge", "-q", "--no-edit", "origin/main") // build 2's catchUpBase
  writeFileSync(`${repo}/r.txt`, "real\n")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "add r")
  const tree = g(repo, "rev-parse", "HEAD^{tree}")
  assert.equal(await squashWip(repo, from, 8, "Add things"), 1)
  assert.equal(g(repo, "rev-parse", "HEAD^{tree}"), tree)
  assert.deepEqual(subjects(repo, "origin/main..HEAD"), ["dobby #8: Add things"]) // no WIP commit left in the PR
  assert.match(g(repo, "log", "-1", "--format=%b"), /- add r/)
  assert.doesNotMatch(g(repo, "log", "-1", "--format=%b"), /base moves on/) // base's commits are not listed as the ticket's
  assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", "origin/main", "HEAD"], { cwd: repo }).status, 0)
})
