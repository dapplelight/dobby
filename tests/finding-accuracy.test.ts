// Finding accuracy: hit rate per repo and category from what became of each finding; quiet categories; the scoreboard text. Offline, in-memory DB.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-accuracy-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const F = await import("../src/findings.ts")
const { resolve } = await import("../src/reviewer/settings.ts")

const NOW = Date.parse("2026-10-20T12:00:00Z")
const DAY = 86_400_000
const at = (ms: number) => new Date(ms).toISOString()
const add = (db: any, repo: string, kind: string, state: string, ageDays: number, n = 1) => {
  for (let i = 0; i < n; i++)
    db.prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,round,state,at) VALUES (?,1,?,?,?,'medium',?,'p',1,?,?)").run(
      repo,
      `s${Math.random()}`,
      "f.ts",
      i,
      kind,
      state,
      at(NOW - ageDays * DAY),
    )
}

test("accuracy: fixed, dismissed and old open (ignored) per repo and category; young open findings are undecided", () => {
  const db = open(":memory:")
  add(db, "acme/shop", "Naming and style", "fixed", 1, 1)
  add(db, "acme/shop", "Naming and style", "queued", 1, 1)
  add(db, "acme/shop", "Naming and style", "dismissed", 1, 2)
  add(db, "acme/shop", "Naming and style", "ruled", 1, 1)
  add(db, "acme/shop", "Naming and style", "open", 30, 5)
  add(db, "acme/shop", "Naming and style", "open", 2, 4)
  add(db, "acme/blog", "Naming and style", "fixed", 1, 4)
  const [shop, blog] = F.accuracy(db, NOW)
    .sort((a, b) => a.repo.localeCompare(b.repo))
    .reverse()
  assert.deepEqual([shop.fixed, shop.dismissed, shop.ignored, shop.rate], [2, 3, 5, 0.2])
  assert.deepEqual([blog.fixed, blog.rate], [4, 1], "another repo is counted apart")
  assert.equal(F.accuracy(db, NOW, 60).find((a) => a.repo === "acme/shop")!.ignored, 0, "ignoredDays is configurable")
  assert.match(F.accuracyText(F.accuracy(db, NOW)), /^Review comments that led to a fix: 43% \(lowest: shop, 20%\)\. Per project: dobby reviewers$/)
  assert.equal(F.accuracyText([]), "")
})

test("quietKinds: off by default; a category under the hit rate over enough findings goes quiet, only in its own repo", () => {
  const db = open(":memory:")
  add(db, "acme/shop", "Naming and style", "dismissed", 1, 9)
  add(db, "acme/shop", "Naming and style", "fixed", 1, 1)
  add(db, "acme/shop", "Security", "fixed", 1, 10)
  add(db, "acme/blog", "Naming and style", "dismissed", 1, 2)
  assert.equal(resolve(undefined).quietBelow, 0)
  assert.equal(F.quietKinds(db, "acme/shop", resolve(undefined), NOW).size, 0, "default: nothing goes quiet")
  const s = resolve({ quietBelow: 0.3, quietMinFindings: 10 })
  assert.deepEqual([...F.quietKinds(db, "acme/shop", s, NOW)], ["Naming and style"])
  assert.equal(F.quietKinds(db, "acme/blog", s, NOW).size, 0, "too few findings in this repo")
  assert.equal(F.quietKinds(db, "acme/shop", resolve({ quietBelow: 0.3, quietMinFindings: 11 }), NOW).size, 0, "N not reached")
  assert.equal(F.quietKinds(db, "acme/shop", resolve({ quietBelow: 0.1, quietMinFindings: 10 }), NOW).size, 0, "hit rate 10% is not below 10%")
  assert.deepEqual(
    [...F.quietKinds(db, "acme/blog", resolve({ quietBelow: 0.3, quietMinFindings: 10, repos: { "acme/blog": { quietMinFindings: 2 } } }, "acme/blog"), NOW)],
    ["Naming and style"],
    "per-repo override",
  )
})

test("quietOpen: open rows of quiet kinds only, and not those whose thread was found fixed", () => {
  const db = open(":memory:")
  const mk = (path: string, problem: string) => ({ path, line: 3, severity: "low" as const, problem })
  F.saveFindings(db, "acme/shop", 1, "sha1", 1, at(NOW), [mk("a.ts", "rename this value"), mk("b.ts", "rename that value"), mk("c.ts", "sql injection")])
  const quiet = new Set(["Naming and style"])
  assert.deepEqual(
    F.quietOpen(db, "acme/shop", 1, quiet, new Set()).map((r) => r.path),
    ["a.ts", "b.ts"],
  )
  assert.deepEqual(
    F.quietOpen(db, "acme/shop", 1, quiet, new Set(["a.ts:3"])).map((r) => r.path),
    ["b.ts"],
    "fixed thread: not kept",
  )
  assert.deepEqual(F.quietOpen(db, "acme/shop", 1, new Set(), new Set()), [], "no quiet kinds: nothing kept")
})

test("saveFindings: an earlier finding passed in `keep` (a quiet category, never posted as a thread) stays open on the next push", () => {
  const db = open(":memory:")
  const f = { path: "a.ts", line: 3, severity: "low" as const, problem: "rename this variable" }
  F.saveFindings(db, "acme/shop", 1, "sha1", 1, at(NOW), [f])
  F.saveFindings(db, "acme/shop", 1, "sha2", 2, at(NOW), [], [{ path: "a.ts", line: 3 }])
  assert.equal((db.prepare("SELECT state FROM findings WHERE sha='sha1'").get() as any).state, "open", "kept: not counted as fixed")
  F.saveFindings(db, "acme/shop", 1, "sha3", 3, at(NOW), [])
  assert.equal((db.prepare("SELECT state FROM findings WHERE sha='sha1'").get() as any).state, "fixed", "not kept: gone from the head = fixed")
})
