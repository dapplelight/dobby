// scripts/night.sql: one night's numbers from the database. Offline, in-memory DB with neutral fixture rows.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-night-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const { saveFindings } = await import("../src/findings.ts")

const FROM = "2026-11-22T20:00:00.000Z",
  TO = "2026-11-23T08:00:00.000Z"
const IN = "2026-11-23T01:00:00.000Z",
  BEFORE = "2026-11-22T10:00:00.000Z"
const SQL = readFileSync(new URL("../scripts/night.sql", import.meta.url), "utf8")

test("night.sql counts tickets tried, merged PRs, proven findings, PRs sent back, plan peak and cost inside the window only", () => {
  const db = open(":memory:")
  const ticket = (id: number, status: string, note: string, updated: string, onto: string | null = null) =>
    db.prepare("INSERT INTO tickets (id,project,title,status,note,onto,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(id, "app", `t${id}`, status, note, onto, BEFORE, updated)
  ticket(1, "shipped", "https://github.com/acme/app/pull/5", IN) // merged, tried
  ticket(2, "failed", "", IN) // tried, not merged
  ticket(3, "shipped", "Marked done by hand", IN) // shipped with no PR: not merged
  ticket(4, "shipped", "https://github.com/acme/app/pull/4", IN, "branch-x") // a fix round: not a ticket tried, not a merge
  ticket(5, "shipped", "https://github.com/acme/app/pull/3", BEFORE) // merged before the night
  const run = (t: number, kind: string, at: string, usd: number) => db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,cost_usd) VALUES (?,?,?,?,1,?)").run(at, "app", kind, t, usd)
  run(1, "build", IN, 1)
  run(1, "build", IN, 1)
  run(2, "build", IN, 0.5)
  run(3, "build", IN, 0.25)
  run(4, "build", IN, 1)
  run(5, "build", BEFORE, 9)
  run(1, "check", IN, 0.25)
  // Real logging: each step and each review is a model call, so its cost is also a runs row. The steps/reviews cost columns are copies.
  run(1, "verify", IN, 0.5)
  run(5, "review", IN, 0.5)
  run(5, "review", IN, 0.25)
  run(6, "review", IN, 0.25)
  run(7, "review", BEFORE, 9)
  db.prepare("INSERT INTO steps (at,ticket,kind,ok,cost_usd) VALUES (?,1,'verify',1,0.5)").run(IN)
  const review = (pr: number, verdict: string, sha: string, at: string, cost: number) =>
    db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,cost,at) VALUES ('acme/app',?,?,?,?,?)").run(pr, sha, verdict, cost, at)
  review(5, "fail", "a", IN, 0.5)
  review(5, "fail", "b", IN, 0.25)
  review(6, "pass", "c", IN, 0.25)
  review(7, "fail", "d", BEFORE, 9)
  saveFindings(db, "acme/app", 5, "a", 1, IN, [
    { path: "x.ts", line: 1, severity: "high", problem: "p", proof: { command: "npm test", exit: 1, out: "" } },
    { path: "y.ts", line: 2, severity: "low", problem: "unproven nit" },
  ])
  saveFindings(db, "acme/app", 7, "d", 1, BEFORE, [{ path: "z.ts", line: 1, severity: "high", problem: "old", proof: {} }])
  const win = (peak: number, resetAt: string) => db.prepare("INSERT INTO windows (reset_at, peak) VALUES (?, ?)").run(Date.parse(resetAt), peak)
  win(40, "2026-11-23T00:00:00Z")
  win(85, "2026-11-23T05:00:00Z")
  win(99, "2026-11-20T05:00:00Z")

  assert.deepEqual(db.prepare(SQL).get({ from: FROM, to: TO }), {
    tickets_tried: 3,
    prs_merged: 1,
    findings_with_proof: 1,
    findings_total: 2,
    prs_sent_back: 1,
    plan_peak_pct: 85,
    cost_usd: 5.5,
  })
})
