// One count, one selector: Home, Team, the switcher and Activity read the same numbers. Plus the plain-words helpers rows lean on.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-counts-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.txt`
const { activeOpen, needsYouByProject, openByProject, rowsByTicket, shippedDays, shippedTotal, sumOf } = await import("../dashboard/design/counts.ts")
const { groupInbox } = await import("../dashboard/design/inbox.ts")
const { cleanNote, codePaths, plainError, resultState, share, shortPaths } = await import("../dashboard/design/format.ts")
const { weekShare } = await import("../src/spend.ts")
const { ticketDetail } = await import("../src/dashboard.ts")
const { windowStart, zonedDay } = await import("../src/config.ts")
const { open, timeline } = await import("../src/db.ts")
const { reviewTrace, ticketTrace } = await import("../src/trace.ts")
const { activityPage } = await import("../src/activity.ts")

const row = (project: string, kind: string, id: number | null, age = "1h") => ({ project, kind, id, age, title: "t", status: "", detail: null, offers: [] }) as never

test("needs-you per project counts the rows Home lists: paused projects fold away, and parked rows (the server leaves them out of rows) are not counted", () => {
  const s = {
    needsMe: [],
    inbox: { rows: [row("a", "merge", 1), row("a", "decide", 2), row("b", "deploy", null), row("c", "merge", 3)], parked: [row("a", "decide", 4, "30d")], staleDays: 14 },
  } as never
  const m = needsYouByProject(s, new Set(["c"]))
  assert.deepEqual(
    [...m],
    [
      ["a", 2],
      ["b", 1],
    ],
  )
  assert.equal(sumOf(m), 3)
  assert.equal(
    sumOf(m, (p) => p === "a"),
    2,
  )
  assert.equal(groupInbox(s, new Set(["c"])).parkedRows.length, 1)
  assert.equal(groupInbox(s, new Set(["c"])).count, 3)
  assert.deepEqual(
    [...openByProject({ ...(s as object), queue: { order: [], parked: [] }, working: [] } as never)],
    [
      ["a", 3],
      ["c", 1],
    ],
  ) // a parked ticket is still open work
})

test("open per project counts each ticket once across queue, backlog, running and the inbox", () => {
  const s = {
    queue: {
      order: [{ project: "a", id: 1 }],
      parked: [
        { project: "a", id: 2 },
        { project: "b", id: 3 },
      ],
    },
    working: [{ project: "a", id: 1 }],
    inbox: { rows: [row("a", "merge", 2), row("b", "deploy", null)] },
  } as never
  assert.deepEqual(
    [...openByProject(s)],
    [
      ["a", 2],
      ["b", 1],
    ],
  )
  // Work and Team print one "open" total: active projects only (not paused, not test)
  assert.equal(activeOpen(s, { paused: new Set(["b"]), test: new Set() }), 2)
  assert.equal(activeOpen(s, { paused: new Set(), test: new Set() }), 3)
})

test("shipped bars and their header total are the same numbers, scoped or not", () => {
  const s = {
    outcomes: {
      perDay: [
        { day: "d1", n: 3, by: { a: 2, b: 1 } },
        { day: "d2", n: 1, by: { b: 1 } },
      ],
    },
  } as never
  assert.equal(shippedTotal(shippedDays(s, [])), 4)
  assert.deepEqual(
    shippedDays(s, ["b"]).map((d) => d.n),
    [1, 1],
  )
  assert.equal(shippedTotal(shippedDays(s, ["a"])), 2)
})

test("activity rows group by ticket; an event without a ticket is its own row", () => {
  const rows = rowsByTicket([
    { id: "1", ticket: 5 },
    { id: "2", ticket: 5 },
    { id: "3", ticket: null },
    { id: "4", ticket: null },
  ])
  // review rounds of a PR no ticket made fold into one row per PR
  assert.deepEqual(
    rowsByTicket([
      { id: "a", ticket: null, kind: "review", ref: "signet PR 139" },
      { id: "b", ticket: null, kind: "review", ref: "signet PR 139" },
      { id: "c", ticket: null, kind: "review", ref: "signet PR 140" },
    ]).map((r) => r.length),
    [2, 1],
  )
  assert.deepEqual(
    rows.map((r) => r.length),
    [2, 1, 1],
  )
})

test("an N-day window starts at midnight of the oldest bar's day", () => {
  const now = Date.parse("2026-11-18T13:00:00Z"),
    s = windowStart(7, now)
  assert.equal(zonedDay(s), zonedDay(now - 6 * 86_400_000))
  assert.notEqual(zonedDay(s - 1), zonedDay(s))
})

test("plain words: share, errors, paths and result states", () => {
  assert.equal(share(72, 72), "100%")
  assert.equal(share(1, 0), "–")
  assert.equal(plainError("error Error: EPERM: operation not permitted, unlink '/Users/x/projects/p/a.js'"), "Permission denied (EPERM) on ~/projects/p/a.js")
  assert.equal(shortPaths("in /Users/x/projects/d/.claude/worktrees/ab/src/a.ts"), "in src/a.ts")
  assert.ok(!cleanNote("ENOENT: no such file or directory, open '/Users/n/x.json'").includes("/Users/"))
  assert.equal(resultState("Merged", false), "merged")
  assert.equal(resultState("Needed changes", false), "wait")
  assert.equal(resultState("Failed 9 times in a row", true), "fail")
  assert.equal(resultState("Passed", false), "pass")
  assert.equal(codePaths("Edit src/__tests__/a_b.ts and/or MAX_RETRY; keep `x_y`."), "Edit `src/__tests__/a_b.ts` and/or `MAX_RETRY`; keep `x_y`.")
})

test("a deploy that keeps failing is a problem in Activity until a good deploy clears it", () => {
  const db = open(`${dir}/a.db`),
    now = Date.now()
  db.prepare("INSERT INTO kv (k, v) VALUES (?, ?), (?, ?), (?, ?)").run("deploy:fails:shop", "3", "deploy:at:shop", String(now - 60_000), "deploy:why:shop", "build failed")
  const p = activityPage(db, { now, since: now - 3_600_000, kind: "problems" })
  assert.equal(p.counts.problems, 1)
  assert.equal(p.events[0].result, "Failed 3 times in a row")
  assert.match(p.events[0].text, /shop failed: build failed/)
  db.prepare("DELETE FROM kv WHERE k LIKE 'deploy:%'").run()
  assert.equal(activityPage(db, { now, since: now - 3_600_000, kind: "problems" }).counts.problems, 0)
})

test("one share of the week: Usage rows and Team read the same week and scale", () => {
  const db = open(`${dir}/w.db`),
    now = Date.now()
  const run = (project: string, kind: string, usd: number, h: number) =>
    db.prepare("INSERT INTO runs (at,project,kind,ok,cost_usd) VALUES (?,?,?,1,?)").run(new Date(now - h * 3_600_000).toISOString(), project, kind, usd)
  run("a", "build", 30, 2)
  run("b", "review", 10, 2)
  run("a", "build", 99, 24 * 6) // the last one is before this plan week started
  const w = weekShare(db, now, { five: { used: 5, resetsAt: null }, week: { used: 40, cap: 90, resetsAt: now + 2 * 86_400_000 } })
  assert.equal(w.total, 40)
  assert.equal(
    w.pctsOf([30, 10]).reduce((a, b) => a + b, 0),
    w.dobbyPct,
  )
  // no week reported: the last 7 days still split, so Usage can show who used it in dollars
  assert.equal(weekShare(db, now, null).total, 139)
})

test("one cost per ticket: a review step that mirrors its run counts once, and Facts and Steps agree", () => {
  const db = open(`${dir}/c.db`),
    at = (ms: number) => new Date(ms).toISOString(),
    t0 = Date.now() - 3_600_000
  db.prepare("INSERT INTO tickets (id,project,title,status,note,created_at,updated_at) VALUES (7,'shop','Fix it','shipped','https://github.com/acme/shop/pull/9',?,?)").run(at(t0), at(t0 + 600_000))
  db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,duration_ms,cost_usd) VALUES (?,?,?,?,1,?,?)").run(at(t0 + 100_000), "shop", "build", 7, 60_000, 0.5)
  db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,duration_ms,cost_usd) VALUES (?,?,?,?,1,?,?)").run(at(t0 + 300_000), "shop", "review", 7, 60_000, 0.25)
  db.prepare("INSERT INTO steps (at,ticket,kind,ok,duration_ms,cost_usd) VALUES (?,?,?,1,?,?)").run(at(t0 + 300_500), 7, "review", 60_500, 0.25)
  const d = ticketDetail(db, 7, Date.now())!
  assert.equal(d.runsUsd, 0.75)
  assert.equal(Math.round((d.trace?.usd ?? d.runsUsd) * 100) / 100, d.runsUsd)
})

test("the Team header counts the projects in view: ?p= narrows the open total", () => {
  const s = {
    queue: {
      order: [{ project: "a", id: 1 }],
      parked: [
        { project: "b", id: 3 },
        { project: "c", id: 4 },
      ],
    },
    working: [],
    inbox: { rows: [] },
  } as never
  const sets = { paused: new Set<string>(), test: new Set<string>() }
  assert.equal(activeOpen(s, sets), 3)
  assert.equal(
    activeOpen(s, sets, (p) => p === "a" || p === "b"),
    2,
  )
})

test("a step mirrors a same-kind run: both unlogged, or the same cost within float noise", () => {
  const db = open(`${dir}/m.db`),
    at = (ms: number) => new Date(ms).toISOString(),
    t0 = Date.now() - 3_600_000
  db.prepare("INSERT INTO tickets (id,project,title,status,created_at,updated_at) VALUES (8,'shop','Two reviews','running',?,?)").run(at(t0), at(t0))
  db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,duration_ms,cost_usd) VALUES (?,?,?,?,1,?,NULL)").run(at(t0 + 100_000), "shop", "review", 8, 60_000)
  db.prepare("INSERT INTO steps (at,ticket,kind,ok,duration_ms,cost_usd) VALUES (?,?,?,1,?,NULL)").run(at(t0 + 105_000), 8, "review", 30_000)
  db.prepare("INSERT INTO steps (at,ticket,kind,ok,duration_ms,cost_usd) VALUES (?,?,?,1,?,?)").run(at(t0 + 400_000), 8, "build", 30_000, 0.1 + 0.2)
  db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,duration_ms,cost_usd) VALUES (?,?,?,?,1,?,?)").run(at(t0 + 401_000), "shop", "build", 8, 30_000, 0.3)
  assert.deepEqual(
    timeline(db, 8).map((s) => s.kind),
    ["review", "build"],
  ) // the null-cost step mirrors the null-cost run; the 0.1+0.2 step mirrors the 0.3 run
  db.prepare("INSERT INTO steps (at,ticket,kind,ok,duration_ms,cost_usd) VALUES (?,?,?,1,?,?)").run(at(t0 + 106_000), 8, "review", 30_000, 0.2)
  assert.deepEqual(
    timeline(db, 8).map((s) => s.kind),
    ["review", "review", "build"],
    "a costed step next to an unlogged run is its own step",
  )
})

test("a run that starts in a short inner stage and ends after it counts in that stage, not in none", () => {
  const db = open(`${dir}/t.db`),
    at = (ms: number) => new Date(ms).toISOString(),
    t0 = Date.now() - 3_600_000,
    MIN = 60_000
  db.prepare("INSERT INTO tickets (id,project,title,status,created_at,updated_at) VALUES (9,'shop','Long check','running',?,?)").run(at(t0), at(t0))
  db.prepare("INSERT INTO trace (ticket,type,name,at,end_at,ok) VALUES (9,'stage','build',?,?,1), (9,'stage','check',?,?,1)").run(at(t0), at(t0 + 30 * MIN), at(t0 + 2 * MIN), at(t0 + 3 * MIN))
  db.prepare("INSERT INTO telemetry (at,ticket,event,model,cost_usd) VALUES (?,9,'api_request','sonnet',0.01)").run(at(t0 + 2.5 * MIN))
  db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,duration_ms,cost_usd) VALUES (?,?,?,?,1,?,?)").run(at(t0 + 5 * MIN), "shop", "check", 9, 2.5 * MIN, 0.5) // 2.5 to 5 min: past the check stage's end
  const tr = ticketTrace(db, 9)!
  assert.equal(tr.stages.find((s) => s.name === "check")!.usd, 0.5)
  assert.equal(Math.round(tr.usd * 100) / 100, 0.5)
})

test("a repo name that is itself a project is never mapped away: a dobby ticket linking a shop PR leaves shop as shop", async () => {
  const db = open(`${dir}/r.db`),
    at = new Date().toISOString()
  const t = db.prepare("INSERT INTO tickets (id,project,title,status,note,created_at,updated_at) VALUES (?,?,?,'shipped',?,?,?)")
  t.run(31, "dobby", "Fix shop's import", "https://github.com/acme/shop/pull/4", at, at)
  t.run(32, "shop", "Budgets", "https://github.com/acme/shop/pull/5", at, at)
  t.run(33, "dobby", "Queue", "https://github.com/acme/dobby-private/pull/9", at, at)
  const { repoProjects } = await import("../src/db.ts")
  const m = repoProjects(db)
  assert.equal(m.has("shop"), false)
  assert.equal(m.get("dobby-private"), "dobby")
})

test("a review of a repo mapped to a project gets that project's config; an unmapped repo keeps its own name", async () => {
  const { mkdirSync } = await import("node:fs")
  const root = mkdtempSync(`${tmpdir()}/dobby-projects-`)
  mkdirSync(`${root}/dobby`)
  process.env.DOBBY_PROJECTS = root
  const { reviewProject } = await import("../src/graphs/review.ts")
  const run = (_c: string, _a: string[], cwd?: string) => (cwd?.endsWith("/dobby") ? { ok: true, out: "git@github.com:acme/dobby-private.git\n" } : { ok: false, out: "" })
  const ps = { dobby: { repo: `${root}/dobby`, base: "main", gates: { secrets: "enforce" } } } as never as Record<string, { gates?: unknown }>
  const name = reviewProject("acme/dobby-private", ps as never, run)
  assert.equal(name, "dobby")
  assert.deepEqual(ps[name].gates, { secrets: "enforce" }, "the gate config looked up by that name is dobby's")
  assert.equal(reviewProject("acme/elsewhere", ps as never, run), "elsewhere")
  assert.equal(ps.elsewhere, undefined, "no project config: the review runs as before")
  delete process.env.DOBBY_PROJECTS
})

test("a review call that falls outside every stage never lands in a wait stage, so its cost is kept", () => {
  const db = open(`${dir}/rw.db`),
    at = (ms: number) => new Date(ms).toISOString(),
    t0 = Date.now() - 3_600_000,
    MIN = 60_000,
    pr = "acme/x#1"
  db.prepare("INSERT INTO trace (ticket,type,name,at,end_at,ok,pr) VALUES (0,'stage','review round 1',?,?,1,?), (0,'wait','waiting for CI',?,?,1,?)").run(
    at(t0),
    at(t0 + MIN),
    pr,
    at(t0 + 5 * MIN),
    at(t0 + 10 * MIN),
    pr,
  )
  db.prepare("INSERT INTO telemetry (at,event,model,cost_usd,pr) VALUES (?,'api_request','sonnet',0.4,?)").run(at(t0 + 3 * MIN), pr)
  const tr = reviewTrace(db, pr)!
  assert.equal(Math.round(tr.usd * 100) / 100, 0.4)
})
