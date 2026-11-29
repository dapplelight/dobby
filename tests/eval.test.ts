// dobby eval: 3 fixture tickets from a throwaway git repo replayed by two fake models; the report has pass rate and cost. Offline, no Claude.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

process.env.DOBBY_DIR = mkdtempSync(`${tmpdir()}/dobby-eval-`)
const { open } = await import("../src/db.ts")
const E = await import("../src/eval.ts")

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim()

function fixture() {
  const root = mkdtempSync(`${tmpdir()}/dobby-eval-repo-`),
    repo = `${root}/app`
  mkdirSync(repo)
  git(repo, "init", "-q", "-b", "main")
  writeFileSync(`${repo}/seed.txt`, "seed\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "seed")
  const db = open(":memory:")
  const bases: Record<number, string> = {}
  for (const id of [1, 2, 3]) {
    // a squash merge per ticket: "Title (#<pr>)"
    bases[id] = git(repo, "rev-parse", "HEAD")
    writeFileSync(`${repo}/t${id}.txt`, `ticket ${id}\n`)
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", `Ticket ${id} (#${id + 10})`)
    db.prepare("INSERT INTO tickets (id,project,title,done_when,status,note,created_at,updated_at) VALUES (?,?,?,?, 'shipped', ?,'2026-11-01','2026-11-01')").run(
      id,
      "app",
      `Ticket ${id}`,
      `t${id}.txt exists`,
      `https://github.com/o/app/pull/${id + 10}`,
    )
  }
  // no PR link in its note, and a fix push onto a PR: neither can be replayed
  db.prepare("INSERT INTO tickets (id,project,title,status,note,created_at,updated_at) VALUES (4,'app','Done by hand','shipped','Marked done by owner','2026-11-01','2026-11-01')").run()
  db.prepare(
    "INSERT INTO tickets (id,project,title,status,note,onto,created_at,updated_at) VALUES (5,'app','Fix round','shipped','https://github.com/o/app/pull/11','dobby/1','2026-11-01','2026-11-01')",
  ).run()
  return { root, repo, db, bases, projects: { app: { repo, base: "main" } } }
}

/** Real worktrees, a fake builder: "good" writes the file the ticket names, "bad" writes the wrong one (verify passes, the tester refuses). Costs differ per model. */
function fakeDeps(repo: string, root: string): import("../src/eval.ts").Deps {
  return {
    worktree: (c, tag) => {
      const wt = `${root}/wt-${c.id}-${tag}`
      git(repo, "worktree", "add", "--detach", wt, c.base)
      return wt
    },
    remove: (_c, wt) => {
      git(repo, "worktree", "remove", "--force", wt)
    },
    build: async (c, wt, model) => {
      writeFileSync(`${wt}/${model === "good" ? `t${c.id}` : "oops"}.txt`, "x\n")
      return { ok: true, cost: model === "good" ? 0.5 : 0.1, summary: "did it" }
    },
    verify: async (c) => ({ ok: c.id !== 3, out: c.id === 3 ? "1 failing\nexpected true" : "ok" }), // ticket 3's verify fails for everyone
    check: async (c, wt) => {
      const has = existsSync(`${wt}/t${c.id}.txt`)
      return { pass: has, reason: has ? "" : "t file missing", cost: 0.05 }
    },
  }
}

test("shippedCases: newest first, base is the parent of the PR's merge commit, unreplayable tickets are listed", () => {
  const f = fixture()
  const { cases, skipped } = E.shippedCases(f.db, f.projects, 20)
  assert.deepEqual(
    cases.map((c) => [c.id, c.base]),
    [
      [3, f.bases[3]],
      [2, f.bases[2]],
      [1, f.bases[1]],
    ],
  )
  assert.deepEqual(skipped, ["#4: no PR link in its note"])
  assert.deepEqual(
    E.shippedCases(f.db, f.projects, 2).cases.map((c) => c.id),
    [3, 2],
  ) // --n
  assert.equal(E.shippedCases(f.db, f.projects, 20, "other").cases.length, 0) // --project
})

test("evalRun + scoreboard: pass rate (verify and done rule), cost and time per model, saved; nothing left behind", async () => {
  const f = fixture()
  const { cases } = E.shippedCases(f.db, f.projects, 20)
  const out = await E.evalRun(cases, ["good", "bad"], fakeDeps(f.repo, f.root))
  assert.equal(out.length, 6)
  const rows = Object.fromEntries(E.scoreboard(out).map((r) => [r.model, r]))
  assert.deepEqual([rows.good.runs, rows.good.verify, rows.good.done, rows.good.pass], [3, 2, 2, 2]) // ticket 3 fails verify
  assert.deepEqual([rows.bad.runs, rows.bad.verify, rows.bad.done, rows.bad.pass], [3, 2, 0, 0]) // verify passes, tester refuses
  assert.ok(Math.abs(rows.good.cost - 1.6) < 1e-9, String(rows.good.cost)) // 3 builds at 0.5, 2 tests at 0.05
  assert.ok(Math.abs(rows.bad.cost - 0.4) < 1e-9, String(rows.bad.cost))
  assert.equal(out.find((o) => o.id === 3 && o.model === "good")!.note, "verify failed: expected true")
  const report = E.text(E.scoreboard(out), ["#4: no PR link in its note"])
  assert.match(report, /good\s+3\s+67%\s+67%\s+67%\s+\$1\.60/)
  assert.match(report, /bad\s+3\s+67%\s+0%\s+0%\s+\$0\.40/)
  assert.ok(report.indexOf("good") < report.indexOf("bad")) // best pass rate first
  const file = E.save(`${f.root}/eval`, out, ["#4: no PR link in its note"], new Date("2026-11-15T10:00:00Z"))
  assert.equal(JSON.parse(readFileSync(file, "utf8")).rows.length, 2)
  assert.deepEqual(readdirSync(`${f.root}/eval`).sort(), ["2026-11-15T10-00-00-000Z.json", "2026-11-15T10-00-00-000Z.txt"])
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1) // every throwaway worktree is gone
  assert.equal(git(f.repo, "branch", "--list").replace(/[* ]/g, ""), "main") // detached: no branch, nothing to push
})

test("evalRun: a run cut short keeps the outcomes already finished and still removes its worktree", async () => {
  const f = fixture()
  const { cases } = E.shippedCases(f.db, f.projects, 20)
  const d = fakeDeps(f.repo, f.root)
  let n = 0
  const out: import("../src/eval.ts").Outcome[] = []
  await assert.rejects(
    E.evalRun(
      cases,
      ["good"],
      {
        ...d,
        build: async (c, wt, m) => {
          if (++n === 2) throw new Error("Claude is out of usage")
          return d.build(c, wt, m)
        },
      },
      out,
    ),
    /out of usage/,
  )
  assert.equal(out.length, 2) // the finished one, and the one that was cut off
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1)
})

test("shippedCases: reads origin/<base> when the local base branch is behind", () => {
  const f = fixture()
  const clone = `${f.root}/clone`
  git(f.root, "clone", "-q", f.repo, clone) // the clone's local main stays put while origin/main moves on
  writeFileSync(`${f.repo}/t9.txt`, "9\n")
  git(f.repo, "add", "-A")
  git(f.repo, "commit", "-qm", "Ticket 9 (#19)")
  f.db
    .prepare(
      "INSERT INTO tickets (id,project,title,done_when,status,note,created_at,updated_at) VALUES (9,'app','Ticket 9','x','shipped','https://github.com/o/app/pull/19','2026-11-02','2026-11-02')",
    )
    .run()
  const { cases } = E.shippedCases(f.db, { app: { repo: clone, base: "main" } }, 20) // fetches origin main first
  assert.equal(cases[0].id, 9)
  assert.equal(cases[0].base, git(f.repo, "rev-parse", "main~1"))
})

test("realDeps.worktree: a leftover from a killed run does not block the next one", async () => {
  const f = fixture()
  const { cases } = E.shippedCases(f.db, f.projects, 1)
  const d = await E.realDeps(f.db, f.projects as never, `${f.root}/wts`)
  const wt = d.worktree(cases[0], "0")
  writeFileSync(`${wt}/junk.txt`, "x\n") // never removed: the process was killed
  const again = d.worktree(cases[0], "0")
  assert.equal(again, wt)
  assert.ok(!existsSync(`${again}/junk.txt`))
  d.remove(cases[0], again)
})

test("evalRun: before() ends the run and record() sees every outcome", async () => {
  const f = fixture()
  const { cases } = E.shippedCases(f.db, f.projects, 20)
  const seen: number[] = []
  let calls = 0
  const out: import("../src/eval.ts").Outcome[] = []
  await assert.rejects(
    E.evalRun(cases, ["good"], fakeDeps(f.repo, f.root), out, {
      before: () => {
        if (++calls === 3) throw new Error("eval stopped: cap")
      },
      record: (o) => seen.push(o.id),
    }),
    /eval stopped/,
  )
  assert.equal(out.length, 2)
  assert.deepEqual(seen, [3, 2])
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1)
})
