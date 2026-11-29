// Dobby resolves merge conflicts itself (src/conflicts.ts): add-only and lockfile conflicts mechanically, code through a resolve step,
// a judgement call to the owner. Offline: a temp git repo, the resolve step faked.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"

process.env.DOBBY_DIR = mkdtempSync(`${tmpdir()}/dobby-conflicts-`)
const C = await import("../src/conflicts.ts")
const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" })
const run = (cmd: string, args: string[], cwd?: string) => {
  const r = spawnSync(cmd, cmd === "git" ? ["-c", "user.name=t", "-c", "user.email=t@t", ...args] : args, { cwd, encoding: "utf8" })
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` }
}

/** A repo where `work` and origin/main both changed the given files from the same base. */
function repo(files: Record<string, [string, string, string]>) {
  const d = mkdtempSync(`${tmpdir()}/dobby-cf-`)
  g(d, "init", "-q", "-b", "main")
  const put = (i: 0 | 1 | 2) => {
    for (const [f, v] of Object.entries(files)) (mkdirSync(dirname(`${d}/${f}`), { recursive: true }), writeFileSync(`${d}/${f}`, v[i]))
    g(d, "add", ".")
    g(d, "commit", "-qm", String(i))
  }
  put(0)
  g(d, "checkout", "-qb", "work")
  put(1)
  g(d, "checkout", "-q", "main")
  put(2)
  g(d, "update-ref", "refs/remotes/origin/main", "main")
  g(d, "checkout", "-q", "work")
  return d
}

test("unionAdds: both sides only added lines = both kept; a changed line = null", () => {
  assert.equal(C.unionAdds("a\n<<<<<<< HEAD\nmine\n||||||| base\n=======\ntheirs\n>>>>>>> origin/main\nz"), "a\ntheirs\nmine\nz")
  assert.equal(C.unionAdds("<<<<<<< HEAD\nmine\n||||||| base\nold\n=======\ntheirs\n>>>>>>> origin/main"), null)
  assert.equal(C.unionAdds("<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> origin/main"), null, "no ancestor part: cannot tell")
})

test("mergeBase: an append-only doc and a lockfile merge with no resolve step; the merge is committed", async () => {
  const d = repo({ "NOTES.md": ["# log\n", "# log\n- branch row\n", "# log\n- main row\n"], "package-lock.json": ['{"v":0}\n', '{"v":1}\n', '{"v":2}\n'] })
  const m = await C.mergeBase(run, d, "main", {
    resolve: async () => {
      throw new Error("no resolve step for mechanical conflicts")
    },
  })
  assert.equal(m.ok, true)
  assert.equal(readFileSync(`${d}/NOTES.md`, "utf8"), "# log\n- main row\n- branch row\n")
  assert.equal(readFileSync(`${d}/package-lock.json`, "utf8"), '{"v":2}\n') // base's; the install regenerates it
  assert.equal(g(d, "rev-parse", "-q", "--verify", "MERGE_HEAD").status, 1, "merge finished")
  assert.equal(g(d, "merge-base", "--is-ancestor", "origin/main", "HEAD").status, 0)
})

test("mergeBase: a code conflict goes to the resolve step; a JUDGEMENT answer aborts with the details; askPaths never auto-merge", async () => {
  const code: Record<string, [string, string, string]> = { "src/total.ts": ["export const total = 1\n", "export const total = 2\n", "export const total = 3\n"] }
  const d1 = repo(code)
  const ok = await C.mergeBase(run, d1, "main", {
    resolve: async (wt, files) => {
      writeFileSync(`${wt}/${files[0]}`, "export const total = 5\n")
      return { ok: true, text: "RESOLVED" }
    },
  })
  assert.deepEqual([ok.ok, ok.ok && ok.ai], [true, true])
  assert.equal(readFileSync(`${d1}/src/total.ts`, "utf8"), "export const total = 5\n")

  const d2 = repo(code)
  const call = await C.mergeBase(run, d2, "main", {
    resolve: async () => ({ ok: true, text: 'thinking\nJUDGEMENT: {"file": "src/total.ts", "main": "3", "branch": "2", "options": ["keep 2", "keep 3"], "recommend": "keep 3"}' }),
  })
  assert.equal(call.ok, false)
  assert.equal(!call.ok && call.judgement?.recommend, "keep 3")
  assert.match(C.judgementText(!call.ok ? call.judgement! : { file: "" }, "main", "work"), /src\/total\.ts conflicts with main[\s\S]*Options: 1\) keep 2  2\) keep 3[\s\S]*Dobby recommends: keep 3/)
  assert.equal(g(d2, "rev-parse", "-q", "--verify", "MERGE_HEAD").status, 1, "aborted: the worktree is clean again")

  const d3 = repo({ "src/auth/session.ts": ["a\n", "b\n", "c\n"] })
  const asked = await C.mergeBase(
    run,
    d3,
    "main",
    C.conflictPlan({ conflictResolve: "auto", conflictAskPaths: ["auth"] }, async () => {
      throw new Error("must not run")
    }),
  )
  assert.equal(!asked.ok && asked.judgement?.file, "src/auth/session.ts")
})

test("conflictPlan: off = nothing on its own; mechanical = no resolve step", () => {
  const r: import("../src/conflicts.ts").Resolver = async () => ({ ok: true, text: "" })
  assert.equal(C.conflictPlan({ conflictResolve: "off", conflictAskPaths: [] }, r).mechanical, false)
  assert.equal(C.conflictPlan({ conflictResolve: "mechanical", conflictAskPaths: [] }, r).resolve, undefined)
  assert.equal(C.conflictPlan({ conflictResolve: "auto", conflictAskPaths: [] }, r).resolve, r)
})

test("freshRestart: never with an open PR, a fix ticket, a second clash or too many builds", () => {
  const base = { onto: false, restarted: false, openPr: false, builds: 1, max: 2 }
  assert.equal(C.freshRestart(base), true)
  assert.equal(C.freshRestart({ ...base, openPr: true }), false, "a PR exists: no cancel-and-rebuild")
  assert.equal(C.freshRestart({ ...base, onto: true }), false)
  assert.equal(C.freshRestart({ ...base, restarted: true }), false)
  assert.equal(C.freshRestart({ ...base, builds: 2 }), false, "N builds used: needs you, not ready")
  assert.equal(C.freshRestart({ ...base, max: 0 }), false, "0 = always ask")
})
