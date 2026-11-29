// Usage tracking accuracy (audit, 19 Nov): resumed sessions counted twice, killed runs counted as free, plan steps never stored,
// credit-billed runs counted in the plan's week, and the cacheTtl key. Offline: a fake `claude` on PATH and a temp HOME for transcripts.
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = realpathSync(mkdtempSync(`${tmpdir()}/dobby-acc-`))
process.env.HOME = `${dir}/home` // transcripts are read from ~/.claude/projects
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_BUILDER_SANDBOX = "off"
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/data`, { recursive: true })
mkdirSync(`${dir}/wt`)
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open } = await import("../src/db.ts")
const { setConfig, defaults } = await import("../src/config.ts")
const { claude, cacheTtlMode } = await import("../src/lib.ts")
const { runCost, transcriptDir } = await import("../src/savings.ts")
const { ensure, poll, perPercent } = await import("../src/usage.ts")
const { weekShare, measuredUsdPerPoint } = await import("../src/spend.ts")

// The fake claude: appends the test's priced assistant line (1M Sonnet output tokens = $10) into the session transcript, says what cache env it saw,
// and answers with the result in $RESULT (the session's running total, as the real one reports it on --resume).
const tdir = transcriptDir(`${dir}/wt`)
mkdirSync(tdir, { recursive: true })
const line = (id: string, at = new Date().toISOString()) =>
  JSON.stringify({ type: "assistant", sessionId: "s1", timestamp: at, message: { id, model: "claude-sonnet-5-5", usage: { input_tokens: 0, output_tokens: 1_000_000 }, content: [] } }) + "\n"
writeFileSync(`${dir}/claude`, `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$FORCE_PROMPT_CACHING_5M" > ${dir}/ttl.txt\ncat ${dir}/line.json >> ${tdir}/s1.jsonl\ncat ${dir}/result.json\n`)
chmodSync(`${dir}/claude`, 0o755)
process.env.PATH = `${dir}:${process.env.PATH}`
const result = (usd: number) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", num_turns: 1, total_cost_usd: usd, usage: { output_tokens: 1_000_000 } })
const costs = (db: ReturnType<typeof open>) => (db.prepare("SELECT cost_usd c FROM runs ORDER BY id").all() as { c: number | null }[]).map((r) => r.c)

test("runCost: a resumed run takes its own transcript's cost, a fresh run the reported one, a run with no result the transcript's", () => {
  assert.equal(runCost(0.47, 0.23, true), 0.23) // 13 Nov, ticket 907: the session total was logged again on every resume
  assert.equal(runCost(0.47, 0.23, false), 0.47) // not resumed: Claude's number stands (it counts subagents the transcript sum skips)
  assert.equal(runCost(0.47, 0, true), 0.47) // no transcript: the reported total is all there is
  assert.equal(runCost(0.2, 0.23, true), 0.2) // never more than Claude reported
  assert.equal(runCost(undefined, 0.3, false), 0.3) // killed or unparsable
  assert.equal(runCost(undefined, 0, false), undefined)
})

test("a resumed build logs only its own cost; a run whose output cannot be read still logs what its transcript shows", async () => {
  const db = open(":memory:")
  setConfig(defaults())
  const go = () => claude(db, { project: "p", kind: "build", model: "sonnet", prompt: "hi", cwd: `${dir}/wt`, session: "7:build" })
  writeFileSync(`${dir}/line.json`, line("m1", new Date(Date.now() - 60_000).toISOString()))
  writeFileSync(`${dir}/result.json`, result(10)) // the first run's call, a minute before the resume
  await go()
  writeFileSync(`${dir}/line.json`, line("m2"))
  writeFileSync(`${dir}/result.json`, result(20)) // resumed: Claude reports the session total
  await go()
  assert.deepEqual(costs(db), [10, 10], "the first run's $10 is not counted again")
  await new Promise((r) => setTimeout(r, 2100)) // a run reads its transcript from 2 seconds before its start: let the last run fall outside
  writeFileSync(`${dir}/line.json`, line("m3"))
  writeFileSync(`${dir}/result.json`, "not json")
  const r = await go()
  assert.equal(r.ok, false)
  assert.deepEqual(costs(db), [10, 10, 10], "an unreadable result is not a free run")
  assert.equal((db.prepare("SELECT output_tokens o FROM runs ORDER BY id DESC LIMIT 1").get() as { o: number }).o, 1_000_000)
  setConfig()
})

test("cacheTtl: 5m by default, `default` leaves Claude Code's own cache lifetime; a project's line wins", async () => {
  const db = open(":memory:")
  writeFileSync(`${dir}/line.json`, line("m4"))
  writeFileSync(`${dir}/result.json`, result(1))
  const seen = async () => {
    await claude(db, { project: "p", kind: "check", model: "sonnet", prompt: "hi", cwd: `${dir}/wt` })
    return readFileSync(`${dir}/ttl.txt`, "utf8")
  }
  setConfig(defaults())
  assert.equal(await seen(), "1")
  setConfig({ ...defaults(), cacheTtl: "default" })
  assert.equal(await seen(), "", "the old behaviour: no cache env set")
  assert.equal(cacheTtlMode({ cacheTtl: "5m" }), "5m")
  setConfig({ ...defaults(), cacheTtl: "5m" })
  assert.equal(cacheTtlMode({ cacheTtl: "default" }), "default")
  setConfig()
})

test("plan steps are stored when the window's reset time drifts by milliseconds between readings, and the week's share uses the measured rate", () => {
  const db = open(":memory:")
  ensure(db)
  const now = Date.now(),
    RESET = now + 3 * 86_400_000
  // the same weekly window, reported a few hundred ms apart each time (as Claude does): before the fix no step was ever stored
  const lim = (at: number, week: number, drift: number) => () => ({ at, five: 0, week, fiveReset: 0, weekReset: RESET + drift })
  const call = (id: string, at: number, usd: number) => db.prepare("INSERT INTO usage_calls VALUES (?,?,'s','automated','p','claude-opus-5-5',1000,0,0,0,0,0,0,?)").run(id, at, usd)
  poll(db, lim(now - 80_000, 10, 0))
  poll(db, lim(now - 70_000, 11, -127))
  for (let i = 0; i < 6; i++) {
    call(`c${i}`, now - 65_000 + i * 10_000, 11)
    poll(db, lim(now - 60_000 + i * 10_000, 12 + i, i % 2 ? 357 : -231))
  }
  const steps = db.prepare("SELECT usd_per_pct u FROM usage_steps WHERE win='week'").all() as { u: number }[]
  assert.deepEqual(
    steps.map((s) => s.u),
    [11, 11, 11, 11, 11, 11],
  )
  assert.equal(perPercent(db, "week").median, 11)
  assert.equal(measuredUsdPerPoint(db), 11)
  // billing.planSince after every step (a bigger plan since): the old plan's steps are left out, so the default applies again
  assert.notEqual(measuredUsdPerPoint(db, now), 11)
  assert.equal(measuredUsdPerPoint(db, now - 10 * 86_400_000), 11)
  // a new week (reset 7 days on) is still a rollover, not a step
  poll(db, lim(now, 19, 7 * 86_400_000))
  assert.equal((db.prepare("SELECT COUNT(*) n FROM usage_steps").get() as { n: number }).n, 6)

  // Dobby's share: $110 of plan runs at the measured $11 a point is 10 points (at the default $26 it showed 4); the credit-billed run is not the plan's
  setConfig({ ...defaults(), billing: { mode: "plan", dailyUsd: 20 } })
  const at = new Date(now - 1000).toISOString()
  db.prepare("INSERT INTO runs (at,project,kind,ok,cost_usd) VALUES (?, 'p', 'build', 1, 110)").run(at)
  db.prepare("INSERT INTO runs (at,project,kind,ok,cost_usd,credit) VALUES (?, 'p', 'review', 1, 500, 1)").run(at)
  const limits = { five: { used: 0, resetsAt: null }, week: { used: 40, cap: 100, resetsAt: RESET } }
  const share = weekShare(db, now, limits, { mode: "plan" })
  assert.equal(share.total, 110)
  assert.equal(share.dobbyPct, 10)
  assert.equal(weekShare(db, now, limits, { mode: "apiKey", weeklyUsd: 1000 }).total, 610, "on a key every run is the key's")
  setConfig()
})
