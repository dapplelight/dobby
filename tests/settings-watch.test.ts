// config `watch` settings that no other test names: settleSeconds, errorRise, minErrors, spikeFactor, spikeMin. Each is set and the behaviour it promises is checked.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { afterEach, test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-settings-watch-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const W = await import("../src/watch.ts")
const cfg = await import("../src/config.ts")

const withWatch = (watch: object) => cfg.setConfig({ ...cfg.config(), watch })
afterEach(() => cfg.setConfig(undefined))

const proj = (watch: object) => ({ name: "web", repo: dir, base: "main", install: "true", verify: "true", priority: 5, jev: true, paused: false, rules: "", watch: { smoke: [], ...watch } }) as any
const logs = (n: number) => async () => ({ ok: true, out: Array.from({ length: n }, (_, i) => `TypeError ${i}`).join("\n") })
const quiet = { notify: (async () => true) as any, run: async () => ({ ok: true, out: "" }) }
/** One after-deploy check: the deploy was 2 minutes ago, so n errors in the logs are 5n errors per 10 minutes. */
const after = (p: any, d: object, before = 0) =>
  W.watchAfter(
    open(":memory:"),
    "web",
    p,
    { head: "abc1234", prev: "", dir, before: { errors: before, at: 0 }, deployedAt: 1_000_000 },
    { sleep: async () => {}, now: () => 1_120_000, ...quiet, ...d },
  )

test("watch.settleSeconds: the after-check waits this long after a deploy (default 120 s, 0 = no wait)", async () => {
  const waits: number[] = []
  const sleep = async (ms: number) => {
    waits.push(ms)
  }
  await after(proj({ errors: "tail" }), { sleep, logs: logs(0) })
  withWatch({ settleSeconds: 7 })
  await after(proj({ errors: "tail" }), { sleep, logs: logs(0) })
  withWatch({ settleSeconds: 0 })
  await after(proj({ errors: "tail" }), { sleep, logs: logs(0) })
  assert.deepEqual(waits, [120_000, 7_000, 0])
})

test("watch.errorRise: errors per 10 minutes at this many times the count before the deploy fail the error check", async () => {
  // before = 4 errors per 10 min; 2 log lines in 2 minutes = 10 per 10 min
  assert.match(await after(proj({ errors: "tail" }), { logs: logs(2) }, 4), /watch passed/) // limit = 3 x 4 = 12, 10 is under it
  withWatch({ errorRise: 2 })
  assert.match(await after(proj({ errors: "tail" }), { logs: logs(2) }, 4), /error count failed after abc1234: errors per 10 min: 4 before, 10 after/) // limit = 2 x 4 = 8
  withWatch({ errorRise: 2.5 })
  assert.match(await after(proj({ errors: "tail" }), { logs: logs(2) }, 4), /error count failed/) // limit = 10, 10 is not under it
})

test("watch.minErrors: fewer errors per 10 minutes than this never count as a rise, even from a clean start", async () => {
  // before = 0, so the rise limit is 0 and only minErrors stands in the way; 2 log lines = 10 per 10 min
  assert.match(await after(proj({ errors: "tail" }), { logs: logs(2) }, 0), /error count failed/) // default minErrors 5
  withWatch({ minErrors: 11 })
  assert.match(await after(proj({ errors: "tail" }), { logs: logs(2) }, 0), /watch passed/)
  withWatch({ minErrors: 10 })
  assert.match(await after(proj({ errors: "tail" }), { logs: logs(2) }, 0), /error count failed/) // 10 is not fewer than 10
})

/** One on-call scan per call, 6 minutes apart; the first reading (1 error) only seeds "the usual count". */
const spikeRun = async (n: number) => {
  const db = open(":memory:"),
    p = proj({ errors: "tail", onCall: true })
  let t = 1_000_000
  const d = { notify: (async () => true) as any, now: () => t }
  await W.onCall(db, { ...d, logs: logs(1) }, { web: p })
  t += 6 * 60_000
  return W.onCall(db, { ...d, logs: logs(n) }, { web: p })
}

test("watch.spikeMin: fewer errors in 10 minutes than this are never a spike", async () => {
  assert.match((await spikeRun(10))[0], /10 errors in 10 min \(usually 1\)/) // default spikeMin 10
  assert.deepEqual(await spikeRun(9), [])
  withWatch({ spikeMin: 20 })
  assert.deepEqual(await spikeRun(19), [])
  assert.match((await spikeRun(20))[0], /20 errors in 10 min/)
})

test("watch.spikeFactor: errors at this many times the usual count are a spike", async () => {
  assert.match((await spikeRun(30))[0], /30 errors/) // default factor 3 x usual 1, and over spikeMin
  withWatch({ spikeMin: 1, spikeFactor: 5 })
  assert.deepEqual(await spikeRun(4), []) // 4 < 5 x 1
  assert.match((await spikeRun(5))[0], /5 errors in 10 min \(usually 1\)/)
})
