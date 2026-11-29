// Usage reader resolution (explicit path > bundled) and the daily build cap while usage is unreadable. Offline, :memory: db.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-pace-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")

test("resolveUsageCli: explicit path wins, else the bundled reader", () => {
  assert.equal(
    L.resolveUsageCli("/x/cli.js", () => "/bundled/cli.js"),
    "/x/cli.js",
  )
  assert.equal(
    L.resolveUsageCli("", () => "/bundled/cli.js"),
    "/bundled/cli.js",
  )
  assert.equal(L.resolveUsageCli("~/y.js", () => "/b").startsWith("/"), true, "~ expanded")
})

test("fallback cap: counts starts over a rolling window, blocks at the limit, warns once a day", () => {
  setConfig({ ...config(), pacing: { fallbackBuildsPerDay: 10, fallbackWindowHours: 5 } }) // 10/day over 5h = 3 per 5h
  const db = open(":memory:")
  const told: string[] = []
  const tell = ((_d: unknown, text: string) => told.push(text)) as typeof L.fixed
  const t0 = Date.UTC(2026, 0, 5, 12),
    H = 3_600_000
  for (let i = 0; i < 3; i++) {
    assert.equal(L.fallbackAllows(db, tell, t0 + i).ok, true)
    L.fallbackStarted(db, t0 + i)
  }
  const g = L.fallbackAllows(db, tell, t0 + 10)
  assert.equal(g.ok, false)
  assert.equal(g.cap, 0)
  assert.equal(told.length, 1, "one warning per day")
  assert.match(told[0], /at most 3 builds start in any 5 hours/)
  assert.equal(L.fallbackAllows(db, tell, t0 + 4 * H).ok, false, "midnight or not, the window is rolling")
  assert.equal(L.fallbackAllows(db, tell, t0 + 5 * H + 1).ok, true, "starts older than the window drop out")
  setConfig(undefined)
})

test("fallback: a failed blind build cools down new starts; blind width is fallbackWorkers", () => {
  setConfig({ ...config(), pacing: { fallbackBuildsPerDay: 24, fallbackFailCooldownMin: 30, fallbackWorkers: 2 } })
  const db = open(":memory:")
  const tell = (() => {}) as unknown as typeof L.fixed
  const t0 = Date.UTC(2026, 0, 5, 12)
  L.fallbackFailed(db, t0)
  assert.equal(L.fallbackAllows(db, tell, t0 + 60_000).ok, false)
  assert.match(L.fallbackCool(db, t0 + 60_000) ?? "", /29 min/)
  assert.equal(L.fallbackAllows(db, tell, t0 + 31 * 60_000).ok, true)
  assert.equal(L.blindWorkers(null, 6, false), 2)
  assert.equal(L.blindWorkers({ fiveUsed: 10, estimatedFrom: 3_600_000 } as never, 6, false), 2, "an estimate is blind too")
  assert.equal(L.blindWorkers({ fiveUsed: 10 } as never, 6, false), 6, "a live reading keeps full width")
  assert.equal(L.blindWorkers(null, 6, true), 6, "an API key is metered: not blind")
  setConfig(undefined)
})

test("fallback cap: default is 3", () => {
  setConfig(undefined)
  assert.equal(L.fallbackLimit(), 3)
})
