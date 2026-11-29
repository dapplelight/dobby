// src/tick.ts: the tick lock, the cut-off ticket reset, the worker cap and what a crashed build does. The db is injected; the graph,
// usage reading, dist check and onboarding are stand-ins, so nothing here starts Claude, git or the network.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-tick-`)
process.env.HOME = dir
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_CONFIG = `${dir}/cfg/config.json` // no projects folder: the Lead, PM and program steps have nothing to run
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/data`, { recursive: true })
const { open } = await import("../src/db.ts")
const { addTicket, getTicket, setTicket, nextTicket } = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")
const { tick, buildTicket } = await import("../src/tick.ts")
type Deps = Parameters<typeof tick>[1]

const usage = () => ({ fiveUsed: 5, weekUsed: 5, weekMsToReset: 3 * 86_400_000, fiveMsToReset: 3_600_000 })
const capAt = (max: number) => setConfig({ ...config(), builders: { max, maxQuietHours: max, minFreePct: 0, maxLoadPerCore: 64, maxSwapGb: 1024 }, build: { minFreeGb: 0 }, coach: { enabled: false } }) // memory, load, swap and disk floors off: the real machine's readings must not decide these tests

/** A fresh db, `n` ready tickets of an onboarded project, and deps whose graph runs `build(id)` for each build. */
function setup(n: number, build: (id: number) => Promise<void> = async () => {}) {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('onboarded:tally', '1')").run()
  db.prepare("INSERT INTO kv VALUES ('onboarded:dobby', '1')").run()
  const ids = Array.from({ length: n }, (_, i) => {
    const { id } = addTicket(db, { project: "tally", title: `Ticket ${i}` })
    setTicket(db, id, { status: "ready" })
    return id
  })
  const built: number[] = []
  let active = 0,
    peak = 0
  const graph = (() => ({
    getState: async () => ({ next: [] as string[] }),
    invoke: async (_in: unknown, cfg: { configurable: { thread_id: string } }) => {
      const id = Number(cfg.configurable.thread_id.slice("ticket-".length))
      built.push(id)
      active++
      peak = Math.max(peak, active)
      try {
        await build(id)
        if (getTicket(db, id)?.status === "running") setTicket(db, id, { status: "shipped" })
      } finally {
        active--
      }
      return { log: [`built #${id}`] }
    },
  })) as unknown as NonNullable<Deps["graph"]>
  const onboarded: string[] = []
  const deps: Deps = {
    onboard: async (p) => {
      onboarded.push(p)
    },
    usage,
    graph,
    dist: () => ({ line: "", restart: false }),
    rebuildDue: () => false,
  }
  return { db, ids, built, deps, onboarded, peak: () => peak }
}

/** The lines a tick printed. */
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

test("lock: a live holder makes the tick leave; a free lock is taken for the run and released after it", async () => {
  capAt(1)
  const s = setup(1)
  s.db.prepare("INSERT INTO kv VALUES ('lock', ?)").run(`${Date.now()}:${process.pid}`) // this process is alive and just beat
  assert.match(await logs(() => tick(s.db, s.deps)), /busy: another tick is running/)
  assert.deepEqual(s.built, [], "nothing builds under someone else's lock")
  assert.equal(getTicket(s.db, s.ids[0])!.status, "ready")
  assert.ok(s.db.prepare("SELECT 1 FROM kv WHERE k='lock'").get(), "the other tick's lock is left alone")

  s.db.prepare("DELETE FROM kv WHERE k='lock'").run()
  let during: unknown
  const s2 = setup(1, async () => {
    during = s2.db.prepare("SELECT v FROM kv WHERE k='lock'").get()
  })
  await logs(() => tick(s2.db, s2.deps))
  assert.ok(during, "the lock is held while a ticket builds")
  assert.equal(s2.db.prepare("SELECT 1 FROM kv WHERE k='lock'").get(), undefined, "and gone when the tick ends")
  assert.equal(getTicket(s2.db, s2.ids[0])!.status, "shipped")
})

test("lock: a holder whose process is gone is taken over", async () => {
  capAt(1)
  const s = setup(1)
  s.db.prepare("INSERT INTO kv VALUES ('lock', ?)").run(`${Date.now()}:2147483646`) // no such pid
  assert.match(await logs(() => tick(s.db, s.deps)), /took over a stale tick lock: process 2147483646 is gone/)
  assert.deepEqual(s.built, s.ids)
})

test("lock: released even when a build crashes", async () => {
  capAt(1)
  const s = setup(1, async () => {
    throw new Error("boom")
  })
  await logs(() => tick(s.db, s.deps))
  assert.equal(s.db.prepare("SELECT 1 FROM kv WHERE k='lock'").get(), undefined)
})

test("orphan reset: a running ticket with no live builder goes back to the queue and is built again; a live one is left", async () => {
  capAt(1)
  const s = setup(2)
  const [cut, live] = s.ids
  setTicket(s.db, cut, { status: "running" }) // crashed: no claim
  setTicket(s.db, live, { status: "running" })
  s.db.prepare("INSERT INTO kv VALUES (?, ?)").run(`build:${live}`, `${process.pid}:${Date.now()}`) // `dobby run` in this process
  const out = await logs(() => tick(s.db, s.deps))
  assert.match(out, /resumed 1 cut-off ticket\(s\)/)
  assert.deepEqual(s.built, [cut], "only the cut-off one builds")
  assert.equal(getTicket(s.db, live)!.status, "running", "a build that is still alive is not cut off")
})

test("worker cap: never more builders at once than builders.max, and every ready ticket is built", async () => {
  for (const [max, want] of [
    [1, 1],
    [2, 2],
    [3, 3],
  ] as const) {
    capAt(max)
    const s = setup(7, () => new Promise((r) => setTimeout(r, 15)))
    const out = await logs(() => tick(s.db, s.deps))
    assert.equal(s.peak(), want, `max ${max}: peak concurrency`)
    assert.equal(s.built.length, 7, `max ${max}: all built`)
    assert.equal(new Set(s.built).size, 7, "no ticket is built twice")
    assert.equal((out.match(/nothing ready/g) ?? []).length, want, "each worker ends when the queue is empty")
  }
})

test("disk floor: below build.minFreeGb no ticket is claimed and one notice goes out; above it builds resume", async () => {
  capAt(2)
  const box = `${dir}/data/outbox.log`
  const notices = () => {
    try {
      return (readFileSync(box, "utf8").match(/disk: .* GB free, builds held; free space or lower build\.minFreeGb/g) ?? []).length
    } catch {
      return 0
    }
  }
  const s = setup(3)
  setConfig({ ...config(), build: { minFreeGb: 1e9 } }) // more than any disk has; the 0.3 GB case is in builder-cap.test.ts
  const out = await logs(() => tick(s.db, s.deps))
  assert.match(out, /stops: disk: .* GB free, builds held; free space or lower build\.minFreeGb/)
  assert.deepEqual(s.built, [], "nothing is built")
  for (const id of s.ids) assert.equal(getTicket(s.db, id)!.status, "ready", "no ticket was claimed")
  await logs(() => tick(s.db, s.deps))
  assert.equal(notices(), 1, "one notice for the whole hold, not one per worker or tick")
  assert.match(readFileSync(box, "utf8"), /finished worktrees/, "the notice suggests safe cleanups")

  setConfig({ ...config(), build: { minFreeGb: 0 } }) // enough space again
  await logs(() => tick(s.db, s.deps))
  assert.equal(s.built.length, 3, "builds resume")
  assert.equal(s.db.prepare("SELECT 1 FROM kv WHERE k='disk:hold'").get(), undefined, "the hold is cleared")
})

test("worker cap: no more workers than ready tickets", async () => {
  capAt(4)
  const s = setup(2, () => new Promise((r) => setTimeout(r, 15)))
  await logs(() => tick(s.db, s.deps))
  assert.equal(s.peak(), 2)
})

test("worker cap: a tick that starts with 1 ready starts 3 more workers when 3 more become ready, up to the cap", async () => {
  setConfig({ ...config(), builders: { max: 4, maxQuietHours: 4, minFreePct: 0, maxLoadPerCore: 64, maxSwapGb: 1024, rescanSeconds: 0.02 }, build: { minFreeGb: 0 }, coach: { enabled: false } })
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const s = setup(1, () => gate)
  const run = logs(() => tick(s.db, s.deps))
  await new Promise((r) => setTimeout(r, 30)) // the first builder is working
  assert.equal(s.peak(), 1)
  for (const i of [1, 2, 3, 4]) {
    const { id } = addTicket(s.db, { project: "tally", title: `Late ${i}` })
    setTicket(s.db, id, { status: "ready" })
  } // 4 ready, cap 4: 3 more workers, the 4th ticket waits for a free one
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(s.peak(), 4, "three more workers started while the tick ran")
  release()
  await run
  assert.equal(s.built.length, 5, "the fifth ticket is taken by a worker that finished")
  assert.equal(s.db.prepare("SELECT 1 FROM kv WHERE k='lock'").get(), undefined)
})

test("worker cap: a gate that stops a worker keeps the tick from adding more", async () => {
  setConfig({ ...config(), builders: { max: 4, maxQuietHours: 4, minFreePct: 0, maxLoadPerCore: 64, maxSwapGb: 1024, rescanSeconds: 0.02 }, build: { minFreeGb: 0 }, coach: { enabled: false } })
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const s = setup(1, () => gate)
  const run = logs(() => tick(s.db, s.deps))
  await new Promise((r) => setTimeout(r, 30))
  setConfig({ ...config(), build: { minFreeGb: 1e9 } }) // no disk can satisfy this: the next worker's disk gate says no
  const { id } = addTicket(s.db, { project: "tally", title: "Late" })
  setTicket(s.db, id, { status: "ready" })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(s.peak(), 1, "no second builder while the disk gate holds")
  release()
  const out = await run
  assert.match(out, /disk:/)
  assert.deepEqual(s.built, [s.ids[0]])
})

test("worker cap: a worker stopped by the usage gate is replaced once the gate allows again, while another build still runs", async () => {
  rescanFast()
  let over = false
  const releases: Record<number, () => void> = {}
  const s = setup(2, (id) => new Promise<void>((r) => (releases[id] = r)))
  s.deps.usage = () => ({ fiveUsed: over ? 99 : 5, weekUsed: 5, weekMsToReset: 3 * 86_400_000, fiveMsToReset: 3_600_000 })
  const run = logs(() => tick(s.db, s.deps))
  let out = ""
  try {
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(s.peak(), 2, "two builds running")
    over = true
    releases[s.ids[0]]() // its worker loops, finds the gate shut and stops
    await new Promise((r) => setTimeout(r, 40))
    for (const i of [1, 2, 3, 4]) {
      const { id } = addTicket(s.db, { project: "tally", title: `Late ${i}` })
      setTicket(s.db, id, { status: "ready" })
    }
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(s.built.length, 2, "nothing starts while the gate is shut")
    over = false
    await new Promise((r) => setTimeout(r, 100))
    assert.ok(s.built.length > 2, "builders start again without waiting for the running build to end")
  } finally {
    over = false
    const drain = setInterval(() => {
      for (const id of s.built) releases[id]?.()
    }, 10) // let every build end, pass or fail
    out = await run
    clearInterval(drain)
  }
  assert.equal((out.match(/\] stops: /g) ?? []).length, 1, "the shut gate stopped one worker; the top-up did not start workers just to stop them each rescan")
})

test("crash: the ticket is marked failed, a fix ticket is filed once, and the worker moves on", async () => {
  capAt(1)
  const s = setup(3, async (id) => {
    if (id !== s.ids[2]) throw new Error("same boom")
  })
  const out = await logs(() => tick(s.db, s.deps))
  for (const id of s.ids) assert.ok(s.built.includes(id), `#${id} was built: the crash of the first did not stop the rest`) // the fix ticket (priority 95) is taken next, and crashes the same way
  for (const id of s.ids.slice(0, 2)) {
    const t = getTicket(s.db, id)!
    assert.equal(t.status, "failed")
    assert.equal(t.note, "crashed: same boom")
  }
  assert.equal(getTicket(s.db, s.ids[2])!.status, "shipped")
  assert.match(out, /crashed, marked failed, moving on: same boom/)
  const fixes = s.db.prepare("SELECT id, priority FROM tickets WHERE project='dobby' AND title=?").all("Fix Dobby crash: same boom") as { id: number; priority: number }[]
  assert.equal(fixes.length, 1, "one fix ticket per distinct error")
  assert.equal(fixes[0].priority, 95)
})

test("crash: Claude signed out or not started puts the ticket back untouched and stops the worker, with no fix ticket", async () => {
  for (const msg of ["Claude did not start: spawn claude ENOENT", "Claude is signed out: run claude login"]) {
    capAt(1)
    const s = setup(3, async () => {
      throw new Error(msg)
    })
    const out = await logs(() => tick(s.db, s.deps))
    assert.deepEqual(s.built, [s.ids[0]], "the worker stopped after the first")
    const t = getTicket(s.db, s.ids[0])!
    assert.equal(t.status, "ready")
    assert.equal(t.note, msg)
    assert.match(out, /ticket put back, worker stops/)
    assert.equal((s.db.prepare("SELECT count(*) n FROM tickets WHERE project='dobby'").get() as { n: number }).n, 0)
  }
})

test("crash: a fix ticket whose PR branch is gone is declined, not failed", async () => {
  capAt(1)
  const s = setup(0)
  const { id } = addTicket(s.db, { project: "tally", title: "Fix on a PR", onto: "tally-pr-1" })
  setTicket(s.db, id, { status: "ready" })
  const g = (() => ({
    getState: async () => ({ next: [] }),
    invoke: async () => {
      throw new Error("couldn't find remote ref tally-pr-1")
    },
  })) as unknown as NonNullable<Deps["graph"]>
  const t = nextTicket(s.db)!
  await logs(async () => assert.equal(await buildTicket(s.db, t, "w1", "test", { ...s.deps, graph: g }), "ok"))
  assert.equal(getTicket(s.db, id)!.status, "declined")
})

test("buildTicket: a ticket another process claimed is not started twice; a never-onboarded project is onboarded first", async () => {
  capAt(1)
  const s = setup(2)
  const [a, b] = s.ids
  setTicket(s.db, a, { status: "running" }) // claimTicket only takes a ready ticket
  const ta = { ...getTicket(s.db, a)! } as NonNullable<ReturnType<typeof nextTicket>>
  assert.match(await logs(async () => assert.equal(await buildTicket(s.db, ta, "w1", "t", s.deps), "ok")), /already running in another process/)
  assert.deepEqual(s.built, [])

  s.db.prepare("DELETE FROM kv WHERE k='onboarded:tally'").run()
  const tb = nextTicket(s.db)!
  assert.equal(tb.id, b)
  await logs(async () => assert.equal(await buildTicket(s.db, tb, "w1", "t", s.deps), "stop"))
  assert.deepEqual(s.onboarded, ["tally"])
  assert.equal(getTicket(s.db, b)!.status, "ready", "back in the queue for after onboarding")
  assert.equal(s.db.prepare("SELECT 1 FROM kv WHERE k=?").get(`build:${b}`), undefined, "no claim is left behind")
})

const rescanFast = () =>
  setConfig({ ...config(), builders: { max: 4, maxQuietHours: 4, minFreePct: 0, maxLoadPerCore: 64, maxSwapGb: 1024, rescanSeconds: 0.02 }, build: { minFreeGb: 0 }, coach: { enabled: false } })

test("hand retry: a ticket this run already tried is claimed again on the next rescan", async () => {
  rescanFast()
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let a = 0
  const s = setup(2, async (id) => {
    if (id === s.ids[1]) return gate // keeps the run alive
    a++
    setTicket(s.db, id, a === 1 ? { status: "failed", note: "boom" } : { status: "shipped" })
  })
  const run = logs(() => tick(s.db, s.deps))
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(getTicket(s.db, s.ids[0])!.status, "failed")
  const { queueTicket } = await import("../src/lib.ts")
  assert.match(queueTicket(s.db, s.ids[0]), /queued/)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(a, 2, "the same run took #A again after the hand retry")
  assert.equal(getTicket(s.db, s.ids[0])!.status, "shipped")
  assert.equal(s.db.prepare("SELECT 1 FROM kv WHERE k=?").get(`hand-requeued:${s.ids[0]}`), undefined, "the claim used up the mark")
  release()
  await run
})

test("automatic requeue inside a run keeps the skip: no loop", async () => {
  rescanFast()
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let a = 0
  const s = setup(2, async (id) => {
    if (id === s.ids[1]) return gate
    a++
    setTicket(s.db, id, { status: "ready", note: "retrying once: flaky" }) // the graph puts it back by itself
  })
  const run = logs(() => tick(s.db, s.deps))
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(a, 1, "tried once, not again in the same run")
  release()
  await run
})
