// The verification scoreboard: reverts, declines and reviewer false alarms on clean PRs by size, and its place in Monday's brief. Offline.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-vboard-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const { board, verifyBoardLine } = await import("../src/verify-board.ts")
const { buildBrief, briefMarkdown } = await import("../src/brief.ts")
const { config } = await import("../src/config.ts")

const NOW = Date.parse("2026-10-26T04:00:00Z") // a Monday
const at = (days: number) => new Date(NOW - days * 86_400_000).toISOString()
const ticket = (db: any, status: string, size: string, pr?: number, ageDays = 1) =>
  db
    .prepare("INSERT INTO tickets (project,title,status,size,note,created_at,updated_at) VALUES ('tally','t',?,?,?,?,?)")
    .run(status, size, pr ? `https://github.com/o/tally/pull/${pr}` : null, at(ageDays), at(ageDays))
const review = (db: any, pr: number, verdict: string) => db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES ('o/tally',?,?,?,?)").run(pr, `sha${pr}${verdict}`, verdict, at(1))
const miss = (db: any, pr: number, source: string) =>
  db.prepare("INSERT INTO misses (repo,pr,source,what,rule,verdict,state,at) VALUES ('o/tally',?,?,'w','r','pass','proposed',?)").run(pr, source, at(1))

function fixture() {
  const db = open(":memory:")
  ticket(db, "shipped", "S", 1)
  review(db, 1, "fail")
  review(db, 1, "pass") // clean: the fail was fixed, a correct catch, not flagged
  ticket(db, "shipped", "S", 2)
  review(db, 2, "pass") // clean, not flagged
  ticket(db, "shipped", "M", 3)
  review(db, 3, "fail") // reverted later: not a clean PR
  miss(db, 3, "revert PR #9")
  ticket(db, "shipped", "M", 4)
  review(db, 4, "fail") // clean, flagged: the final head failed and it shipped anyway
  ticket(db, "shipped", "S", 6)
  review(db, 6, "fail")
  review(db, 6, "pass") // clean, flagged: the owner dismissed the finding
  db.prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,state,at) VALUES ('o/tally',6,'sha6fail','a.ts',1,'medium','k','p','dismissed',?)").run(at(1))
  ticket(db, "shipped", "S", 7)
  review(db, 7, "pass") // clean, not flagged: a dismissed low finding never blocked
  db.prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,state,at) VALUES ('o/tally',7,'sha7pass','a.ts',1,'low','k','p','dismissed',?)").run(at(1))
  ticket(db, "shipped", "S", 8)
  review(db, 8, "accepted") // clean, flagged: the owner tapped Accept anyway on a failing head (the row becomes 'accepted')
  ticket(db, "shipped", "S", 9)
  review(db, 9, "fail")
  review(db, 9, "error") // clean, flagged: a later error row does not hide the fail
  ticket(db, "shipped", "M", 5, 60) // too old
  ticket(db, "declined", "S")
  ticket(db, "declined", "S", undefined, 60) // too old
  return db
}

test("counts reverts, declines and false alarms on clean PRs, by size, inside the window", () => {
  const db = fixture(),
    b = board(db, 30, NOW)
  assert.deepEqual({ shipped: b.shipped, reverts: b.reverts, declines: b.declines, clean: b.clean, flagged: b.flagged }, { shipped: 8, reverts: 1, declines: 1, clean: 7, flagged: 4 })
  assert.deepEqual(b.bySize, [
    { size: "M", clean: 1, flagged: 1 },
    { size: "S", clean: 6, flagged: 3 },
  ])
  assert.equal(verifyBoardLine(db, 30, NOW), "Scoreboard, 30 days: 8 shipped, 1 reverted (13%), 1 declined; reviewer false alarms 4 of 7 clean PRs (57%; M 1/1, S 3/6)")
})

test("an empty database gives dashes, not a crash", () => {
  assert.match(verifyBoardLine(open(":memory:")), /0 shipped, 0 reverted \(-\), 0 declined; reviewer false alarms 0 of 0 clean PRs \(-\)/)
})

test("Monday's brief carries the line only when verifyBoard.enabled is on (default off)", () => {
  const db = fixture()
  const facts = { done: [], active: [], ready: [], waiting: [], leads: [], paused: [], health: [], usage: null } as any
  assert.doesNotMatch(briefMarkdown(buildBrief(db, facts, NOW)), /Scoreboard, 30 days/)
  const cfg = config() as { verifyBoard?: unknown }
  cfg.verifyBoard = { enabled: true, days: 30 }
  try {
    assert.match(briefMarkdown(buildBrief(db, facts, NOW)), /### This week\n.*\nScoreboard, 30 days: 8 shipped/)
  } finally {
    delete cfg.verifyBoard
  }
})
