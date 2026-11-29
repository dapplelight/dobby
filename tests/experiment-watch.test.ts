// Experiments, watch kind (#2524): baseline at the start, one row per finished day, the before/after report with its worse flag, keep and rollback. Offline, temp files, in-memory DB.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-watch-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
const { open } = await import("../src/db.ts")
const { setConfig, baseConfig } = await import("../src/config.ts")
const W = await import("../src/experiment-watch.ts")
const X = await import("../src/experiments.ts")
const R = await import("../src/experiment-report.ts")
const { experimentCards } = await import("../src/experiment-card.ts")

const T = (s: string) => new Date(`${s}T10:00:00Z`)
const run = (db: any, d: string, kind: string, usd: number, credit = 0) =>
  db.prepare("INSERT INTO runs (at,project,kind,ok,cost_usd,credit) VALUES (?,?,?,1,?,?)").run(`${d}T12:00:00.000Z`, "tally", kind, usd, credit || null)
const review = (db: any, pr: number, d: string, verdict: string, sha: string) =>
  db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES ('acme/tally',?,?,?,?)").run(pr, sha, verdict, `${d}T13:00:00.000Z`)
const fresh = () => {
  writeFileSync(process.env.DOBBY_CONFIG!, JSON.stringify({ retryLimit: 3 }))
  setConfig(baseConfig())
  return open(":memory:")
}
const start = (db: any, o: Record<string, unknown> = {}) => W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["cost", "first-review-pass"], days: 3, now: T("2026-11-10"), ...o })

test("start saves the baseline (last N days of each metric), a config backup, and prints the start line", () => {
  const db = fresh()
  run(db, "2026-11-07", "build", 2)
  run(db, "2026-11-08", "build", 4)
  run(db, "2026-11-09", "build", 6)
  review(db, 1, "2026-11-08", "pass", "a")
  review(db, 2, "2026-11-09", "fail", "b")
  const out = start(db)
  const [head, ...rest] = out.split("\n")
  assert.match(
    head,
    /^experiment w watching: keys retryLimit, metrics cost, first-review-pass, 3 days\. Baseline saved \(last 3 days\)\. Config backup .+\.bak-.+\. Decide by 2026-11-13: dobby experiment report w$/,
  )
  assert.deepEqual(rest, [])
  const backup = head.match(/Config backup (\S+)\./)![1].replace(/\.$/, "")
  assert.equal(readFileSync(backup, "utf8"), readFileSync(process.env.DOBBY_CONFIG!, "utf8"))
  const rep = W.watchReport(db, "w", { now: T("2026-11-10") })!
  assert.match(rep, /\(watch\)  before: 2026-11-07–2026-11-09  after: – \(0 days so far\)/)
  assert.match(rep, /cost \(\$\) +4 +– +–/) // mean of 2, 4, 6
  assert.match(rep, /first-review-pass \(rate\) +0\.5 +–/) // one pass, one fail
  assert.match(rep, /no daily snapshot yet: the first is saved within a day/)
  assert.match(rep, /Not ready: decide on 2026-11-13\. Numbers so far are partial\./)
  assert.doesNotMatch(rep, /Keep:/)
})

test("a metric with no data in the baseline still starts and says so; the default days say (default)", () => {
  const db = fresh()
  const out = W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["cost", "api-credit"], now: T("2026-11-10") })
  assert.match(out, /7 days \(default\)\. Baseline saved \(last 7 days\)/)
  assert.match(out, /\nbaseline for cost has no numbers yet: its before column will show –\nbaseline for api-credit has no numbers yet/)
})

test("the default days and the worse threshold are config keys (watchExperiment.days, watchExperiment.threshold)", () => {
  const db = fresh()
  setConfig({ ...baseConfig(), watchExperiment: { days: 5, threshold: 50 } })
  assert.match(W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["cost"], now: T("2026-11-10") }), /5 days \(default\)\. Baseline saved \(last 5 days\)/)
  assert.match(W.watchReport(db, "w", { now: T("2026-11-10") })!, /worse = moved the wrong way by more than 50%/)
  setConfig({ ...baseConfig(), watchExperiment: undefined })
})

test("start errors: usage, duplicate name, unknown metric, unknown key", () => {
  const db = fresh()
  assert.throws(
    () => W.startWatch(db, "w", { metrics: ["cost"] }),
    (x: Error) => x.message === "usage: dobby experiment watch <name> --keys <k,...> --metrics <m,...> [--days N]",
  )
  assert.throws(() => W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["cost"], days: 1 }), /usage: dobby experiment watch/)
  assert.throws(() => W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["nope"] }), /unknown metric nope \(known: plan-usage, api-credit, cost, /)
  assert.throws(() => W.startWatch(db, "w", { keys: ["noSuchKey"], metrics: ["cost"] }), /unknown config key noSuchKey/)
  W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["cost"], now: T("2026-11-10") })
  assert.throws(() => W.startWatch(db, "w", { keys: ["retryLimit"], metrics: ["cost"] }), /an experiment called w already exists/)
})

test("the daily snapshot saves one row per finished day, once, and never today", () => {
  const db = fresh()
  start(db)
  run(db, "2026-11-10", "build", 1) // the start day itself is not an after day
  run(db, "2026-11-11", "build", 5)
  run(db, "2026-11-11", "fix", 1, 1)
  W.watchScan(db, T("2026-11-11")) // today = 11-11: nothing finished yet
  assert.match(W.watchReport(db, "w", { now: T("2026-11-11") })!, /after: – \(0 days/)
  W.watchScan(db, T("2026-11-12"))
  W.watchScan(db, T("2026-11-12")) // twice: still one row
  const rep = W.watchReport(db, "w", { now: T("2026-11-12") })!
  assert.match(rep, /after: 2026-11-11–2026-11-11 \(1 days so far\)/)
  assert.match(rep, /cost \(\$\) +– +6 +–/) // 5 + 1 of credit
  W.watchScan(db, T("2026-11-20")) // catches up the missed days, at most `days` rows
  assert.match(W.watchReport(db, "w", { now: T("2026-11-20") })!, /after: 2026-11-11–2026-11-13 \(3 days so far\)/)
})

test("report flags a metric that moved the wrong way past the threshold, by each metric's direction", () => {
  const db = fresh()
  for (const d of ["07", "08", "09"]) {
    run(db, `2026-11-${d}`, "build", 4)
    run(db, `2026-11-${d}`, "fix", 1)
  }
  start(db, { metrics: ["cost", "runs-fix", "runs-build", "runs-review"] })
  for (const d of ["11", "12", "13"]) {
    run(db, `2026-11-${d}`, "build", 4)
    run(db, `2026-11-${d}`, "build", 2)
    run(db, `2026-11-${d}`, "review", 1)
  }
  // before: cost 5, runs-fix 1, runs-build 1, runs-review none. after: cost 7 (+40%, worse), runs-fix 0 (better), runs-build 2 (better), runs-review 1 (no direction)
  const rep = W.watchReport(db, "w", { now: T("2026-11-14") })!
  const line = (m: string) => rep.split("\n").find((l) => l.startsWith(m))!
  assert.match(line("cost"), /^cost \(\$\) +5 +7 +\+2 +⚠ worse$/)
  assert.doesNotMatch(line("runs-fix"), /worse/)
  assert.match(line("runs-fix"), /^runs-fix +1 +0 +-1$/) // fewer fix runs is better
  assert.doesNotMatch(line("runs-build"), /worse/)
  assert.doesNotMatch(line("runs-review"), /worse/)
  assert.match(rep, /Value = daily mean; worse = moved the wrong way by more than 10%\./)
  assert.match(rep, /\nKeep: dobby experiment keep w   Roll back: dobby experiment rollback w \(restores .+\.bak-.+\)$/)
  // a change inside the threshold is not flagged
  const db2 = fresh() // 5 before, 5.4 after = +8%: inside the 10% threshold, and a rows once saved are not recomputed
  for (const d of ["07", "08", "09"]) run(db2, `2026-11-${d}`, "build", 5)
  start(db2, { metrics: ["cost"] })
  for (const d of ["11", "12", "13"]) run(db2, `2026-11-${d}`, "build", 5.4)
  assert.doesNotMatch(W.watchReport(db2, "w", { now: T("2026-11-14") })!, /worse\s*$/m)
})

test("list shows the watch with kind watch, ready after the date, and no 24-hour warning; arm rows are unchanged", () => {
  const db = fresh()
  assert.match(X.listExperiments(db, baseConfig()), /^No experiments\./)
  start(db)
  run(db, "2026-11-10", "build", 1) // a build today with no ticket joined: arm experiments would warn
  const day2 = X.listExperiments(db, baseConfig(), T("2026-11-11"))
  assert.equal(day2, "w  watching (kind watch)  day 2 of 3  keys: retryLimit")
  assert.equal(X.listExperiments(db, baseConfig(), T("2026-11-13")), "w  ready to decide (kind watch)  day 3 of 3  keys: retryLimit")
  const arm = { name: "arms", arms: [{ name: "a" }, { name: "b" }] }
  const both = X.listExperiments(db, { ...baseConfig(), experiments: [arm] }, T("2026-11-11")).split("\n")
  assert.equal(both[0], "arms  running  tickets: a 0, b 0")
  assert.equal(both[1], day2)
})

test("keep leaves the config; rollback restores the backup; both are idempotent; a missing backup restores nothing", () => {
  const db = fresh()
  start(db)
  writeFileSync(process.env.DOBBY_CONFIG!, JSON.stringify({ retryLimit: 9 })) // the change being watched
  const kept = W.decideWatch(db, "w", "kept")
  assert.equal(kept, "experiment w kept: config unchanged.")
  assert.equal(JSON.parse(readFileSync(process.env.DOBBY_CONFIG!, "utf8")).retryLimit, 9)
  assert.equal(W.decideWatch(db, "w", "kept"), "experiment w already kept.")
  assert.equal(X.listExperiments(db, baseConfig(), T("2026-11-20")), "w  kept")
  assert.match(W.watchReport(db, "w", { now: T("2026-11-20") })!, /Decided: kept\./)

  const db2 = fresh()
  const b2 = start(db2)
    .match(/Config backup (\S+)\./)![1]
    .replace(/\.$/, "")
  writeFileSync(process.env.DOBBY_CONFIG!, JSON.stringify({ retryLimit: 9, costComment: true, experiments: [{ name: "added-later" }] })) // the watched change, plus settings changed during the watch
  const msg = W.decideWatch(db2, "w", "rolled back")
  assert.match(
    msg,
    new RegExp(
      `^experiment w rolled back: retryLimit in .+ restored from ${b2.replace(/[.]/g, "\\.")}; other settings left as they are \\(file before rollback saved as (\\S+\\.bak-rollback-\\S+)\\)\\.$`,
    ),
  )
  const after = JSON.parse(readFileSync(process.env.DOBBY_CONFIG!, "utf8"))
  assert.equal(after.retryLimit, 3) // back to the backup value
  assert.equal(after.costComment, true)
  assert.deepEqual(after.experiments, [{ name: "added-later" }])
  assert.equal(JSON.parse(readFileSync(msg.match(/saved as (\S+)\)/)![1], "utf8")).retryLimit, 9) // the file as it was before the rollback is kept
  assert.equal(W.decideWatch(db2, "w", "rolled back"), "experiment w already rolled back.")
  assert.equal(X.listExperiments(db2, baseConfig(), T("2026-11-20")), "w  rolled back")

  const db3 = fresh()
  const b3 = start(db3)
    .match(/Config backup (\S+)\./)![1]
    .replace(/\.$/, "")
  rmSync(b3)
  assert.throws(() => W.decideWatch(db3, "w", "rolled back"), new RegExp(`backup ${b3.replace(/[.]/g, "\\.")} is gone: nothing restored`))
  assert.ok(!existsSync(b3))
})

test("a watch never reaches the arm experiment report path, cards or stats", async () => {
  const db = fresh()
  start(db)
  assert.deepEqual(experimentCards(db, baseConfig()), [])
  assert.match(await R.experimentReport(db, "w"), /^experiment w \(watch\)/)
  await assert.rejects(R.experimentReport(db, "nope"), /no experiment nope/)
})
