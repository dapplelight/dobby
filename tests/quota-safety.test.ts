// Quota and money safety (#2214), end to end with fake Claude runs: no real usage is spent. The tick runs for real against an
// in-memory db; the usage reading is a model that each fake build adds to only when it finishes (the real reading lags the same way).
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-quota-`)
process.env.HOME = dir
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_CONFIG = `${dir}/cfg/config.json` // no projects: the Lead, PM and program steps have nothing to run
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/data`, { recursive: true })
mkdirSync(`${dir}/projects`, { recursive: true })
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open, logRun } = await import("../src/db.ts")
const L = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")
const { tick, allowed, gateNow, UNCONFIRMED } = await import("../src/tick.ts")
const S = await import("../src/savings.ts")
const A = await import("../src/actions.ts")
const { weekCapLine, WEEK_CAP_QUESTION } = await import("../src/setup-steps.ts")
const { setupWorktree } = await import("../src/graphs/ticket.ts")
const { run } = await import("../src/graphs/review.ts")
type Deps = Parameters<typeof tick>[1]
type DB = ReturnType<typeof open>

const H = 3_600_000
const base = config()
/** Six builders by day and night, machine floors off (the real machine must not decide these), quick rescans. */
const cfg = (pacing: Record<string, unknown> = {}) =>
  setConfig({
    ...base,
    pacing: { plan: "max20x", ...pacing },
    builders: { max: 6, maxQuietHours: 6, minFreePct: 0, maxLoadPerCore: 64, maxSwapGb: 1024, rescanSeconds: 0.05 },
    build: { minFreeGb: 0 },
    scout: { enabled: false },
  } as never)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function quiet<T>(f: () => Promise<T>): Promise<{ out: T; log: string }> {
  const lines: string[] = [],
    real = console.log
  console.log = (...a: unknown[]) => void lines.push(a.join(" "))
  try {
    return { out: await f(), log: lines.join("\n") }
  } finally {
    console.log = real
  }
}

/**
 * A fresh db with `n` ready tickets and a usage model. Each fake build records the reading and the builds running when it started,
 * then adds `cost` to the model when it ends. `override` = the one-window 5-hour cap (the keep-building button), so the test picks the cap.
 */
function world(n: number, m: { five: number; week: number }, cost: { five: number; week: number }, override?: number) {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('onboarded:tally', '1')").run()
  if (override !== undefined) db.prepare("INSERT INTO kv VALUES ('budget:override', ?)").run(JSON.stringify({ until: Date.now() + H, cap: override }))
  for (let i = 0; i < n; i++) {
    const { id } = L.addTicket(db, { project: "tally", title: `Ticket ${i}` })
    L.setTicket(db, id, { status: "ready" })
  }
  const starts: { five: number; week: number; running: number }[] = []
  let running = 0
  const graph = (() => ({
    getState: async () => ({ next: [] as string[] }),
    invoke: async (_in: unknown, c: { configurable: { thread_id: string } }) => {
      const id = Number(c.configurable.thread_id.slice("ticket-".length))
      starts.push({ ...m, running: running++ })
      await sleep(20) // a fake Claude run: spends nothing real
      m.five += cost.five
      m.week += cost.week
      running--
      logRun(db, { project: "tally", kind: "build", ticket: id, ok: true, cost_usd: 0 })
      L.setTicket(db, id, { status: "shipped" })
      return { log: [`built #${id}`] }
    },
  })) as unknown as NonNullable<Deps["graph"]>
  const usage = () => ({ fiveUsed: m.five, weekUsed: m.week, weekMsToReset: 3 * 24 * H, fiveMsToReset: H })
  const deps: Deps = { onboard: async () => {}, usage, graph, dist: () => ({ line: "", restart: false }), rebuildDue: () => false }
  return { db, deps, starts, m }
}

test("H: no run starts while the gate says no", async (ctx) => {
  ctx.after(() => setConfig(base))
  cfg()
  const w = world(3, { five: 70, week: 10 }, { five: 1, week: 0.1 }, 70) // 5-hour at the cap
  const { log } = await quiet(() => tick(w.db, w.deps))
  assert.equal(w.starts.length, 0, log)
  assert.match(log, /skip: /)
  // usage can't be read: nothing new starts, and the gate says why
  cfg()
  const blindW = world(2, { five: 0, week: 0 }, { five: 1, week: 0.1 })
  blindW.deps.usage = () => null
  const b = await quiet(() => tick(blindW.db, blindW.deps))
  assert.equal(blindW.starts.length, 0, b.log)
  assert.match(b.log, new RegExp(UNCONFIRMED.replace(/'/g, ".")))
})

test("H: weekly use never passes the cap with six builders starting together", async (ctx) => {
  ctx.after(() => setConfig(base))
  cfg({ weekCap: 50 })
  // each build really costs what a running build is held at (pacing.weekPerBuild, 0.5): the reading only shows it when the build ends
  const w = world(12, { five: 5, week: 48 }, { five: 1, week: 0.5 }, 90)
  const { log } = await quiet(() => tick(w.db, w.deps))
  assert.ok(w.starts.length > 0, log)
  assert.ok(w.m.week <= 50, `weekly ended at ${w.m.week}%, over the 50% cap\n${log}`)
  assert.ok(
    w.starts.every((s) => s.week + s.running * 0.5 < 50),
    "every build started with room for itself and the ones still running",
  )
  // the old behaviour (running builds not counted) would have started all six at 48%: 48 + 6 x 0.5 = 51
  assert.ok(Math.max(...w.starts.map((s) => s.running)) < 6)
})

test("H: 5-hour overshoot is at most one costly build per worker", async (ctx) => {
  ctx.after(() => setConfig(base))
  cfg()
  const cost = 8 // a costly build: more than the 5% a running build is held at
  const w = world(12, { five: 50, week: 10 }, { five: cost, week: 0.8 }, 60)
  const { log } = await quiet(() => tick(w.db, w.deps))
  const peak = Math.max(...w.starts.map((s) => s.running)) + 1
  assert.ok(w.starts.length > 0, log)
  assert.ok(
    w.starts.every((s) => s.five < 60),
    "no build started at or over the cap",
  )
  assert.ok(w.m.five - 60 <= cost * peak, `5-hour ended at ${w.m.five}% with ${peak} worker(s) at once`)
  assert.ok(peak <= 2, `held builds (5% each) leave room for two from 50% under a 60% cap, not six (peak ${peak})`)
})

test("H: nothing runs at 100% of either window, whatever the caps or the keep-building override say", async (ctx) => {
  ctx.after(() => setConfig(base))
  cfg({ weekCap: 100, nearResetMax: 100 })
  for (const m of [
    { five: 100, week: 10 },
    { five: 10, week: 100 },
  ]) {
    const w = world(2, m, { five: 1, week: 0.1 }, 100)
    const { log } = await quiet(() => tick(w.db, w.deps))
    assert.equal(w.starts.length, 0, log)
  }
  const u = (five: number, week: number) => ({ fiveUsed: five, weekUsed: week, weekMsToReset: 3 * 24 * H, fiveMsToReset: H })
  assert.equal(L.budgetAllows(u(100, 0), 12, 100, 0.1, 100, 0).ok, false)
  assert.equal(L.budgetAllows(u(0, 100), 12, 100, 0.1, 100, 0).ok, false)
  assert.equal(L.budgetAllows(u(99, 0), 12, 100, 0.1, 100, 0).ok, true, "just under is still allowed when the owner raised every cap")
  // a run's next step (a ticket's tester, a review) also stops once the last real reading says 100%: the fake Claude is never called
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('usage:good', ?)").run(JSON.stringify({ ...u(30, 100), at: Date.now() }))
  let called = 0
  const r = await L.claude(db, { project: "tally", kind: "check", model: "haiku", prompt: "x" }, (async () => (called++, { ok: true, text: "done" })) as never, async () => {})
  assert.equal(called, 0)
  assert.equal(r.ok, false)
  assert.ok(L.outOfUsage(r), "worded as out of usage, so callers stop and put the work back")
})

test("A: keep-building stops at 90%; an old 100% override reads as 90; the near-reset raise tops out at nearResetMax", () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('budget:override', ?)").run(JSON.stringify({ until: Date.now() + H, cap: 100 }))
  assert.equal(L.capOverride(db), 90)
  assert.deepEqual(L.keepGoingCaps(50, false), [70, 80, 90])
  assert.deepEqual(L.keepGoingCaps(90, false), [])
  // two minutes before the window resets, with lots of the week left: the raise used to reach 100
  const u = { fiveUsed: 10, weekUsed: 5, weekMsToReset: 3 * 24 * H, fiveMsToReset: 120_000 }
  assert.ok(L.paceCap(u, true, 0.1, 95) <= 90)
  assert.ok(L.paceCap(u, true, 0.1, 95, 100) > 90, "nearResetMax 100 is the old behaviour")
})

test("A: can't confirm usage is under the cap = nothing starts; pacing.unconfirmed fallback paces blind as before", (ctx) => {
  ctx.after(() => setConfig(base))
  cfg()
  const db = open(":memory:")
  const g = allowed(db, null)
  assert.deepEqual([g.ok, g.why], [false, UNCONFIRMED])
  assert.equal(allowed(db, { fiveUsed: 1, weekUsed: 1, weekMsToReset: H, fiveMsToReset: H, estimatedFrom: Date.now() } as never).ok, false, "an estimate is not a reading")
  cfg({ unconfirmed: "fallback" })
  assert.notEqual(allowed(db, null).why, UNCONFIRMED)
})

test("B: running builds count against both caps", () => {
  const u = { fiveUsed: 50, weekUsed: 48, weekMsToReset: 3 * 24 * H, fiveMsToReset: H }
  assert.equal(L.budgetAllows(u, 12, 90, 0.1, 50, 0).ok, true)
  assert.equal(L.budgetAllows(u, 12, 90, 0.1, 50, 4).ok, false, "48% + 4 running x 0.5 reaches the 50% cap")
  assert.equal(L.budgetAllows({ ...u, weekUsed: 10 }, 12, 60, 0.1, 50, 2).ok, false, "50% + 2 running x 5 reaches the 60% cap")
  const db = open(":memory:")
  const { id } = L.addTicket(db, { project: "tally", title: "Running elsewhere" })
  L.setTicket(db, id, { status: "running" })
  assert.equal(L.runningBuilds(db), 0, "a running ticket with no live builder (crash, reboot) holds no cap")
  L.setBuildClaim(db, id)
  assert.equal(L.runningBuilds(db), 1, "a build another process runs (dobby run) counts too")
})

test("C: new installs ask for the weekly cap, start at 95, and --yes says so; a cap already set is kept", () => {
  assert.equal(WEEK_CAP_QUESTION, "How much of your weekly Claude use can Dobby have? The rest stays yours.")
  assert.equal(weekCapLine(undefined, true), "Dobby can use up to 95% of your weekly Claude use. Change it: dobby config set pacing.weekCap <percent>")
  assert.equal(weekCapLine(80, true), "Kept your weekly cap: 80%")
  assert.equal(weekCapLine(undefined, false), "")
  assert.equal(L.weekCapSetting(), config().pacing?.weekCap ?? 95)
})

test("D: a fresh install spends nothing until work is queued: no planning, Engineering Manager or Scout", async (ctx) => {
  ctx.after(() => setConfig(base))
  cfg()
  const w = world(0, { five: 0, week: 0 }, { five: 1, week: 0.1 })
  const { id } = L.addTicket(w.db, { project: "tally", title: "An idea in the backlog" })
  L.setTicket(w.db, id, { status: "backlog" })
  assert.equal(L.getTicket(w.db, id)!.status, "backlog")
  const { log } = await quiet(() => tick(w.db, w.deps))
  assert.match(log, /planning waits: nothing has been queued yet/)
  assert.doesNotMatch(log, /process roles wait|lead|scout/i)
  assert.equal(L.getTicket(w.db, id)!.status, "backlog", "the Engineering Manager did not promote it")
  assert.equal(L.workQueued(w.db), false)
  L.setTicket(w.db, id, { status: "ready" })
  assert.equal(L.workQueued(w.db), true)
  L.setTicket(w.db, id, { status: "backlog" })
  assert.equal(L.workQueued(w.db), true, "once work was queued, planning stays on")
  cfg({ idleUntilQueued: false })
  assert.equal(L.workQueued(open(":memory:")), true, "pacing.idleUntilQueued false = the old behaviour")
})

test("F: evals, benchmarks and the deploy fix use the builders' gate", (ctx) => {
  ctx.after(() => setConfig(base))
  cfg()
  // no reading here: the same answer the builders get
  assert.deepEqual(gateNow(open(":memory:")), allowed(open(":memory:"), null))
})

test("G: over budget: the card's four buttons; Give it 50% more once, from the saved branch and notes; the second time no raise", (ctx) => {
  ctx.after(() => setConfig(base))
  setConfig({
    ...base,
    pacing: { plan: "max20x" },
    sizes: [
      { name: "M", action: "build", tier: "medium", estimatePct: 3, builds: 4, budget: 3 },
      { name: "L", action: "split", tier: "large", estimatePct: 8, builds: 4, budget: 8 },
    ],
  } as never)
  const db = open(":memory:")
  const { id } = L.addTicket(db, { project: "tally", title: "Reports export", size: "M" })
  L.setTicket(db, id, { status: "running", branch: `dobby/${id}` })
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true, cost_usd: 26 * 3 })
  const t = { id, size: "M", project: "tally" }
  assert.match(S.overBudget(db, t), /^over its budget/)
  const card = S.overBudgetCard(id, S.budgetState(db, t)!, "M", `dobby/${id}`)
  assert.equal(card.text, `used 3.00% of the week, this ticket's cap is 3% (size M). Work so far is saved on dobby/${id}.`)
  assert.deepEqual(
    card.buttons.map((b) => b.text),
    ["➕ Give it 50% more", "✂️ Split the rest", "🙋 Take over", "✖️ Drop"],
  )
  assert.deepEqual(
    card.buttons.map((b) => b.data),
    [`budgetmore ${id}`, `splitrest ${id}`, `takeover ${id}`, `decline ${id}`],
  )
  L.setTicket(db, id, { status: "failed", note: `needs you: ${S.overBudget(db, t)}` })
  db.prepare("INSERT INTO kv VALUES (?, 'notes from the last run')").run(`handoff:${id}`)
  assert.equal(A.budgetMoreText(db, id), `Giving #${id} up to 4.5% and resuming from its saved branch…`)
  assert.equal(L.getTicket(db, id)!.status, "ready")
  assert.equal(L.getTicket(db, id)!.branch, `dobby/${id}`, "the saved branch is kept")
  assert.equal((db.prepare("SELECT v FROM kv WHERE k=?").get(`handoff:${id}`) as { v: string }).v, "notes from the last run", "the handoff notes wait for the resumed build")
  assert.equal(S.overBudget(db, t), "", "what it spent still counts, against the raised cap")
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true, cost_usd: 26 * 1.5 })
  L.setTicket(db, id, { status: "failed", note: `needs you: ${S.overBudget(db, t)}` })
  const again = S.overBudgetCard(id, S.budgetState(db, t)!, "M", `dobby/${id}`)
  assert.deepEqual(
    again.buttons.map((b) => b.text),
    ["✂️ Split the rest", "🙋 Take over", "✖️ Drop"],
  )
  assert.match(again.text, /Already had 50% more once\.$/)
  assert.match(A.budgetMoreText(db, id), /already had 50% more once/)
  assert.equal(A.splitRestText(db, id), `Sending the rest of #${id} to the Engineering Manager to split…`)
  assert.deepEqual([L.getTicket(db, id)!.status, L.getTicket(db, id)!.size], ["backlog", "L"])
})

test("G: the resumed build starts from the saved branch", async () => {
  const g = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" })
  const root = mkdtempSync(`${dir}/resume-`)
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  writeFileSync(`${repo}/a.txt`, "a")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "a")
  g(repo, "push", "-q", "origin", "HEAD:main")
  // the over-budget stop: the work so far is committed on the ticket's branch and its worktree removed (nothing pushed)
  g(repo, "worktree", "add", "-q", "-b", "dobby/7", `${root}/wt-first`, "main")
  writeFileSync(`${root}/wt-first/half.txt`, "half done")
  g(`${root}/wt-first`, "add", ".")
  g(`${root}/wt-first`, "commit", "-qm", "dobby #7: work so far (over budget)")
  const saved = g(repo, "rev-parse", "dobby/7").stdout
  g(repo, "worktree", "remove", "--force", `${root}/wt-first`)
  // Give it 50% more puts the ticket back with its branch, so the build prepares a worktree on that branch, not a fresh one from main
  assert.equal(await setupWorktree(run, { repo, wt: `${root}/wt-resume`, branch: "dobby/7", base: "main", install: "true", fresh: false }, () => ({ ok: true, out: "" })), "")
  assert.equal(g(`${root}/wt-resume`, "rev-parse", "HEAD").stdout, saved)
  assert.equal(spawnSync("cat", ["half.txt"], { cwd: `${root}/wt-resume`, encoding: "utf8" }).stdout, "half done")
})
