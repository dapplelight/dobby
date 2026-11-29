// Opt-in crash reports and usage stats (src/stats.ts): consent, what a payload may hold, crashes, transport. No network: fetch is replaced.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-stats-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_CONFIG = `${dir}/config.json`
;(mkdirSync(`${dir}/projects`),
  writeFileSync(
    process.env.DOBBY_CONFIG,
    JSON.stringify({
      paths: { projects: `${dir}/projects` },
      lessons: { enabled: true },
      chat: { commentary: true, usagePost: false },
      providers: { enabled: true, providers: { ollama: {}, "Hush-Relay-Corp": {} } },
      review: { provider: "external", external: "coderabbit" },
    }),
  )) // no scan of the real projects folder
process.env.DOBBY_SECRETS = `${dir}/keys.txt`
const { open } = await import("../src/db.ts")
const S = await import("../src/stats.ts")
const X = await import("../src/stats-schema.ts")
const { UserError } = await import("../src/actions.ts")

const ENDPOINT = "https://stats.example.workers.dev"
const ON = { crashes: true, usage: true, endpoint: ENDPOINT }
const ID = "6f1c2d3e-0000-4000-8000-000000000000"
let n = 0
/** A fresh world: its own database, config folder and data folder, and a fetch that records its calls. */
function world(cfg: object = ON, env: NodeJS.ProcessEnv = {}) {
  const base = `${dir}/w${n++}`
  mkdirSync(base, { recursive: true })
  const calls: { url: string; body: unknown[]; signal?: AbortSignal | null }[] = []
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), signal: init.signal })
    return new Response("{}", { status: 202 })
  }) as unknown as typeof fetch
  const o = { cfg, env, fetch: fetchFn, configDir: `${base}/cfg`, dataDir: `${base}/data`, now: Date.parse("2026-10-26T10:00:00Z") }
  return { db: open(":memory:"), o, calls, base }
}
const sent = (w: ReturnType<typeof world>) => w.calls.flatMap((c) => c.body) as { name: string; props?: Record<string, unknown> }[]

// ---- consent ----

test("nothing is on by default, and no answer is off", () => {
  assert.deepEqual(S.consent({ cfg: undefined, env: {} }), { crashes: false, usage: false })
  assert.deepEqual(S.consent({ cfg: { endpoint: ENDPOINT }, env: {} }), { crashes: false, usage: false })
})

test("DO_NOT_TRACK, DOBBY_STATS=off and CI force both off, whatever the config says", async () => {
  for (const env of [{ DO_NOT_TRACK: "1" }, { DOBBY_STATS: "off" }, { CI: "true" }]) {
    const w = world(ON, env)
    assert.equal(S.consent(w.o).usage, false)
    assert.equal(S.consent(w.o).crashes, false)
    S.record(w.db, "first_ticket", undefined, w.o)
    assert.equal(await S.flushUsage(w.db, w.o), "")
    assert.equal(await S.reportCrash(new Error("x"), "tick", w.db, w.o), false)
    assert.equal(w.calls.length, 0)
  }
  assert.equal(S.forcedOff({ DO_NOT_TRACK: "0" }), undefined, "DO_NOT_TRACK=0 is not a request")
})

test("init, Enter on both questions: both off, nothing queued, nothing sent, no id made", async () => {
  const w = world({})
  const saved: Record<string, boolean> = {}
  S.holdEvents()
  S.record(w.db, "setup_started", undefined, w.o)
  S.record(w.db, "setup_step", { step: "checks", ok: true }, w.o)
  const c = await S.askStats(
    w.db,
    async () => false,
    (k, v) => {
      saved[k] = v
    },
    w.o,
  )
  assert.deepEqual(saved, { "stats.crashes": false, "stats.usage": false })
  assert.deepEqual(c, { crashes: false, usage: false })
  assert.equal(w.db.prepare("SELECT 1 FROM kv WHERE k LIKE 'stats:%'").get(), undefined, "nothing queued")
  assert.equal(S.installId(w.o), undefined, "no id without a yes")
  S.record(w.db, "setup_done", undefined, w.o)
  assert.equal(await S.flushUsage(w.db, w.o), "")
  assert.equal(w.calls.length, 0)
})

test("a yes after the held funnel queues the held events and the next flush sends them", async () => {
  const w = world({})
  S.holdEvents()
  S.record(w.db, "setup_started", undefined, w.o)
  S.record(w.db, "setup_step", { step: "checks", ok: false, reason: "gh_signed_out" }, w.o)
  assert.equal(w.db.prepare("SELECT 1 FROM kv WHERE k='stats:queue'").get(), undefined, "held in memory, not in the database")
  const answers = [false, true] // crashes no, usage yes
  const c = await S.askStats(
    w.db,
    async () => answers.shift()!,
    () => {},
    w.o,
  )
  assert.deepEqual(c, { crashes: false, usage: true })
  assert.match(S.installId(w.o)!, /^[0-9a-f-]{36}$/)
  assert.match(await S.flushUsage(w.db, { ...w.o, cfg: { ...ON, crashes: false } }), /usage stats/)
  const names = sent(w).map((e) => e.name)
  assert.deepEqual(names.slice(0, 2), ["setup_started", "setup_step"])
  assert.ok(names.includes("heartbeat"))
  assert.deepEqual(sent(w)[1].props, { step: "checks", ok: false, reason: "gh_signed_out" })
})

test("stats on / off write the two keys; reset-id makes a new id", () => {
  const set: Record<string, boolean> = {},
    put = (k: string, v: boolean) => {
      set[k] = v
    }
  const w = world({})
  assert.match(S.setStats(true, "usage", put, w.o), /Usage stats: on/)
  assert.deepEqual(set, { "stats.usage": true })
  assert.match(S.setStats(false, undefined, put, w.o), /Crash reports and usage stats: off/)
  assert.deepEqual(set, { "stats.usage": false, "stats.crashes": false })
  assert.match(
    S.setStats(true, "everything", () => {}, w.o),
    /usage: dobby stats/,
  )
  const id = S.installId(w.o, true)
  assert.notEqual(S.resetId(w.o), id)
})

test("the dobby stats command: status, on, show, off, against a temp home", async () => {
  const home = `${dir}/home`
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home, DOBBY_DIR: `${dir}/cli-data`, DOBBY_CONFIG: `${dir}/cli-config.json`, DOBBY_SECRETS: `${dir}/cli-keys.txt`, DOBBY_STATS: "", DO_NOT_TRACK: "", CI: "" }
  // async: each CLI start costs ~0.4 s, so the reads that see the same state start together
  const run = (...a: string[]) =>
    new Promise<string>((resolve) => {
      const c = spawn(new URL("../bin/dobby", import.meta.url).pathname, a, { env, stdio: ["ignore", "pipe", "ignore"] })
      let out = ""
      c.stdout.setEncoding("utf8").on("data", (d) => (out += d))
      c.on("close", () => resolve(out))
    })
  assert.match(await run("stats"), /Crash reports: off\nUsage stats: off\nNothing is sent\./)
  assert.match(await run("stats", "on", "usage"), /Usage stats: on/)
  const [status, status2, show] = await Promise.all([run("stats"), run("stats"), run("stats", "show")])
  assert.match(status, /Usage stats: on/)
  assert.match(status2, /Sent to https:\/\/dobby-stats\./)
  assert.doesNotMatch(show, /not sent/)
  assert.deepEqual(JSON.parse(readFileSync(`${dir}/cli-config.json`, "utf8")), { stats: { usage: true } })
  assert.match(await run("stats", "off"), /off/)
  assert.match(await run("stats", "show"), /Usage stats are off/)
})

// ---- payload ----

test("every event validates against the schema, and an unknown field or value does not", async () => {
  const w = world()
  w.db
    .prepare("INSERT INTO tickets (project, title, status, created_at, updated_at, note) VALUES ('a', 't', 'shipped', ?, ?, 'https://github.com/o/r/pull/1')")
    .run("2026-10-26T09:00:00Z", "2026-10-26T09:30:00Z")
  const { events } = await S.nextUsage(w.db, w.o)
  assert.deepEqual(
    events.map((e) => e.name),
    ["first_ticket", "first_pr", "first_merge", "heartbeat"],
  )
  for (const e of events) assert.ok(X.Event.safeParse(e).success, e.name)
  const hb = events.at(-1) as unknown as { props: Record<string, unknown> }
  assert.deepEqual(
    Object.keys(hb.props)
      .filter((k) => k !== "test_coverage")
      .sort(),
    [
      "billing",
      "blocked_twice",
      "chat",
      "chat_backend",
      "chat_kinds",
      "commands",
      "conflicts",
      "connectors",
      "features",
      "findings",
      "first_merge_days",
      "gate_overrides",
      "health_fails",
      "install_age_days",
      "install_method",
      "merges_paused",
      "outcomes",
      "pace_holds",
      "pages",
      "plan",
      "projects",
      "providers",
      "review_auto",
      "review_rounds",
      "roles",
      "roles_on",
      "safety",
      "sent_back",
      "setup_auto_fixed",
      "shipped",
      "size_wrong",
      "skills",
      "stuck",
      "taps_answered",
      "week_cap",
    ],
  ) // test_coverage is left out: it depends on which project files the machine has
  const ok = { install: ID, v: "0.1.0", os: "linux", node: 24, day: "2026-10-26", name: "setup_done" }
  assert.ok(X.Event.safeParse(ok).success)
  assert.ok(!X.Event.safeParse({ ...ok, extra: 1 }).success, "unknown field")
  assert.ok(!X.Event.safeParse({ ...ok, os: "win32" }).success, "unknown value")
  assert.ok(!X.Event.safeParse({ ...ok, name: "setup_step", props: { step: "repos", ok: true, title: "x" } }).success, "unknown prop")
  assert.ok(!X.Event.safeParse({ ...ok, name: "crash", props: { kind: "TypeError", where: ["/Users/me/code/x.ts:1"], command: "tick" } }).success, "absolute path")
  assert.ok(!X.Event.safeParse({ ...ok, name: "heartbeat", props: {} }).success)
})

test("fuzz: titles, paths, URLs, emails and names in the state never appear in any payload", async () => {
  const w = world()
  const FUZZ = [
    "Fix Zebra checkout for Acme Corp",
    "/Users/jane/hidden-project",
    "https://internal.example.com/tok_abc123",
    "jane.doe@example.org",
    "sk-ant-ZZZZ-hidden",
    "jane-the-owner",
    "ledger-private-repo",
    "PR title with 'quotes' and \"more\"",
  ]
  const ins = w.db.prepare("INSERT INTO tickets (project, title, done_when, status, note, created_at, updated_at) VALUES (?, ?, ?, 'shipped', ?, ?, ?)")
  FUZZ.forEach((f, i) => ins.run(f, f, f, `https://github.com/${FUZZ[7 - i].replace(/\W/g, "")}/x/pull/${i + 1} ${f}`, "2026-10-26T08:00:00Z", "2026-10-26T09:00:00Z"))
  w.db.prepare("INSERT INTO reviews (repo, pr, sha, verdict, at) VALUES (?, 1, 'abc', 'fail', ?)").run("jane-the-owner/ledger-private-repo", "2026-10-25T00:00:00Z")
  for (const f of FUZZ) w.db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`misc:${f}`, f)
  w.db.prepare("INSERT INTO runs (at, project, kind, ok) VALUES (?, ?, 'builder', 1)").run("2026-10-26T09:00:00Z", FUZZ[0])
  for (const f of FUZZ) w.db.prepare("INSERT INTO runs (at, project, kind, ok) VALUES (?, ?, ?, 1)").run("2026-10-26T09:00:00Z", f, f) // a run kind that is not a role name
  const crash = Object.assign(new Error(`failed on ${FUZZ.join(" ")}`), { code: "E_X" })
  S.holdEvents()
  S.record(w.db, "setup_step", { step: "repos", ok: true }, w.o)
  S.releaseHeld(w.db, w.o)
  const { events } = await S.nextUsage(w.db, w.o)
  const text = JSON.stringify([...events, S.crashEvent(crash, FUZZ[1], ID, w.o)])
  for (const f of FUZZ) assert.ok(!text.includes(f) && !text.toLowerCase().includes(f.toLowerCase()), `payload holds ${f}`)
  for (const word of ["jane", "acme", "zebra", "ledger", "example", "hidden", "/users"]) assert.ok(!text.toLowerCase().includes(word), `payload holds ${word}`)
  S.installId(w.o, true)
  await S.flushUsage(w.db, w.o)
  assert.ok(w.calls.length > 0)
  const wire = JSON.stringify(w.calls) + readFileSync(`${w.base}/data/stats/sent.jsonl`, "utf8")
  for (const f of FUZZ) assert.ok(!wire.includes(f), `wire holds ${f}`)
})

test("show prints exactly what the next flush sends", async () => {
  const w = world()
  w.db.prepare("INSERT INTO tickets (project, title, status, created_at, updated_at) VALUES ('p', 't', 'ready', ?, ?)").run("2026-10-26T09:00:00Z", "2026-10-26T09:00:00Z")
  S.installId(w.o, true)
  const shown = JSON.parse((await S.showText(w.db, w.o)).split("payload:\n")[1])
  await S.flushUsage(w.db, w.o)
  assert.deepEqual(w.calls[0].body, shown)
  assert.match(await S.showText(w.db, { ...w.o, cfg: {} }), /Usage stats are off/)
})

// ---- crashes ----

test("a crash keeps only Dobby's own frames as relative paths, and never the message", () => {
  const root = new URL("../", import.meta.url).pathname
  const stack = [
    "Error: boom at /Users/jane/hidden-project and jane@example.org",
    `    at run (file://${root}src/cli.ts:120:5)`,
    `    at Object.<anonymous> (${root}src/lib.ts:45:9)`,
    `    at file://${root}node_modules/zod/lib/index.js:10:2`,
    "    at node:internal/modules/run_main:123:5",
    "    at user (/Users/jane/hidden-project/index.ts:3:1)",
  ].join("\n")
  assert.deepEqual(S.ownFrames(stack), ["src/cli.ts:120", "src/lib.ts:45"])
  const err = Object.assign(new TypeError("boom jane@example.org /Users/jane"), { stack })
  const ev = S.crashEvent(err, "tick", ID, world().o) as unknown as { props: Record<string, unknown> }
  assert.deepEqual(ev.props, { kind: "TypeError", where: ["src/cli.ts:120", "src/lib.ts:45"], command: "tick" })
  assert.ok(!JSON.stringify(ev).includes("jane"))
  assert.equal((S.crashEvent(new Error("x"), "Bad Command!", ID, world().o) as unknown as { props: { command: string } }).props.command, "unknown")
})

test("a UserError is not a crash; an unexpected error is, at most 10 a day", async () => {
  const w = world()
  S.installId(w.o, true)
  assert.equal(await S.reportCrash(new UserError("BAD_REQUEST", "no ticket"), "show", w.db, w.o), false)
  assert.equal(w.calls.length, 0)
  const results: boolean[] = []
  for (let i = 0; i < 12; i++) results.push(await S.reportCrash(new RangeError("x"), "tick", w.db, w.o))
  assert.equal(results.filter(Boolean).length, 10)
  assert.equal(w.calls.length, 10)
  assert.equal(await S.reportCrash(new RangeError("x"), "tick", w.db, { ...w.o, now: w.o.now + 86_400_000 }), true, "the next day counts again")
  const c = world({ crashes: false, usage: true, endpoint: ENDPOINT })
  assert.equal(await S.reportCrash(new RangeError("x"), "tick", c.db, c.o), false, "crash reports off = nothing, even with usage on")
})

// ---- transport ----

test("an empty endpoint sends nothing, even when both are on", async () => {
  const w = world({ crashes: true, usage: true, endpoint: "" })
  S.installId(w.o, true)
  w.db.prepare("INSERT INTO tickets (project, title, created_at, updated_at) VALUES ('p', 't', 'a', 'b')").run()
  await S.flushUsage(w.db, w.o)
  await S.reportCrash(new Error("x"), "tick", w.db, w.o)
  assert.equal(w.calls.length, 0)
  assert.equal(existsSync(`${w.base}/data/stats/sent.jsonl`), false)
  assert.match(S.statusText(w.o), /No endpoint is set yet/)
  const bad = world({ ...ON, endpoint: "ftp://x" })
  await S.flushUsage(bad.db, bad.o)
  assert.equal(bad.calls.length, 0, "only https (or localhost) endpoints")
})

test("a failing, throwing or timed-out fetch never throws, and nothing is retried", async () => {
  const failing = [
    async () => {
      throw new Error("offline")
    },
    () => {
      throw new Error("sync")
    },
    async () => new Response("no", { status: 500 }),
    (_u: string, i: RequestInit) => new Promise((_, rej) => i.signal!.addEventListener("abort", () => rej(new DOMException("timeout", "TimeoutError")))),
  ]
  for (const f of failing) {
    const w = world()
    S.installId(w.o, true)
    let calls = 0
    const o = {
      ...w.o,
      timeoutMs: 50,
      fetch: ((u: string, i: RequestInit) => {
        calls++
        return (f as (u: string, i: RequestInit) => Promise<Response>)(u, i)
      }) as unknown as typeof fetch,
    }
    const t = Date.now()
    const r = await Promise.race([S.reportCrash(new Error("x"), "tick", w.db, o), new Promise((r) => setTimeout(() => r("hung"), 5000))])
    assert.equal(r, false)
    assert.ok(Date.now() - t < 4500)
    assert.equal(calls, 1, "one try")
    await S.flushUsage(w.db, o)
  }
})

test("usage goes out once a day, with a 3 s timeout, and every payload is appended to sent.jsonl", async () => {
  const w = world()
  S.installId(w.o, true)
  assert.match(await S.flushUsage(w.db, w.o), /usage stats/)
  assert.equal(w.calls.length, 1)
  assert.equal(w.calls[0].url, `${ENDPOINT}/v1/events`)
  assert.ok(w.calls[0].signal instanceof AbortSignal)
  assert.equal(await S.flushUsage(w.db, w.o), "usage stats: 0 event(s)", "the same day: no second heartbeat")
  assert.equal(w.calls.length, 1, "nothing queued, nothing sent")
  await S.flushUsage(w.db, { ...w.o, now: w.o.now + 86_400_000 })
  assert.equal(w.calls.length, 2, "the next day sends again")
  const lines = readFileSync(`${w.base}/data/stats/sent.jsonl`, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.deepEqual(lines[0].events, w.calls[0].body)
  assert.match(S.sentLog(w.o), /"heartbeat"/)
  assert.equal(S.sentLog({ ...w.o, dataDir: `${w.base}/none` }), "Nothing has been sent.")
})

test("a funnel event is queued once per install", () => {
  const w = world()
  S.record(w.db, "first_ticket", undefined, w.o)
  S.record(w.db, "first_ticket", undefined, w.o)
  S.record(w.db, "setup_step", { step: "repos", ok: true }, w.o)
  S.record(w.db, "setup_step", { step: "chat", ok: true }, w.o)
  S.record(w.db, "setup_step", { step: "chat", ok: true }, w.o)
  assert.equal((JSON.parse((w.db.prepare("SELECT v FROM kv WHERE k='stats:queue'").get() as { v: string }).v) as unknown[]).length, 3)
})

test("the report needs the token from the environment", async () => {
  const w = world()
  assert.match(await S.reportText(30, w.o), /DOBBY_STATS_REPORT_TOKEN/)
  let seen = ""
  const o = {
    ...w.o,
    env: { DOBBY_STATS_REPORT_TOKEN: "t0k" },
    fetch: (async (u: string, i: RequestInit) => {
      seen = `${u} ${(i.headers as Record<string, string>).authorization}`
      return new Response(JSON.stringify({ funnel: [] }))
    }) as unknown as typeof fetch,
  }
  assert.match(await S.reportText(7, o), /funnel/)
  assert.equal(seen, `${ENDPOINT}/v1/report?from=2026-10-19&to=2026-10-26 Bearer t0k`)
})

test("the schema describes every field it lists, and the manual shows them", () => {
  const rows = X.fieldRows()
  assert.ok(rows.length > 25)
  for (const r of rows.filter((r) => r.field)) assert.ok(r.text.length > 0, `${r.event}.${r.field} has no description`)
  assert.ok(readFileSync(new URL("../docs/manual/stats.md", import.meta.url), "utf8").includes("`props.features`"))
})

test("a failed ticket's note is sorted into a fixed label; its text never reaches the payload", async () => {
  const w = world()
  const secret = "merge conflict in /Users/me/secret-client/app.ts"
  w.db.prepare("INSERT INTO tickets (project, title, status, note, created_at, updated_at) VALUES ('p','t','failed',?,?,?)").run(secret, "2026-10-25T00:00:00Z", "2026-10-25T00:00:00Z")
  assert.equal(S.failReason(secret), "conflict")
  assert.equal(S.failReason(null), "other")
  const p = JSON.stringify(await S.heartbeatProps(w.db, w.o))
  assert.match(p, /"conflict":"1-2"/)
  assert.ok(!p.includes("secret-client"))
})

test("failure labels match whole words, not pieces of words", () => {
  for (const [note, want] of [
    ["escape hatch", "other"],
    ["capacity full", "other"],
    ["latest run", "other"],
    ["hit the build cap", "timeout"],
    ["merge conflicts", "conflict"],
    ["API credit low", "quota"],
    ["tests failed", "verify_failed"],
  ] as const)
    assert.equal(S.failReason(note), want, note)
})

test("install age comes from the local database and the merge time is frozen once seen", async () => {
  const w = world()
  w.db.prepare("INSERT INTO tickets (project, title, status, created_at, updated_at) VALUES ('p','t','shipped',?,?)").run("2026-10-20T00:00:00Z", "2026-10-21T00:00:00Z")
  const a = (await S.heartbeatProps(w.db, w.o)) as Record<string, unknown>
  assert.equal(a.install_age_days, "0")
  assert.equal(a.first_merge_days, "within_week")
  w.db.prepare("UPDATE tickets SET updated_at='2026-12-31T00:00:00Z'").run() // edited long after it merged
  const b = (await S.heartbeatProps(w.db, { ...w.o, now: w.o.now + 8 * 86_400_000 })) as Record<string, unknown>
  assert.equal(b.first_merge_days, "within_week", "a later edit does not stretch the gap")
  assert.equal(b.install_age_days, "7-29")
})

test("the why-tickets-fail and safety-gate fields count rows and send fixed labels, never ticket text, paths or repo names", async () => {
  const w = world()
  const S0 = "secret-client/app.ts",
    day = "2026-10-25T00:00:00Z",
    ms = Date.parse(day)
  const secrets = [S0, "Hush Corp", "owner/hush-repo"]
  const run = (sql: string, ...a: unknown[]) => w.db.prepare(sql).run(...a)
  run(
    "INSERT INTO tickets (project, title, status, note, created_at, updated_at, onto) VALUES ('hush-project', 'Resolve merge conflicts in secret-client/app.ts', 'ready', 'Hush Corp', ?, ?, 'dobby/1')",
    day,
    day,
  )
  run(
    "INSERT INTO tickets (project, title, status, note, created_at, updated_at) VALUES ('hush-project', 'Hush Corp stuck', 'fixing', 'owner/hush-repo', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')",
  )
  run("INSERT INTO kv VALUES ('blocked:9', ?)", JSON.stringify({ text: "needs the Hush Corp login", n: 2 }))
  run("INSERT INTO steps (at, ticket, kind, ok, reason, output) VALUES (?, 1, 'verify', 0, ?, ?)", day, S0, S0)
  run("INSERT INTO steps (at, ticket, kind, ok, output) VALUES (?, 1, 'verify', 1, '1 failing test(s) also fail on origin/main without this change: Hush Corp')", day)
  for (const state of ["fixed", "dismissed", "open"])
    run("INSERT INTO findings (repo, pr, sha, path, line, severity, kind, problem, state, at) VALUES ('owner/hush-repo', 1, 'a', ?, 1, 'high', 'bug', 'Hush Corp', ?, ?)", `${state}/${S0}`, state, day)
  // counted like the Reviews page: queued = applied, ruled and a refused fix (outcome disagreed) = dismissed, preexisting findings left out
  const more = (state: string, severity: string, outcome: string | null, i: number) =>
    run(
      "INSERT INTO findings (repo, pr, sha, path, line, severity, kind, problem, state, outcome, at) VALUES ('owner/hush-repo', 1, 'a', ?, 1, ?, 'bug', 'Hush Corp', ?, ?, ?)",
      `more${i}/${S0}`,
      severity,
      state,
      outcome,
      day,
    )
  ;(more("queued", "high", null, 1), more("queued", "high", null, 2), more("ruled", "high", null, 3), more("fixed", "high", "disagreed", 4))
  for (let i = 5; i < 8; i++) more("fixed", "preexisting", null, i)
  run("INSERT INTO misses (repo, pr, source, what, rule, verdict, state, at) VALUES ('owner/hush-repo', 1, 's', 'Hush Corp', 'r', 'v', 'proposed', ?)", day)
  run("INSERT INTO gate_events (at, gate, mode, subject, project, outcome, reason) VALUES (?, 'coverage', 'enforce', 'ticket:1', 'hush-project', 'block', 'Hush Corp')", ms)
  run("INSERT INTO gate_events (at, gate, mode, subject, project, outcome, reason) VALUES (?, 'coverage', 'enforce', 'ticket:1', 'hush-project', 'excused', 'owner allowed once')", ms)
  ;(S.noteEvent(w.db, "setup:credits", ms), S.noteEvent(w.db, "setup_fixed", ms))

  const props = (await S.heartbeatProps(w.db, w.o)) as Record<string, unknown>
  ;(assert.equal(props.verify_failed, "25-50"), assert.equal(props.verify_main_broken, "1-2"), assert.equal(props.conflicts, "1-2"))
  ;(assert.equal(props.stuck, "1-2"), assert.equal(props.blocked_twice, "1-2"), assert.equal(props.gate_overrides, "1-2"))
  ;(assert.deepEqual(props.gate_blocks, { coverage: "1-2" }), assert.deepEqual(props.setup_causes, { credits: "1-2" }), assert.equal(props.setup_auto_fixed, "1-2"))
  assert.deepEqual(props.findings, { applied: "3-5", dismissed: "3-5", missed: "1-2" })
  const event = X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props })
  assert.ok(event.success, JSON.stringify(event.error?.issues))
  const text = JSON.stringify(props)
  for (const word of [...secrets, "hush", "Hush"]) assert.ok(!text.includes(word), `${word} reached the payload`)
})

test("the fixed lists in the schema match the gates and setup causes they stand for", async () => {
  const { GATE_NAMES } = await import("../src/gates.ts")
  assert.deepEqual([...X.GATE_CATEGORIES], [...GATE_NAMES])
  const { classifySetup } = await import("../src/setup-failure.ts")
  const ids = [
    "failed to copy trust settings of system certificate",
    "credit balance is too low",
    "base branch policy prohibits",
    "Couldn't read a/b#1: HTTP 401",
    "a/b has no Dobby project",
    "GitHub never started the checks",
  ].map((t) => classifySetup(t, w0().db, () => ({ ok: false, out: "" }))?.id)
  assert.deepEqual(ids.sort(), [...X.SETUP_CAUSES].sort())
})
const w0 = () => world()

test("feature-use fields: fixed names and ranges only, and a made-up provider name never leaves the machine", async () => {
  const w = world()
  const now = w.o.now,
    run = (sql: string, ...a: unknown[]) => w.db.prepare(sql).run(...a)
  run(
    "INSERT INTO tickets (id, project, title, status, note, created_at, updated_at) VALUES (7, 'hush-project', 'Hush title', 'shipped', 'Hush note', ?, ?)",
    "2026-10-25T00:00:00Z",
    "2026-10-25T00:00:00Z",
  )
  run("INSERT INTO kv VALUES ('brief:sent:2026-10-22', '1')") // what runCos leaves behind: a brief:sent:<day> key, within the last 7 days
  ;(S.noteRetry(w.db, 7, now - 1000), S.noteEvent(w.db, "tap", now - 1000), S.noteEvent(w.db, "tap", now - 1000), S.noteEvent(w.db, "tap", now - 1000))
  ;(S.noteEvent(w.db, "update_ok", now - 1000),
    S.noteEvent(w.db, "migrate_fail", now - 1000),
    S.noteEvent(w.db, "dash:approve", now - 1000),
    S.noteEvent(w.db, "dash:take_over", now - 1000),
    S.noteEvent(w.db, "dash:not_listed", now - 1000))
  run(
    "INSERT INTO kv VALUES ('health:pipeline', ?)",
    JSON.stringify({
      at: now,
      checks: [
        { check: "merge block scan", ok: false, text: "Hush Corp repo" },
        { check: "disk", ok: true, text: "ok" },
        { check: "Hush Corp made-up check", ok: false, text: "x" },
      ],
    }),
  )
  const props = (await S.heartbeatProps(w.db, w.o)) as Record<string, unknown>
  assert.deepEqual(props.roles_on, ["cos", "lessons"])
  assert.deepEqual(props.chat_kinds, ["commentary"])
  assert.deepEqual(props.providers, ["ollama"], "a name that is not on the preset list is dropped")
  assert.deepEqual(props.connectors, ["coderabbit"])
  assert.equal(props.taps_answered, "3-5")
  ;(assert.deepEqual(props.update, { ok: "1-2", failed: "0" }), assert.deepEqual(props.migrate, { ok: "0", failed: "1-2" }))
  assert.deepEqual(props.retry, { used: "1-2", shipped: "1-2" })
  assert.deepEqual(props.health_fails, ["merge_block_scan"])
  assert.deepEqual(props.dashboard_actions, { approve: "1-2", take_over: "1-2" })
  const event = X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props })
  assert.ok(event.success, JSON.stringify(event.error?.issues))
  const text = JSON.stringify(props).toLowerCase()
  for (const word of ["hush", "corp", "relay", "not_listed", "made-up"]) assert.ok(!text.includes(word), `${word} reached the payload`)
})

test("no free text: every new feature-use field is a fixed list or a range, so a made-up value is refused", () => {
  const base = { install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat" }
  const ok = {
    plan: "pro",
    projects: "1",
    shipped: "0",
    sent_back: "0",
    safety: "strict",
    review_auto: "off",
    merges_paused: false,
    chat: "terminal",
    week_cap: 50,
    features: Object.fromEntries(X.FEATURES.map((f) => [f, false])),
    roles: {},
  }
  assert.ok(X.Event.safeParse({ ...base, props: ok }).success)
  for (const bad of [
    { roles_on: ["front-desk"] },
    { roles_on: ["Hush Corp"] },
    { chat_kinds: ["anything"] },
    { providers: ["Hush-Relay-Corp"] },
    { connectors: ["gmail"] },
    { health_fails: ["Hush Corp"] },
    { taps_answered: "7" },
    { update: { ok: "1-2", failed: "0", why: "x" } },
    { retry: { used: 3, shipped: 1 } },
    { dashboard_actions: { approve: "1-2", note: "x" } },
  ])
    assert.ok(!X.Event.safeParse({ ...base, props: { ...ok, ...bad } }).success, JSON.stringify(bad))
  for (const field of ["roles_on", "chat_kinds", "providers", "connectors", "health_fails"])
    assert.ok(
      X.fieldRows().some((r) => r.field === `props.${field}`),
      field,
    )
})

test("the fixed lists for providers and health checks match the code they stand for", async () => {
  const { PROFILES } = await import("../src/providers/presets.ts")
  assert.deepEqual([...X.PROVIDER_IDS].sort(), PROFILES.map((p) => p.id).sort())
  const { pipelineChecks } = await import("../src/health.ts")
  assert.deepEqual(
    [...X.HEALTH_CHECKS].sort(),
    pipelineChecks(open(":memory:"), { persist: false, staleSrc: () => null, distBehind: () => null })
      .map((h) => h.check.replace(/[ .]/g, "_"))
      .sort(),
  )
  const { CHAT_DEFAULTS } = await import("../src/config.ts")
  assert.deepEqual(
    [...X.CHAT_KINDS].sort(),
    Object.keys(CHAT_DEFAULTS)
      .filter((k) => typeof (CHAT_DEFAULTS as Record<string, unknown>)[k] === "boolean")
      .sort(),
  )
})

test("A/B experiment fields: fixed setting names, counts and ranges; an experiment name, arm name, value or prompt text never reaches the payload", async () => {
  const { baseConfig, withConfig, Schema } = await import("../src/config.ts"),
    { logRun } = await import("../src/db.ts"),
    { oracleCheckExperiment } = await import("../src/experiments-first.ts")
  const w = world(),
    now = w.o.now
  let pr = 500
  const ticket = (arm: string, o: { status?: string; usd: number; reviews: string[] }) => {
    const n = ++pr,
      at = "2026-10-25T10:00:00Z"
    const id = Number(
      w.db
        .prepare("INSERT INTO tickets (project,title,status,note,experiment,created_at,updated_at) VALUES ('hush-project','Hush title',?,?,?,?,?)")
        .run(o.status ?? "shipped", `https://github.com/hush/corp/pull/${n}`, `hush-exp/${arm}`, at, at).lastInsertRowid,
    )
    logRun(w.db, { project: "hush-project", kind: "build", ticket: id, ok: true, turns: 1, cost_usd: o.usd })
    o.reviews.forEach((v, i) => w.db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES ('hush/corp',?,?,?,?)").run(n, `sha${i}`, v, `2026-10-25T10:0${i + 1}:00Z`))
  }
  ;(ticket("hush-control", { usd: 4, reviews: ["fail", "pass"] }), ticket("hush-control", { usd: 4, reviews: ["pass"] }), ticket("hush-control", { status: "failed", usd: 4, reviews: ["pass"] }))
  ;(ticket("hush-winner", { usd: 3.6, reviews: ["pass"] }), ticket("hush-winner", { usd: 3.6, reviews: ["pass"] }), ticket("hush-winner", { usd: 3.6, reviews: ["pass"] }))
  const custom = {
    name: "hush-exp",
    arms: [{ name: "hush-control" }, { name: "hush-winner", set: { "pacing.weekCap": 77, "review.auto": "hush-value" }, prompt: { builder: [{ find: "hush find", replace: "hush replace" }] } }],
    metrics: [{ name: "hush metric", command: ["false"] }],
  }
  const cfg = { ...baseConfig(), experiments: [custom, oracleCheckExperiment()] }
  ;(S.noteExpEnd(w.db, "hush-exp", "promoted", "hush-winner", now - 1000),
    S.noteExpEnd(w.db, "hush-exp", "stopped_early", undefined, now - 500),
    S.noteExpEnd(w.db, "oracle-check", "out_of_tickets", undefined, now - 1000))
  S.noteExpEnd(w.db, "old-exp", "stopped_early", undefined, now - 9 * 86_400_000)
  const props = (await withConfig(cfg, () => S.heartbeatProps(w.db, w.o))) as Record<string, unknown>
  assert.deepEqual(props.experiment_keys, ["review", "pacing"])
  assert.deepEqual(props.experiments, { built_in: "1-2", custom: "1-2" })
  assert.deepEqual(props.experiment_ends, { promoted: "1-2", out_of_tickets: "1-2" }, "a promotion is not replaced by a later stop, and an old ending is not counted")
  assert.deepEqual(props.experiment_win, { shipped: "15+", sent_back: "15+", cost: "5-15" })
  assert.equal(props.experiment_tickets, "<10")
  const event = X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props })
  assert.ok(event.success, JSON.stringify(event.error?.issues))
  const text = JSON.stringify(props).toLowerCase()
  for (const word of ["hush", "oracle", "77"]) assert.ok(!text.includes(word), `${word} reached the payload`)
  const none = (await S.heartbeatProps(w.db, w.o)) as Record<string, unknown>
  for (const k of ["experiment_keys", "experiments", "experiment_ends", "experiment_win", "experiment_tickets"]) assert.ok(!(k in none), `${k} sent with no experiments`)
  assert.deepEqual(
    [...X.EXPERIMENT_KEYS].sort(),
    Object.keys(Schema.shape)
      .filter((k) => k !== "migrated")
      .sort(),
    "the fixed list of settings matches the config",
  )
  assert.ok(
    !X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props: { ...props, experiment_keys: ["hush-exp"] } }).success,
    "an experiment name is refused as a key",
  )
  assert.ok(
    !X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props: { ...props, experiment_win: { shipped: "15+", arm: "hush-winner" } } }).success,
    "an extra field is refused",
  )
})

test("cost, speed and sizing fields send ranges and fixed labels only, never ticket text, paths or model names", async () => {
  const w = world()
  const day = "2026-10-25T00:00:00Z",
    pr = "2026-10-25T02:00:00Z",
    done = "2026-10-25T06:00:00Z",
    ms = Date.parse(day)
  const run = (sql: string, ...a: unknown[]) => w.db.prepare(sql).run(...a)
  run("INSERT INTO tickets (id, project, title, status, note, created_at, updated_at) VALUES (1, 'hush-project', 'Hush Corp secret-client/app.ts', 'shipped', 'owner/hush-repo', ?, ?)", day, done)
  run("INSERT INTO runs (at, project, kind, ticket, ok, cost_usd, duration_ms, model) VALUES (?, 'hush-project', 'build', 1, 1, 2.5, 600000, 'claude-hush-sonnet-4')", "2026-10-25T01:00:00Z")
  run("INSERT INTO steps (at, ticket, kind, ok, duration_ms) VALUES (?, 1, 'verify', 1, 60000)", "2026-10-25T01:30:00Z")
  run("INSERT INTO steps (at, ticket, kind, ok, duration_ms) VALUES (?, 1, 'review', 1, 120000)", pr)
  run("INSERT INTO kv VALUES ('modelpick:1', ?)", JSON.stringify({ model: "claude-hush-sonnet-4", why: "jev" }))
  ;(S.noteEvent(w.db, "size_wrong", ms), S.noteEvent(w.db, "pace_hold", ms))
  const props = (await S.heartbeatProps(w.db, w.o)) as Record<string, unknown>
  ;(assert.equal(props.cost_per_ticket, "1-3"), assert.equal(props.time_to_pr, "1-4h"), assert.equal(props.slowest_stage, "merge"))
  ;(assert.deepEqual(props.model_picks, { sonnet: "1-2" }), assert.equal(props.model_cheaper_enough, "90+"))
  ;(assert.equal(props.size_wrong, "50+"), assert.equal(props.pace_holds, "1-2"))
  const event = X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props })
  assert.ok(event.success, JSON.stringify(event.error?.issues))
  const text = JSON.stringify(props)
  for (const word of ["Hush", "hush", "secret-client", "claude-"]) assert.ok(!text.includes(word), `${word} reached the payload`)
  ;(assert.equal(S.modelTier("Claude-Opus-4"), "opus"), assert.equal(S.modelTier("gpt-x"), "other"))
})

// ---- skills ----

test("skills: known names are booleans, any other skill only raises the count, no name or path leaves", async () => {
  const w = world()
  const home = `${w.base}/claude`,
    skillDir = (d: string, n: string) => mkdirSync(`${d}/${n}`, { recursive: true })
  for (const n of ["retro", "frontend-design", "acme-secret-playbook", "client-xyz-onboarding", "my-private-skill"]) skillDir(`${home}/skills`, n)
  writeFileSync(`${home}/skills/not-a-folder-file`, "hush-contents")
  writeFileSync(`${home}/skills/acme-secret-playbook/SKILL.md`, "hush-contents")
  const old = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = home
  let props: Record<string, any>
  try {
    props = (await S.heartbeatProps(w.db, w.o)) as Record<string, any>
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = old
  }
  assert.equal(props.skills.installed.retro, true)
  assert.equal(props.skills.installed["frontend-design"], true)
  assert.equal(props.skills.installed.pdf, false)
  assert.equal(props.skills.other, "3-5", "three unknown skills, counted not named")
  const text = JSON.stringify(props.skills)
  for (const word of ["acme", "secret", "client-xyz", "private", "hush", "not-a-folder", home, w.base]) assert.ok(!text.includes(word), `${word} reached the payload`)
  const event = X.Event.safeParse({ install: ID, v: "0.1.0", os: "linux", node: 22, day: "2026-10-26", name: "heartbeat", props })
  assert.ok(event.success, JSON.stringify(event.error?.issues))
  assert.ok(
    !X.Event.safeParse({
      install: ID,
      v: "0.1.0",
      os: "linux",
      node: 22,
      day: "2026-10-26",
      name: "heartbeat",
      props: { ...props, skills: { ...props.skills, installed: { ...props.skills.installed, "acme-secret-playbook": true } } },
    }).success,
    "a name off the list is refused",
  )
  assert.deepEqual([0, 1, 2, 3, 5, 6, 10, 11].map(X.skillBucket), ["0", "1-2", "1-2", "3-5", "3-5", "6-10", "6-10", "11+"])
})

test("skills: the bundled list matches the skills folder, and a role that ran marks its skills used", () => {
  assert.deepEqual([...X.BUNDLED_SKILLS].sort(), readdirSync(new URL("../skills", import.meta.url)).sort())
  assert.ok(!X.PUBLIC_SKILLS.some((k) => (X.BUNDLED_SKILLS as readonly string[]).includes(k)), "no name on both lists")
  const p = S.skillsProps([], ["checker"], () => ["verification-before-completion", "frontend-design"])
  assert.deepEqual(p.used, ["verification-before-completion"], "only Dobby's own skills are reported used")
  assert.ok(!("used" in S.skillsProps([], [], () => [])))
})
