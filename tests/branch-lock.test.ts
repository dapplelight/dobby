// Branch lock: a ticket waits while another running ticket holds the same PR branch; ship rebases onto the remote branch when it moved. Offline: real local git.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-branch-lock-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.DOBBY_PROJECTS = `${dir}/projects`
mkdirSync(`${dir}/projects`)
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const L = await import("../src/lib.ts")
const { rebaseOntoRemote } = await import("../src/graphs/ticket.ts")

const add = (db: any, project: string, status: string, o: { onto?: string; branch?: string } = {}) =>
  Number(
    db
      .prepare("INSERT INTO tickets (project,title,done_when,status,onto,branch,created_at,updated_at) VALUES (?,?,?,?,?,?,datetime('now'),datetime('now'))")
      .run(project, "t", "", status, o.onto ?? null, o.branch ?? null).lastInsertRowid,
  )

test("a fix or conflict ticket waits while another run holds the same PR branch", () => {
  const db = open(":memory:")
  const owner = add(db, "alpha", "running") // ticket 1, branch dobby/1
  const fix = add(db, "alpha", "ready", { onto: "dobby/1" })
  const free = add(db, "alpha", "ready", { onto: "dobby/99" })
  const other = add(db, "beta", "ready", { onto: "dobby/1" })
  assert.match(L.branchWhy(db, L.getTicket(db, fix)!), new RegExp(`#${owner} .*dobby/1`))
  assert.equal(L.branchWhy(db, L.getTicket(db, free)!), "")
  assert.equal(L.branchWhy(db, L.getTicket(db, other)!), "", "another project's branch is a different branch")
  assert.ok([free, other].includes(L.nextTicket(db)!.id), "the held ticket is passed over, a free one is taken")
  db.prepare("UPDATE tickets SET status='shipped' WHERE id=?").run(owner)
  assert.equal(L.nextTicket(db)!.id, fix, "once the holder finishes it starts")
  // the other way round: the owner's merge-conflict re-run waits for a running fix onto its branch
  db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(fix)
  db.prepare("UPDATE tickets SET status='ready' WHERE id=?").run(owner)
  assert.match(L.branchWhy(db, L.getTicket(db, owner)!), new RegExp(`#${fix} `))
  setConfig({ ...config(), builders: { waitOnBranch: false } })
  try {
    assert.equal(L.branchWhy(db, L.getTicket(db, owner)!), "", "builders.waitOnBranch false")
  } finally {
    setConfig(undefined)
  }
})

const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" })
const sh = (cmd: string, cwd: string) => {
  const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8" })
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` }
}

test("ship: origin's branch moved, our commits are rebased onto it; a conflict or failed verify leaves the branch as built", async () => {
  g(dir, "init", "-q", "--bare", "-b", "main", "o.git")
  g(dir, "clone", "-q", `${dir}/o.git`, `${dir}/r`)
  const repo = `${dir}/r`
  const commit = (f: string, t: string) => {
    writeFileSync(`${repo}/${f}`, t)
    g(repo, "add", f)
    g(repo, "commit", "-qm", t)
  }
  commit("a.txt", "base\n")
  g(repo, "push", "-q", "origin", "HEAD:main")
  const mk = (name: string) => {
    g(repo, "checkout", "-qb", name, "main")
    g(repo, "push", "-q", "origin", `${name}:${name}`)
    g(repo, "checkout", "-q", "main")
  }
  const theirs = (name: string, f: string, t: string) => {
    // another run pushes a commit to origin/<name>
    g(repo, "checkout", "-q", name)
    const keep = g(repo, "rev-parse", "HEAD").stdout.trim()
    commit(f, t)
    g(repo, "push", "-q", "origin", `${name}:${name}`)
    g(repo, "reset", "-q", "--hard", keep)
    g(repo, "checkout", "-q", "main")
  }
  const mine = (name: string, f: string, t: string) => {
    g(repo, "checkout", "-q", name)
    commit(f, t)
    g(repo, "checkout", "-q", "main")
  }
  const run = (name: string, ok = true) => rebaseOntoRemote({ sh, repo, wt: `${dir}/wt`, branch: name, verify: async () => ({ ok, out: "" }) })
  const rev = (ref: string) => g(repo, "rev-parse", ref).stdout.trim()

  mk("dobby/1")
  theirs("dobby/1", "theirs.txt", "t\n")
  mine("dobby/1", "mine.txt", "m\n")
  assert.equal(await run("dobby/1"), "")
  assert.equal(g(repo, "merge-base", "--is-ancestor", "origin/dobby/1", "dobby/1").status, 0, "origin's commit is under ours now")
  assert.equal(g(repo, "push", "origin", "dobby/1").status, 0, "so the push is a fast-forward")

  mk("dobby/2")
  theirs("dobby/2", "same.txt", "theirs\n")
  mine("dobby/2", "same.txt", "mine\n")
  const built2 = rev("dobby/2")
  assert.match(await run("dobby/2"), /does not rebase cleanly/)
  assert.equal(rev("dobby/2"), built2, "a conflict leaves the branch as built")

  mk("dobby/3")
  theirs("dobby/3", "theirs.txt", "t\n")
  mine("dobby/3", "mine.txt", "m\n")
  const built3 = rev("dobby/3")
  assert.match(await run("dobby/3", false), /failed verify/)
  assert.equal(rev("dobby/3"), built3, "a failed verify leaves the branch as built")

  mk("dobby/4")
  mine("dobby/4", "mine.txt", "m\n") // origin has not moved: nothing to do
  assert.equal(await run("dobby/4"), "")
  assert.equal(await run("dobby/none"), "", "not on origin: a plain push decides")
})
