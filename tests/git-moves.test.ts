// The git moves around a conflict ticket: startMerge, replayOnto, hasConflictMarker, conflictPrompt. Real git in throwaway repos with a bare origin, no network.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"

const root = mkdtempSync(join(tmpdir(), "dobby-gitmoves-"))
process.env.DOBBY_DIR = `${root}/data`
process.env.DOBBY_SECRETS = `${root}/none`
const { conflictPrompt, hasConflictMarker, replayOnto, startMerge } = await import("../src/graphs/ticket.ts")

const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"]
const git = (cwd: string, ...a: string[]) => {
  const p = spawnSync("git", [...ID, ...a], { cwd, encoding: "utf8" })
  return { ok: p.status === 0, out: `${p.stdout}${p.stderr}` }
}
const run = (cmd: string, args: string[], cwd?: string) => (cmd === "git" ? git(cwd ?? root, ...args) : { ok: false, out: "not git" })
const arun = async (cmd: string, args: string[], cwd?: string) => run(cmd, args, cwd)
let n = 0
const commit = (dir: string, file: string, text: string, msg = file) => {
  writeFileSync(join(dir, file), text)
  git(dir, "add", file)
  git(dir, "commit", "-qm", msg)
}
const head = (dir: string, ref = "HEAD") => git(dir, "rev-parse", ref).out.trim()

/** A bare origin with main (file a = "base") and a project clone of it, on main. */
function world() {
  const d = join(root, `w${++n}`),
    origin = join(d, "origin.git"),
    repo = join(d, "repo")
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin])
  spawnSync("git", ["clone", "-q", origin, repo])
  git(repo, "checkout", "-qb", "main")
  commit(repo, "a", "base\n")
  git(repo, "push", "-q", "origin", "main")
  const other = (name = "other") => {
    const o = join(d, name)
    spawnSync("git", ["clone", "-q", origin, o])
    return o
  } // a second person
  return { d, origin, repo, other }
}

test("hasConflictMarker: the line ship adds to the done rule is found; a ticket without it, or null, is not", () => {
  assert.equal(hasConflictMarker("Do the thing.\nMerge conflict with origin/main: resolve it"), true)
  assert.equal(hasConflictMarker("Do the thing."), false)
  assert.equal(hasConflictMarker(null), false)
  assert.equal(hasConflictMarker("Merge conflict with origin/main at the very start"), false, "ship always adds it after the original text, on its own line")
  assert.equal(hasConflictMarker("see\nMerge conflict with upstream"), false, "origin/ is required")
})

test("conflictPrompt: names the base three times and tells the builder it cannot fetch or push", () => {
  const p = conflictPrompt("develop")
  assert.match(p, /^\n\nMERGE-CONFLICT TICKET: Dobby fetched origin\/develop and merged what it could; you cannot fetch or push\./)
  assert.equal(p.match(/origin\/develop/g)?.length, 3)
  assert.match(p, /a merge, not a rebase\)\. Run the tests/)
  assert.doesNotMatch(p, /origin\/main/)
})

describe("git moves", { concurrency: true }, () => {
  test("startMerge: a clean merge is committed as a merge of origin/<base> and returns nothing", () => {
    const w = world()
    git(w.repo, "checkout", "-qb", "dobby/1")
    commit(w.repo, "mine", "x\n")
    const o = w.other()
    commit(o, "theirs", "y\n")
    git(o, "push", "-q", "origin", "main")
    assert.equal(startMerge(run, w.repo, "main"), "")
    assert.equal(git(w.repo, "log", "-1", "--format=%P").out.trim().split(" ").length, 2, "HEAD is a merge commit")
    assert.equal(existsSync(join(w.repo, "theirs")), true)
    assert.equal(existsSync(join(w.repo, "mine")), true)
  })

  test("startMerge: a conflicting merge is left in progress for the builder and returns nothing", () => {
    const w = world()
    git(w.repo, "checkout", "-qb", "dobby/1")
    commit(w.repo, "a", "mine\n")
    const o = w.other()
    commit(o, "a", "theirs\n")
    git(o, "push", "-q", "origin", "main")
    assert.equal(startMerge(run, w.repo, "main"), "")
    assert.equal(git(w.repo, "diff", "--name-only", "--diff-filter=U").out.trim(), "a", "a is unmerged")
    assert.match(readFileSync(join(w.repo, "a"), "utf8"), /^<<<<<<< /m)
    assert.equal(existsSync(join(w.repo, ".git", "MERGE_HEAD")), true)
  })

  test("startMerge: a fetch that fails says so; fetched = true does not fetch at all", () => {
    const w = world()
    git(w.repo, "remote", "set-url", "origin", join(w.d, "gone.git"))
    assert.match(startMerge(run, w.repo, "main"), /^git fetch origin main failed: /)
    const seen: string[][] = []
    const spy = (cmd: string, args: string[], cwd?: string) => (seen.push(args), run(cmd, args, cwd))
    git(w.repo, "checkout", "-qb", "dobby/1")
    assert.equal(startMerge(spy, w.repo, "main", true), "", "origin/main is already known locally: merging it changes nothing")
    assert.equal(
      seen.some((a) => a[0] === "fetch"),
      false,
    )
  })

  test("startMerge: a merge that cannot start and has no conflicts is reported, with the base named", () => {
    const w = world()
    git(w.repo, "checkout", "-qb", "dobby/1")
    assert.match(startMerge(run, w.repo, "nope", true), /^git merge origin\/nope failed: /)
  })

  /** A PR branch fix/x on origin with one commit; the builder's branch dobby/1 on top of it with its own commit (built in a throwaway worktree). */
  function builtOnPr() {
    const w = world()
    git(w.repo, "checkout", "-qb", "fix/x")
    commit(w.repo, "pr", "pr\n")
    git(w.repo, "push", "-q", "origin", "fix/x")
    git(w.repo, "checkout", "-q", "main")
    const from = head(w.repo, "fix/x")
    const wt = join(w.d, "build")
    git(w.repo, "worktree", "add", "-q", "-b", "dobby/1", wt, "fix/x")
    commit(wt, "mine", "mine\n")
    git(w.repo, "worktree", "remove", "--force", wt)
    return { ...w, from, built: head(w.repo, "dobby/1"), wt: join(w.d, "replay") }
  }
  const okVerify = async () => ({ ok: true, out: "" })

  test("replayOnto: someone pushed to the PR branch while we built: our commits are replayed on its new head and the lease sha is that head", async () => {
    const w = builtOnPr()
    const o = w.other()
    git(o, "checkout", "-q", "fix/x")
    commit(o, "theirs", "theirs\n")
    git(o, "push", "-q", "origin", "fix/x")
    const newHead = head(o)
    const r = await replayOnto({ run: arun, repo: w.repo, wt: w.wt, branch: "dobby/1", onto: "fix/x", from: w.from, verify: okVerify })
    assert.deepEqual(r, { ok: true, sha: newHead })
    assert.equal(head(w.repo, "dobby/1^"), newHead, "our one commit sits on their head")
    assert.equal(readFileSync(join(w.wt, "theirs"), "utf8"), "theirs\n")
    assert.equal(readFileSync(join(w.wt, "mine"), "utf8"), "mine\n")
  })

  test("replayOnto: commits that do not apply put the branch back exactly as built and say why", async () => {
    const w = builtOnPr()
    const o = w.other()
    git(o, "checkout", "-q", "fix/x")
    commit(o, "mine", "their version\n")
    git(o, "push", "-q", "origin", "fix/x") // same new file, other content
    const r = await replayOnto({ run: arun, repo: w.repo, wt: w.wt, branch: "dobby/1", onto: "fix/x", from: w.from, verify: okVerify })
    assert.deepEqual(r, { ok: false, why: "its commits do not apply cleanly on the new fix/x" })
    assert.equal(head(w.repo, "dobby/1"), w.built)
    assert.equal(existsSync(w.wt), false, "the worktree is removed")
  })

  test("replayOnto: a verify that fails after the replay puts the branch back and quotes the failing line", async () => {
    const w = builtOnPr()
    const o = w.other()
    git(o, "checkout", "-q", "fix/x")
    commit(o, "theirs", "theirs\n")
    git(o, "push", "-q", "origin", "fix/x")
    const r = await replayOnto({ run: arun, repo: w.repo, wt: w.wt, branch: "dobby/1", onto: "fix/x", from: w.from, verify: async () => ({ ok: false, out: "Error: 2 tests failed" }) })
    assert.equal(r.ok, false)
    assert.match((r as { why: string }).why, /^verify failed on the new fix\/x: .*2 tests failed/)
    assert.equal(head(w.repo, "dobby/1"), w.built)
  })

  test("replayOnto: a branch that is gone from origin is a plain refusal and touches nothing", async () => {
    const w = builtOnPr()
    const r = await replayOnto({ run: arun, repo: w.repo, wt: w.wt, branch: "dobby/1", onto: "deleted/branch", from: w.from, verify: okVerify })
    assert.deepEqual(r, { ok: false, why: "could not fetch deleted/branch" })
    assert.equal(head(w.repo, "dobby/1"), w.built)
  })
})
