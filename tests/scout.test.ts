import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { addRule, parseProposals, reviewFindings, scoutDue } from "../src/scout.ts"
import { open } from "../src/db.ts"

test("scout: strict proposals (safe licenses, pinned commit, clean names) and once a night", async () => {
  const ok = { type: "skill", role: "builder", name: "tdd", repo: "o/r", path: "skills/tdd/SKILL.md", sha: "abc1234", license: "MIT", why: "x" }
  const lines = [ok, { ...ok, license: "CC-BY-NC-SA-4.0" }, { ...ok, sha: "main" }, { ...ok, name: "../x" }, { ...ok, path: "install.sh" }, { type: "retro", title: "t", why: "w" }, "junk"]
    .map((x) => JSON.stringify(x))
    .join("\n")
  assert.deepEqual(
    parseProposals(lines).map((p) => p.type),
    ["retro"],
    "no skill source approved: no skill",
  )
  const { setConfig, config } = await import("../src/config.ts")
  setConfig({ ...config(), coach: { enabled: true, skillSources: ["o/r"] } })
  const got = parseProposals(lines)
  assert.deepEqual(
    got.map((p) => p.type),
    ["skill", "retro"],
  )
  const db = open(":memory:")
  const two = Date.parse("2026-10-24T20:30:00Z") // 02:00 IST on the 25th (the fixture's zone)
  assert.equal(scoutDue(db, undefined, two), true)
  assert.equal(scoutDue(db, undefined, Date.parse("2026-10-25T08:30:00Z")), false) // 14:00 IST, daytime: builders' budget
  db.prepare("INSERT INTO kv VALUES ('scout:last', ?)").run("2026-10-24") // the night key: the day its 23:00 window opened
  assert.equal(scoutDue(db, undefined, two), false) // already ran tonight
})

test("usage: a transcript line is priced from Anthropic's rates; ticks give $ per 1%", async () => {
  const { toCall, price, ensure, perPercent } = await import("../src/usage.ts")
  const line = JSON.stringify({
    type: "assistant",
    timestamp: "2026-10-17T05:00:00Z",
    sessionId: "s",
    entrypoint: "cli",
    message: {
      id: "m1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 1000, cache_read_input_tokens: 1_000_000, output_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 } },
    },
  })
  const c = toCall(line, "p")!
  assert.equal(c.source, "you")
  assert.ok(Math.abs(c.usd - (1000 * 4 + 1000 * 8 + 1_000_000 * 0.2 + 1000 * 20) / 1e6) < 1e-9) // fresh, 1h write (2x), cache read (5%), output
  assert.equal(price("claude-haiku-5-5", 200_000).in, 0.5) // over 100K: 5x
  assert.equal(toCall('{"type":"user"}', "p"), null)
  const db = open(":memory:")
  ensure(db)
  const now = Date.now()
  db.prepare("INSERT INTO usage_ticks VALUES (?,?,?,?,?)").run(now - 3000, 10, 5, 1, 9)
  db.prepare("INSERT INTO usage_calls (id, at, usd) VALUES ('a', ?, 2.5)").run(now - 2000)
  db.prepare("INSERT INTO usage_ticks VALUES (?,?,?,?,?)").run(now - 1000, 11, 5, 1, 9)
  assert.equal(perPercent(db, "five").median, 2.5)
})

test("scout rules: only safe files and one-line rules; added once under 'Learned from reviews'; findings come from fix tickets", () => {
  const rule = (file: string, r = "Find items by id.") => JSON.stringify({ type: "rule", file, rule: r, why: "3 findings" })
  const got = parseProposals(
    [
      rule("roles/builder.md"),
      rule("agent-rules.md"),
      rule("projects/tally.md"),
      rule("src/lib.ts"),
      rule("../x.md"),
      rule("roles/builder.md", "two\nlines"),
      rule("projects/tally.knowledge.md"),
    ].join("\n"),
  )
  assert.deepEqual(
    got.map((p) => (p as { file: string }).file),
    ["roles/builder.md", "agent-rules.md", "projects/tally.md"],
  )
  const once = addRule("# Builder\nbody\n", "Find items by id.")
  assert.equal(once, "# Builder\nbody\n\n## Learned from reviews\n- Find items by id.\n")
  assert.equal(addRule(once, "Find items by id."), once) // already there
  assert.equal(addRule(once, "Second."), `${once}- Second.\n`)
  const db = open(":memory:")
  const now = new Date().toISOString()
  db.prepare("INSERT INTO tickets (project,title,done_when,created_at,updated_at) VALUES ('shopfront','Fix review findings on x#1',?,?,?)").run(
    "Every open finding is fixed:\n- [medium] a.tsx:1 indexOf on a copy\nother",
    now,
    now,
  )
  assert.deepEqual(
    reviewFindings(db).map((l) => l.replace(/#\d+/, "#N")),
    ["shopfront #N [medium] a.tsx:1 indexOf on a copy"],
  )
  // commits now go through a pull request: tests/security.test.ts (Scout through a PR)
})

test("coach: the card names the teammate and the mistake, cuts long text, caps refs; a failure says Coach couldn't apply", async () => {
  const { scoutSays, cut, teammate, NOTHING_REPEATED } = await import("../src/scout.ts")
  const out = { msg: "New rule in roles/builder.md: x", sha: "abc", pr: "https://github.com/o/r/pull/4", pushed: true }
  const p = { type: "rule" as const, file: "roles/builder.md", role: "builder", mistake: "m".repeat(120), count: 4, refs: ["#12", "#13", "#14"], rule: "r".repeat(250), why: "w" }
  const card = scoutSays(out, "w", p).split("\n")
  assert.equal(card[0], `🎓 Coach · Builder keeps ${"m".repeat(79)}…`)
  assert.equal(card[1], "Seen 4 times: #12, #13, #14")
  assert.equal(card[2], `Proposed: ${"r".repeat(199)}…`)
  assert.equal(card[3], "Pull request: https://github.com/o/r/pull/4")
  assert.match(card[4], /goes live only after you approve it/)
  assert.equal(scoutSays({ msg: "no file x" }), "🎓 Coach couldn't apply: no file x")
  assert.equal(cut("short", 80), "short")
  assert.equal(teammate("checker"), "Tester", "the role's title, not its file name")
  assert.equal(teammate("../etc"), "The team")
  assert.equal(NOTHING_REPEATED, "coach: no repeated mistake in the last 7 days")
  const db = open(":memory:")
  const posts: string[] = []
  const { scout } = await import("../src/scout.ts")
  assert.equal(await scout(db, async (t) => void posts.push(t)), NOTHING_REPEATED, "no failures and no findings: nothing asked, nothing posted")
  assert.deepEqual(posts, [])
})

test("coach: coach.minRepeats and coach.windowDays set how often a mistake must repeat, and the prompt says so", async () => {
  const { scout, NOTHING_REPEATED } = await import("../src/scout.ts")
  const { setConfig, config } = await import("../src/config.ts")
  const db = open(":memory:")
  const now = new Date().toISOString()
  db.prepare("INSERT INTO tickets (project,title,done_when,status,note,created_at,updated_at) VALUES ('shopfront','x','y','failed','same slip',?,?)").run(now, now)
  const twice = JSON.stringify({ type: "retro", role: "builder", title: "Check the empty list first", mistake: "forgets the empty list", count: 2, refs: ["#1", "#2"], why: "w", experiment: "e" })
  let prompt = ""
  const run = (async (_db: unknown, o: { prompt: string }) => {
    prompt = o.prompt
    return { ok: true, text: twice }
  }) as unknown as Parameters<typeof scout>[2]
  const posts: string[] = []
  const base = config()
  try {
    setConfig({ ...base, coach: {} })
    assert.equal(await scout(db, async (t) => void posts.push(t), run), NOTHING_REPEATED, "default is 3 times: a count of 2 is not enough")
    assert.match(prompt, /3 or more times/)
    assert.match(prompt, /LAST 7 DAYS/)
    assert.equal(posts.length, 0)
    setConfig({ ...base, coach: { minRepeats: 2, windowDays: 5 } })
    assert.match(await scout(db, async (t) => void posts.push(t), run), /^coach: backlog #\d+/, "2 times is enough when the config says 2")
    assert.match(prompt, /2 or more times/)
    assert.match(prompt, /LAST 5 DAYS/)
    assert.doesNotMatch(prompt, /\{min\}|\{days\}/, "both placeholders are filled in")
    assert.equal(posts.length, 1)
  } finally {
    setConfig()
  }
})

test("coach: parseProposals keeps the evidence fields strictly (3 refs at most, only ticket numbers or PR links)", () => {
  const got = parseProposals(
    JSON.stringify({
      type: "rule",
      file: "roles/builder.md",
      rule: "Do x.",
      why: "w",
      role: "builder",
      mistake: " same bug ",
      count: 3,
      refs: ["#1", "#2", "https://github.com/o/r/pull/9", "#4", "evil", "javascript:x"],
    }),
  )[0] as { mistake?: string; refs?: string[]; role?: string; count?: number }
  assert.deepEqual({ role: got.role, mistake: got.mistake, count: got.count, refs: got.refs }, { role: "builder", mistake: "same bug", count: 3, refs: ["#1", "#2", "https://github.com/o/r/pull/9"] })
})

test("coach: the weekly skill search is off by default and due once on its day and hour", async () => {
  const { skillsDue } = await import("../src/scout.ts")
  const { setConfig, config } = await import("../src/config.ts")
  const db = open(":memory:")
  const sun3 = Date.parse("2026-10-25T03:30:00+05:30"),
    sun2 = Date.parse("2026-10-25T02:30:00+05:30"),
    mon = Date.parse("2026-10-26T03:30:00+05:30") // 25 Oct 2026 is a Sunday
  const base = config()
  try {
    setConfig({ ...base, timezone: "Asia/Kolkata", coach: {} })
    assert.equal(skillsDue(db, sun3), false, "off by default")
    setConfig({ ...base, timezone: "Asia/Kolkata", coach: { skills: true } })
    assert.deepEqual([skillsDue(db, sun2), skillsDue(db, sun3), skillsDue(db, mon)], [false, true, false], "Sunday 03:00 by default")
    db.prepare("INSERT INTO kv VALUES ('coach:skills:last', '2026-10-25')").run()
    assert.equal(skillsDue(db, sun3), false, "once that day")
    setConfig({ ...base, timezone: "Asia/Kolkata", coach: { skills: true, skillsDay: 1, skillsHour: 3 } })
    assert.equal(skillsDue(db, mon), true)
  } finally {
    setConfig()
  }
})

test("coach: old scout names still work (pause kind, saved pause, models and efforts)", async () => {
  const P = await import("../src/pause.ts")
  const db = open(":memory:")
  assert.deepEqual(P.parsePause("pause scout"), { on: true, scope: { kind: "coach" }, until: undefined })
  assert.deepEqual(P.parsePause("pause coach"), { on: true, scope: { kind: "coach" }, until: undefined })
  db.prepare("INSERT INTO kv VALUES ('pause', ?)").run(JSON.stringify({ kinds: { scout: { at: Date.now(), by: "owner" } } }))
  assert.match(P.paused(db, { kind: "coach" })!, /^coach paused/, "a pause saved as scout holds for Coach")
  assert.deepEqual(
    P.pauseList(db).map((x) => x.scope),
    ["coach"],
  )
  P.setPause(db, { kind: "coach" }, false)
  assert.equal(P.paused(db, { kind: "coach" }), null, "resuming coach clears a pause saved as scout")
  assert.equal(P.pauseList(db).length, 0)
  const { setConfig, config } = await import("../src/config.ts"),
    { loadRole } = await import("../src/lib.ts")
  try {
    setConfig({ ...config(), models: { scout: "haiku" }, efforts: { scout: "low" } })
    assert.deepEqual([loadRole("coach").meta.model, loadRole("coach").meta.effort], ["haiku", "low"], "models.scout / efforts.scout apply to Coach")
  } finally {
    setConfig()
  }
  // an old Talent Scout edit (roles/scout.md) must not override Coach's prompt
  const dir = mkdtempSync(`${tmpdir()}/coach-role-`),
    prev = process.env.DOBBY_CONFIG
  try {
    mkdirSync(`${dir}/roles`)
    writeFileSync(`${dir}/roles/scout.md`, "---\nname: scout\n---\nOLD TALENT SCOUT {role}")
    process.env.DOBBY_CONFIG = `${dir}/config.json`
    assert.ok(!loadRole("coach").body.includes("OLD TALENT SCOUT"), "scout.md is set aside")
    writeFileSync(`${dir}/roles/coach.md`, "---\nname: coach\n---\nMY COACH EDIT")
    assert.equal(loadRole("coach").body, "MY COACH EDIT", "coach.md still wins")
  } finally {
    if (prev === undefined) delete process.env.DOBBY_CONFIG
    else process.env.DOBBY_CONFIG = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test("coach: the card's teammate follows the role file the rule goes into, not the model's role; a weekly row never loops on a bad day", async () => {
  const { scoutSays } = await import("../src/scout.ts"),
    DS = await import("../src/dashboard-settings.ts")
  const out = { msg: "m", sha: "abc", pr: "https://github.com/o/r/pull/4", pushed: true }
  assert.match(scoutSays(out, "w", { role: "checker", mistake: "x", count: 3 }).split("\n")[0], /^🎓 Coach · Tester keeps x$/)
  assert.match(scoutSays(out, "w", { role: undefined, mistake: "x", count: 3 }).split("\n")[0], /^🎓 Coach · The team keeps x$/)
  const rows = DS.schedulesView({ timezone: "UTC", timezoneLabel: "UTC", eveningPostHour: 21, coach: { skills: true, skillsDay: 9 } } as never, Date.parse("2026-10-20T00:00:00Z"))
  assert.ok(rows.some((r) => r.name === "coach skills"))
})
