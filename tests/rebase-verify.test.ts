// #2140: verify runs on the branch rebased onto the latest base. Offline: a throwaway git repo, injected runner.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-rebase-verify-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { MISSING_SCRIPT, rebaseOntoBase } = await import("../src/graphs/ticket.ts")
const { rebaseFirst } = await import("../src/lib.ts")
const { run } = await import("../src/graphs/review.ts")

const g = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" })
function fixture() {
  const repo = mkdtempSync(`${tmpdir()}/dobby-rv-`)
  g(repo, "init", "-q", "-b", "main")
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  const commit = (f: string, text: string) => {
    writeFileSync(`${repo}/${f}`, text)
    g(repo, "add", ".")
    g(repo, "commit", "-qm", `${f}: ${text}`)
  }
  const toOrigin = () => g(repo, "update-ref", "refs/remotes/origin/main", "main")
  commit("a.txt", "base\n")
  toOrigin()
  g(repo, "checkout", "-qb", "work")
  return { repo, commit, toOrigin }
}
const verify = (repo: string) => spawnSync("sh", ["verify.sh"], { cwd: repo, encoding: "utf8" })

test("a branch made before a new verify script fails on it, then passes after the rebase", () => {
  const { repo, commit, toOrigin } = fixture()
  commit("mine.txt", "work\n")
  g(repo, "checkout", "-q", "main")
  commit("verify.sh", "exit 0\n")
  toOrigin()
  g(repo, "checkout", "-q", "work")
  const before = verify(repo)
  assert.notEqual(before.status, 0)
  assert.match(before.stderr, MISSING_SCRIPT, "the failure reads as a missing script")
  assert.deepEqual(rebaseOntoBase(run, repo, "main"), [])
  assert.equal(verify(repo).status, 0, "verify passes on the rebased branch")
  assert.equal(g(repo, "rev-list", "--merges", "-1", "origin/main..HEAD").stdout.trim(), "", "a rebase, not a merge commit")
  assert.equal(g(repo, "log", "--format=%s", "origin/main..HEAD").stdout.trim(), "mine.txt: work", "the branch's own commit sits on top")
})

test("a conflicting rebase returns the files and leaves the branch untouched (the conflict path)", () => {
  const { repo, commit, toOrigin } = fixture()
  commit("a.txt", "mine\n")
  g(repo, "checkout", "-q", "main")
  commit("a.txt", "theirs\n")
  toOrigin()
  g(repo, "checkout", "-q", "work")
  const head = g(repo, "rev-parse", "HEAD").stdout.trim()
  assert.deepEqual(rebaseOntoBase(run, repo, "main"), ["a.txt"])
  assert.equal(g(repo, "rev-parse", "HEAD").stdout.trim(), head)
  assert.notEqual(g(repo, "rev-parse", "-q", "--verify", "MERGE_HEAD").status, 0, "no merge left open")
  assert.equal(g(repo, "status", "--porcelain").stdout, "")
})

test("a branch with a merge commit is merged, not replayed; an up-to-date branch is left alone", () => {
  const { repo, commit, toOrigin } = fixture()
  commit("mine.txt", "work\n")
  g(repo, "checkout", "-q", "main")
  commit("b.txt", "one\n")
  toOrigin()
  g(repo, "checkout", "-q", "work")
  g(repo, "merge", "-q", "--no-edit", "origin/main")
  g(repo, "checkout", "-q", "main")
  commit("c.txt", "two\n")
  toOrigin()
  g(repo, "checkout", "-q", "work")
  assert.deepEqual(rebaseOntoBase(run, repo, "main"), [])
  assert.equal(g(repo, "merge-base", "--is-ancestor", "origin/main", "HEAD").status, 0)
  const head = g(repo, "rev-parse", "HEAD").stdout.trim()
  assert.deepEqual(rebaseOntoBase(run, repo, "main"), [])
  assert.equal(g(repo, "rev-parse", "HEAD").stdout.trim(), head, "nothing to do")
})

test("verify.rebaseFirst defaults to true; a project's value wins", () => {
  assert.equal(rebaseFirst(), true)
  assert.equal(rebaseFirst({}), true)
  assert.equal(rebaseFirst({ rebaseFirst: false }), false)
})
