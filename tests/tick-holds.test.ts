// What makes the tick start nothing: a Claude limit hit, a failure cooldown while usage is unreadable, repeated run errors, unreadable usage
// (stop or fallback), a pause. The db is injected; the graph, usage reading and dist check are stand-ins. Offline.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-tickholds-`)
process.env.HOME = dir
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_CONFIG = `${dir}/cfg/config.json`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/data`, { recursive: true })
const { open } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")
const { setPause } = await import("../src/pause.ts")
const { tick, allowed, UNCONFIRMED } = await import("../src/tick.ts")
type Deps = Parameters<typeof tick>[1]

const base = config()
const live = () => ({ fiveUsed: 5, weekUsed: 5, weekMsToReset: 3 * 86_400_000, fiveMsToReset: 3_600_000 })
/** Run `fn` with these settings on top of one worker and the machine floors off, then put the config back. */
async function withSettings<T>(patch: Record<string, unknown>, fn: () => Promise<T> | T): Promise<T> {
  setConfig({ ...base, builders: { max: 1, maxQuietHours: 1, minFreePct: 0, maxLoadPerCore: 64, maxSwapGb: 1024 }, build: { minFreeGb: 0 }, coach: { enabled: false }, ...patch } as typeof base)
  try {
    return await fn()
  } finally {
    setConfig(base)
  }
}

function setup(n: number, usage: Deps["usage"] = live, onBuild: (id: number) => void = () => {}) {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('onboarded:tally', '1')").run()
  const ids = Array.from({ length: n }, (_, i) => {
    const { id } = L.addTicket(db, { project: "tally", title: `Ticket ${i}` })
    L.setTicket(db, id, { status: "ready" })
    return id
  })
  setPause(db, { kind: "planning" }, true) // no Engineering Manager or Product Manager run: nothing here may start Claude
  const built: number[] = []
  const graph = (() => ({
    getState: async () => ({ next: [] as string[] }),
    invoke: async (_in: unknown, cfg: { configurable: { thread_id: string } }) => {
      const id = Number(cfg.configurable.thread_id.slice("ticket-".length))
      built.push(id)
      onBuild(id)
      if (L.getTicket(db, id)?.status === "running") L.setTicket(db, id, { status: "shipped" })
      return { log: [`built #${id}`] }
    },
  })) as unknown as NonNullable<Deps["graph"]>
  const deps: Deps = { onboard: async () => {}, usage, graph, dist: () => ({ line: "", restart: false }), rebuildDue: () => false }
  return { db, ids, built, deps }
}
async function logs(run: () => Promise<unknown>) {
  const lines: string[] = [],
    real = console.log
  console.log = (...a: unknown[]) => void lines.push(a.join(" "))
  try {
    await run()
  } finally {
    console.log = real
  }
  return lines.join("\n")
}

test("allowed: a Claude limit hit holds everything until the reset it named, and says it is a hold", () => {
  const db = open(":memory:")
  L.noteLimitHit(db, "You've hit your 5-hour limit · resets 3pm (Asia/Kolkata)")
  const g = allowed(db, live()) as { ok: boolean; hold?: boolean; cap: number; why: string }
  assert.equal(g.ok, false)
  assert.equal(g.hold, true)
  assert.equal(g.cap, 0)
  assert.match(g.why, /^Claude's 5-hour limit is hit; holding until it resets at \d\d:\d\d$/)
})

test("allowed: after a failed build on an estimate, new builds wait out the failure cooldown", () => {
  const db = open(":memory:")
  const now = Date.now()
  withSettings({ pacing: { fallbackFailCooldownMin: 30 } }, () => L.fallbackFailed(db, now))
  const estimate = { ...live(), estimatedFrom: now - 60_000 }
  const g = allowed(db, estimate) as { ok: boolean; hold?: boolean; why: string }
  assert.equal(g.ok, false)
  assert.equal(g.hold, true)
  assert.match(g.why, /^no live usage reading and the last build failed: no new build for (29|30) min \(pacing\.fallbackFailCooldownMin\)$/)
  assert.notEqual((allowed(db, live()) as { hold?: boolean }).hold, true, "a live reading is not under that cooldown")
})

test("allowed: the same run error five times in a row holds builds, in the run error's own words", async () => {
  const db = open(":memory:")
  for (let i = 0; i < 5; i++) await L.noteRunError(db, "build", { ok: false, reason: "HTTP 529 overloaded" }, async () => {})
  const g = allowed(db, live()) as { ok: boolean; hold?: boolean; why: string }
  assert.equal(g.ok, false)
  assert.equal(g.hold, true)
  assert.match(g.why, /^held: /)
  assert.match(g.why, /overloaded/)
  const four = open(":memory:")
  for (let i = 0; i < 4; i++) await L.noteRunError(four, "build", { ok: false, reason: "HTTP 529 overloaded" }, async () => {})
  assert.notEqual((allowed(four, live()) as { hold?: boolean }).hold, true, "four is not yet a loop")
})

test("allowed: usage unreadable stops builds by default; pacing.unconfirmed fallback lets a few start", async () => {
  const stop = await withSettings({}, () => allowed(open(":memory:"), null as never))
  assert.deepEqual(stop, { ok: false, why: UNCONFIRMED, cap: 0, unconfirmed: true })
  const fb = (await withSettings({ pacing: { unconfirmed: "fallback" } }, () => allowed(open(":memory:"), null as never))) as { ok: boolean; why: string }
  assert.equal(fb.ok, true)
  assert.match(fb.why, /^usage unreadable: 0\/\d+ builds in 5h$/)
})

test("tick: everything paused builds nothing and says how to resume", async () => {
  const s = setup(1)
  setPause(s.db, { all: true }, true)
  const out = await withSettings({}, () => logs(() => tick(s.db, s.deps)))
  assert.match(out, /^everything paused by owner since .* \(say "resume everything"\)$/m)
  assert.deepEqual(s.built, [])
  assert.equal(L.getTicket(s.db, s.ids[0])!.status, "ready")
})

test("tick: builders paused stops the worker before it claims a ticket; resumed, the same ticket builds", async () => {
  const s = setup(1)
  setPause(s.db, { kind: "builders" }, true)
  const out = await withSettings({}, () => logs(() => tick(s.db, s.deps)))
  assert.match(out, /\[w1\] stops: builders paused by owner since .* \(resume from the dashboard or `dobby resume`\)/)
  assert.deepEqual(s.built, [])
  assert.equal(L.getTicket(s.db, s.ids[0])!.status, "ready")
  setPause(s.db, { kind: "builders" }, false)
  await withSettings({}, () => logs(() => tick(s.db, s.deps)))
  assert.deepEqual(s.built, s.ids)
})

test("tick: a Claude limit hit skips the whole tick with the hold's words and builds nothing", async () => {
  const s = setup(2)
  L.noteLimitHit(s.db, "You've hit your weekly limit · resets Dec 30, 9am (UTC)")
  const out = await withSettings({}, () => logs(() => tick(s.db, s.deps)))
  assert.match(out, /skip: Claude's weekly limit is hit; holding until it resets at \d\d:\d\d/)
  assert.deepEqual(s.built, [])
  assert.deepEqual(
    s.ids.map((id) => L.getTicket(s.db, id)!.status),
    ["ready", "ready"],
  )
  assert.equal(s.db.prepare("SELECT v FROM kv WHERE k='cap:why'").get() !== undefined, true, "the hold is recorded for list and show")
})

test("tick: while usage is unreadable a failed build ends the chain: the next ready ticket waits for the cooldown", async () => {
  const s = setup(2, null as never, (id) => L.setTicket(s.db, id, { status: "failed" }))
  const out = await withSettings({ pacing: { unconfirmed: "fallback", fallbackWorkers: 1 } }, () => logs(() => tick(s.db, s.deps)))
  assert.deepEqual(s.built, [s.ids[0]], "only the first was tried")
  assert.match(out, new RegExp(`\\[w1\\] stops: #${s.ids[0]} failed while usage is unreadable \\(pacing\\.fallbackFailCooldownMin\\)`))
  assert.equal(L.getTicket(s.db, s.ids[1])!.status, "ready")
  assert.match(L.fallbackCool(s.db) ?? "", /last build failed/)
})
