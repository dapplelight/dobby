// dobby usage --drain / --overspend, dobby_read views drain and overspend, and the weekly review: a fixture database and fixture transcripts. Offline, no model.
import assert from "node:assert/strict"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const base = mkdtempSync(`${tmpdir()}/dobby-usage-report-`)
// HOME too: drain() defaults to ~/.claude/projects, and the runAction paths below take that default; without this they read the
// real machine's transcripts (slow, ~16 s each, and not this test's data).
Object.assign(process.env, { HOME: base, DOBBY_DIR: base, DOBBY_SECRETS: `${base}/s.txt`, DOBBY_PROJECTS: `${base}/drafts`, DOBBY_CONFIG: `${base}/config.json` })
writeFileSync(`${base}/s.txt`, "")
;(mkdirSync(`${base}/drafts`), mkdirSync(`${base}/projs`))
writeFileSync(`${base}/config.json`, JSON.stringify({ paths: { projects: `${base}/projs` } })) // an empty projects folder: the host's own is never read
writeFileSync(`${base}/drafts/tally.md`, `---\nrepo: ${base}/tally\nbase: main\ninstall: npm ci\nverify: npm test\n---\n## Goal\nShip the tally app.\n`)
const { open, logRun } = await import("../src/db.ts")
const { config, setConfig, zoned, zonedDay } = await import("../src/config.ts")
const { setPause } = await import("../src/pause.ts")
const { ensure } = await import("../src/usage.ts")
const { drain } = await import("../src/usage-drain.ts")
const { overspend } = await import("../src/usage-overspend.ts")
const { applyUsageFix, parseItems, reviewDue, usageReview } = await import("../src/usage-review.ts")
const { runAction } = await import("../src/actions.ts")

const NOW = Date.parse("2026-11-25T12:00:00Z"),
  H = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
const dir = mkdtempSync(`${tmpdir()}/dobby-usage-fixture-`)

function fixture() {
  const db = open(":memory:")
  ensure(db)
  const ticket = (id: number, status: string, size: string, note = "") =>
    db
      .prepare("INSERT INTO tickets (id,project,title,status,size,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, "tally", `Thing ${id}`, status, size, note, iso(NOW - 3 * 86_400_000), iso(NOW - H))
  const run = (r: Partial<Parameters<typeof logRun>[1]> & { experiment?: string }) => logRun(db, { project: "tally", kind: "build", ok: true, ...r }, iso(NOW - 2 * H))
  ticket(1, "shipped", "S")
  run({ ticket: 1, cost_usd: 1.5 })
  run({ ticket: 1, cost_usd: 0.5, model: "claude-haiku-5-5", experiment: "cheap/a", turns: 2, first_turn_cache_write: 40_000 })
  ticket(2, "shipped", "S")
  run({ ticket: 2, cost_usd: 0.2 })
  ticket(3, "shipped", "S")
  run({ ticket: 3, cost_usd: 0.2 })
  ticket(4, "failed", "S", "review passed, merge failed: conflict")
  run({ ticket: 4, cost_usd: 0.3, ok: false, end_reason: "ceiling" })
  run({ ticket: 4, cost_usd: 0.4, ok: false, reason: "error_max_turns" })
  ticket(7, "failed", "S", "merge failed: conflict")
  for (let i = 0; i < 4; i++) run({ ticket: 7, cost_usd: 0.05 })
  run({ ticket: 7, cost_usd: 0.06, ok: false })
  ticket(5, "declined", "S")
  run({ ticket: 5, cost_usd: 0.1 })
  ticket(6, "running", "S")
  run({ ticket: 6, cost_usd: 0.1 })
  for (let i = 1; i <= 5; i++) db.prepare("INSERT INTO trace (ticket,type,name,at) VALUES (1,'stage',?,?)").run(`review round ${i}`, iso(NOW - H))
  const call = (id: string, session: string, at: number, usd: number, context = 1000) =>
    db.prepare("INSERT INTO usage_calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, at, session, "you", "p", "claude-sonnet-5-5", 0, 0, 0, context, 10, 0, 0, usd)
  call("m1", "sessionAAAA", NOW - 5 * H, 1.0)
  call("m2", "sessionAAAA", NOW - 4 * H, 0.4)
  call("m3", "sessionAAAA", NOW - 3 * H, 0.3)
  call("m4", "sessionBBBB", NOW - 6 * H, 2.0, 150_000)
  call("m5", "sessionCCCC", Math.floor((NOW - 10 * H) / H) * H + 300_000, 0.7)
  // weekly percent: +1 in an hour with no trace event, +2 in an hour that has one
  const h0 = Math.floor((NOW - 10 * H) / H) * H
  for (const [at, week] of [
    [h0 + 600_000, 10],
    [h0 + 1_200_000, 11],
    [h0 + H + 600_000, 13],
  ])
    db.prepare("INSERT INTO usage_ticks VALUES (?,?,?,?,?)").run(at, 1, week, NOW, NOW + 86_400_000)
  db.prepare("INSERT INTO trace (ticket,type,name,at) VALUES (9,'stage','x',?)").run(iso(h0 + H + 60_000))
  setPause(db, { kind: "builders" }, true, "owner", { now: NOW - 5 * H })
  return { db, h0 }
}
/** A transcript with a human turn that edits, a scheduled turn that writes nothing, and a task_notification turn that pushes. */
function transcripts() {
  const root = mkdtempSync(`${dir}/t-`),
    d = `${root}/proj`
  mkdirSync(d)
  const user = (turnOrigin: string, at: number) => JSON.stringify({ type: "user", turnOrigin, sessionId: "sessionAAAA", timestamp: iso(at), message: { content: "go" } })
  const asst = (id: string, tool?: object) => JSON.stringify({ type: "assistant", sessionId: "sessionAAAA", message: { id, content: [tool ?? { type: "text", text: "ok" }] } })
  writeFileSync(
    `${d}/s.jsonl`,
    [
      user("human", NOW - 5 * H),
      asst("m1", { type: "tool_use", name: "Edit", input: {} }),
      user("scheduled", NOW - 4 * H + 1000),
      asst("m2"),
      user("task_notification", NOW - 3 * H),
      asst("m3", { type: "tool_use", name: "Bash", input: { command: "git push origin x" } }),
    ].join("\n"),
  )
  return root
}

test("drain: outcome, failed reasons, ceiling then failed, turns by origin, scheduled while paused, quiet hours", async () => {
  const { db, h0 } = fixture(),
    out = await drain(db, 7, transcripts(), NOW)
  ;(assert.match(out, /shipped: 3 \$2\.40 \(costliest #1 \$2\.00\)/), assert.match(out, /failed: 2 \$0\.96/), assert.match(out, /declined: 1 \$0\.10/), assert.match(out, /open: 1 \$0\.10/))
  ;(assert.match(out, /context ceiling: 1 \$0\.30/), assert.match(out, /max_turns: 1 \$0\.40/), assert.match(out, /merge failed: 1 \$0\.06/))
  assert.match(out, /#4 \$0\.30: review passed, merge failed/)
  ;(assert.match(out, /human: wrote 1 turns \$1\.00, wrote nothing 0 turns \$0\.00/),
    assert.match(out, /scheduled: wrote 0 turns \$0\.00, wrote nothing 1 turns \$0\.40/),
    assert.match(out, /task_notification: wrote 1 turns \$0\.30/))
  assert.match(out, /session sessionA \d\d-\d\d \d\dh \$0\.40/, "the scheduled turn fired while builders were paused")
  ;(assert.match(out, /\+1% week, session sessionC \$0\.70/), assert.doesNotMatch(out, /\+2% week/, "the hour with a trace event is not listed"), assert.ok(h0 > 0))
})

test("overspend: over-average tickets, other models and their cause, compact window, setup cost, review rounds", () => {
  const { db } = fixture(),
    settings = `${dir}/settings.json`
  writeFileSync(settings, JSON.stringify({ autoCompactWindow: 100_000 }))
  const out = overspend(db, 7, settings, NOW)
  ;(assert.match(out, /#1 \(S\) \$2\.00 vs average \$0\.80: 2 builds, 5 review rounds, 0 ceiling hits/), assert.doesNotMatch(out, /#2 \(S\) \$0\.20 vs/))
  assert.match(out, /#1 build ran claude-haiku-5-5, base sonnet(\/opus)?: experiment arm cheap\/a \$0\.50/)
  assert.match(out, /session sessionB claude-sonnet-5-5: 1 calls \$2\.00/)
  assert.match(out, /build \(claude-haiku-5-5\): 1 runs, first-turn cache write \$0\.01 of \$0\.50 \(1%\)/)
  assert.match(out, /#1 shipped: 5 rounds \$2\.00/)
  writeFileSync(settings, "{}")
  assert.match(overspend(db, 7, settings, NOW), /autoCompactWindow is not set/)
})

test("thresholds are config keys: factor, rounds, limit and the write lists change the output", async () => {
  const { db } = fixture(),
    c = config()
  try {
    setConfig({ ...c, usageReport: { overspendFactor: 10, maxRounds: 5, writeTools: ["Nothing"], writeCommands: [] } })
    const o = overspend(db, 7, `${dir}/none.json`, NOW),
      d = await drain(db, 7, transcripts(), NOW)
    ;(assert.match(o, /over 10x the average for their size\n {2}none/), assert.match(o, /more than 5 review rounds\n {2}none/))
    assert.match(d, /human: wrote 0 turns \$0\.00, wrote nothing 1 turns \$1\.00/, "Edit no longer counts as writing")
    setConfig({ ...c, usageReport: { limit: 1 } })
    assert.equal((await drain(db, 7, transcripts(), NOW)).split("\n").filter((l) => /^ {2}(shipped|failed|declined|open):/.test(l)).length, 1)
  } finally {
    setConfig(c)
  }
})

test("the MCP view and the CLI path give the same text as the scripts", async () => {
  const { db } = fixture()
  assert.equal((await runAction(db, "drain", { days: 7 })).text.split("\n")[0], "Drain, last 7 days")
  assert.equal((await runAction(db, "overspend", {})).text.split("\n")[0], "Overspend, last 7 days")
})

test("weekly review: due once on its day and hour, only when enabled", () => {
  const { db } = fixture(),
    c = config(),
    z = zoned(NOW)
  try {
    assert.equal(reviewDue(db, NOW), false, "off by default")
    setConfig({ ...c, usageReport: { review: { enabled: true, day: z.getUTCDay(), hour: z.getUTCHours() } } })
    ;(assert.equal(reviewDue(db, NOW), true), assert.equal(reviewDue(db, NOW - H), false, "before its hour"))
    db.prepare("INSERT INTO kv VALUES ('usage-review:last', ?)").run(zonedDay(NOW))
    assert.equal(reviewDue(db, NOW), false, "already ran today")
  } finally {
    setConfig(c)
  }
})

test("weekly review: one capped run, a card per item with cost, nothing filed until the tap", async () => {
  const { db } = fixture(),
    sent: { text: string; data?: string }[] = [],
    calls: string[][] = []
  const lines = [
    { item: "Ticket #1 cost 4x its size", cost: "$2.00", why: "five review rounds", fix: { kind: "config", key: "usageReport.maxRounds", value: 3 } },
    { item: "Review rounds", cost: "$0.50", why: "unclear done rule", fix: { kind: "ticket", project: "tally", title: "Tighten the done rule", done_when: "fewer rounds" } },
    { item: "bad", cost: "$1", why: "unknown project", fix: { kind: "ticket", project: "nope", title: "x" } },
  ]
    .map((l) => JSON.stringify(l))
    .join("\nnot json\n")
  const ask = (async (_db: unknown, o: { kind: string; args: string[] }) => {
    calls.push(o.args)
    logRun(db, { project: "dobby", kind: o.kind, ok: true, model: "sonnet", cost_usd: 0.31 })
    return { ok: true, text: lines }
  }) as never
  const say = (async (text: string, _f: unknown, buttons?: { data: string }[]) => {
    sent.push({ text, data: buttons?.[0]?.data })
  }) as never
  const tickets = () => (db.prepare("SELECT COUNT(*) n FROM tickets").get() as { n: number }).n,
    before = tickets()
  assert.match(await usageReview(db, { ask, say }), /2 items, \$0\.31/)
  ;(assert.deepEqual(calls[0].slice(-2), ["--max-budget-usd", "1"]), assert.equal(calls[0].includes("--tools"), true))
  assert.equal(sent.length, 3, "a header and the two valid items (the unknown project is dropped)")
  ;(assert.match(sent[0].text, /cost \$0\.31 \(cap \$1\.00\)/), assert.match(sent[1].text, /Cost: \$2\.00\nWhy: five review rounds\nProposed: set usageReport\.maxRounds to 3/))
  assert.equal(tickets(), before, "nothing filed before the tap")
  const key = sent[1].data!.split(" ")[1],
    file = `${dir}/private.json`
  writeFileSync(file, "{}")
  ;(assert.match(await applyUsageFix(db, key, file), /usageReport\.maxRounds/), assert.equal(JSON.parse(readFileSync(file, "utf8")).usageReport.maxRounds, 3))
  assert.match(await applyUsageFix(db, key, file), /already applied or is gone/)
  assert.equal(parseItems("garbage").length, 0)
})

test("a huge transcript is read line by line, never whole (a string over 512 MB threw ERR_STRING_TOO_LONG)", async () => {
  const { db } = fixture(),
    root = mkdtempSync(`${dir}/big-`),
    d = `${root}/proj`
  mkdirSync(d)
  const line = JSON.stringify({ type: "user", turnOrigin: "human", sessionId: "bigsession", timestamp: iso(NOW - H), message: { content: "x".repeat(1_000_000) } }) + "\n"
  const fd = openSync(`${d}/big.jsonl`, "w")
  for (let i = 0; i < 600; i++) writeSync(fd, line) // ~600 MB of lines, over the 512 MB string limit
  closeSync(fd)
  try {
    assert.match(await drain(db, 7, root, NOW), /human: wrote 0 turns \$0\.00, wrote nothing 600 turns \$0\.00/)
  } finally {
    rmSync(root, { recursive: true })
  }
})
