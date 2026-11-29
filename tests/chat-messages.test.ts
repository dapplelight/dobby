// Chat messages (#2217, docs/audits/2026-11-22-chat-messages.md): plain words even when on, and the five-message default for new installs.
// In-memory DB, neutral fixture projects, fake senders: nothing is posted.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-chat-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS ??= `${dir}/secrets.env` // never the owner's secrets file
const { open, logRun } = await import("../src/db.ts")
const { addTicket, setTicket, label } = await import("../src/lib.ts")
const { config, setConfig, chatSetting, CHAT_DEFAULTS, CHAT_LEGACY } = await import("../src/config.ts")
const M = await import("../src/chat/messages.ts")
const { chatAllows } = await import("../src/chat/platform.ts")
const { route } = await import("../src/discord.ts")
const { migrate, missingChat } = await import("../src/migrate.ts")

const fresh = () => setConfig({ ...config(), chat: {} }) // a new install: every chat.* key unset
const owner = () => setConfig({ ...config(), chat: { ...CHAT_LEGACY } })

test("part B: a new install's defaults are the five messages; every optional kind is off", () => {
  assert.deepEqual(chatSetting("ticketThreads", { chat: {} }), false)
  for (const k of ["ticketThreads", "statusLine", "commentary", "fixRounds", "deployedPost", "morningCards", "eveningDigest", "usagePost", "selfFixNotes", "stuckPings"] as const)
    assert.equal(CHAT_DEFAULTS[k], false, k)
  assert.equal(CHAT_DEFAULTS.board, "live")
  assert.equal(CHAT_DEFAULTS.briefMaxLines, 15)
  for (const k of Object.keys(CHAT_DEFAULTS) as (keyof typeof CHAT_DEFAULTS)[]) assert.notEqual(CHAT_LEGACY[k], undefined, `the owner's value for chat.${k}`)
  assert.equal(chatSetting("board", { chat: { board: "off" } }), "off")
})

test("part B: the gate skips ticket threads, fix rounds and commentary when off, and keeps the owner's posts", () => {
  const tk = { kind: "ticket" as const, project: "widget", ticket: 1, title: "Add a footer", step: "building" as const }
  try {
    fresh()
    assert.equal(chatAllows(tk), false)
    assert.equal(chatAllows({ ...tk, round: true }), false)
    assert.equal(chatAllows({ kind: "lead", project: "widget" }), false)
    assert.equal(chatAllows({ kind: "program", project: "widget" }), false)
    assert.equal(chatAllows({ ...tk, step: "merged" }), true) // the releases feed
    for (const kind of ["shipped", "idea"] as const) assert.equal(chatAllows({ kind, project: "widget" }), true)
    for (const kind of ["approval", "stuck", "brief", "health", "review"] as const) assert.equal(chatAllows({ kind }), true)
    owner()
    assert.equal(chatAllows(tk), true)
    assert.equal(chatAllows({ ...tk, round: true }), true)
    assert.equal(chatAllows({ kind: "lead", project: "widget" }), true)
    setConfig({ ...config(), chat: { ...CHAT_LEGACY, fixRounds: false } })
    assert.equal(chatAllows({ ...tk, round: true }), false, "fix rounds have their own key")
  } finally {
    setConfig()
  }
})

test("part B: migrate adds only the missing chat.* keys to an existing file, with today's values; a second run changes nothing", () => {
  const path = `${dir}/existing.json`
  writeFileSync(path, JSON.stringify({ timezone: "Europe/London", chat: { platform: "slack", board: "off" } }))
  assert.match(migrate({ path, dryRun: true }), /^would keep today's behaviour in .*chat\.ticketThreads/)
  assert.match(migrate({ path }), /^kept today's behaviour in .*chat\.ticketThreads/)
  const c = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(c.timezone, "Europe/London")
  assert.deepEqual(c.chat, { ...CHAT_LEGACY, platform: "slack", board: "off" }) // the owner's own choice stays
  assert.match(migrate({ path }), /already exists/)
  assert.deepEqual(missingChat(c), {})
  assert.ok(!existsSync(`${dir}/never.json`))
})

test("part A: status lines are plain words, never 'Step N of 5'", () => {
  const src = readFileSync(new URL("../src/graphs/ticket.ts", import.meta.url), "utf8")
  assert.doesNotMatch(src, /Step \d of 5|stepLine/)
  assert.equal(M.doing("Add the sign-in screen"), "add the sign-in screen")
  assert.equal(M.doing("API keys: rotate them"), "API keys: rotate them") // an acronym keeps its capitals
})

test("part A: commentary names no local address or setting", () => {
  assert.equal(M.plainChat("App check failed: http://localhost:3000/login did not answer"), "App check failed: the app did not answer")
  assert.equal(M.plainChat("open http://127.0.0.1:8080, then"), "open the app, then")
  assert.equal(M.plainChat("see https://example.com/x"), "see https://example.com/x")
})

test("part A: titles are whole (no cut at a colon), cut near 80 characters, and never a number", () => {
  assert.equal(M.chatTitle("widget", "Checkout: pay with a card"), "Checkout: pay with a card")
  assert.equal(M.chatTitle("widget", "apps/web/501"), "a widget ticket")
  const long = M.chatTitle("widget", `Make ${"the page much faster ".repeat(8)}`)
  assert.ok(long.length <= 80 && long.endsWith("…"), long)
  assert.equal(route({ kind: "ticket", project: "widget", ticket: 42, title: "Checkout: pay with a card", step: "building" }).threadName, "Checkout: pay with a card")
  const db = open(":memory:")
  assert.equal(label(db, addTicket(db, { project: "widget", title: "Checkout: pay with a card" }).id), "widget · Checkout: pay with a card")
})

test("part A: a fix round finds the original ticket and posts in its thread with the round copy", () => {
  const db = open(":memory:")
  const parent = addTicket(db, { project: "widget", title: "Add the footer" }).id
  setTicket(db, parent, { status: "fixing", branch: `dobby/${parent}` })
  const fix = addTicket(db, {
    project: "widget",
    title: "Fix review findings on acme/widget#7",
    onto: `dobby/${parent}`,
    done_when: "Every open finding is fixed:\n- a.ts:1 [high] x\n- b.ts:2 [medium] y\n- c.ts:3 [medium] z",
  }).id
  const t = db.prepare("SELECT id, onto, done_when FROM tickets WHERE id=?").get(fix) as { id: number; onto: string; done_when: string }
  assert.equal(M.parentTicket(db, t)?.id, parent)
  assert.equal(M.parentTicket(db, { id: parent, onto: null }), null) // not a fix round
  assert.equal(M.findingsCount(t.done_when), 3)
  assert.equal(M.roundFindings(db, { id: parent, branch: `dobby/${parent}` }), 3)
  assert.equal(M.fixStartText(3, 1), "Review asked for 3 fixes. Fixing them now (round 1 of 2).")
  assert.equal(M.fixDoneText(3), "Review asked for 3 fixes. Fixed 3 of 3, back in review.")
  assert.equal(M.fixDoneText(1), "Review asked for 1 fix. Fixed 1 of 1, back in review.")
  // the round event carries the original ticket: same thread key, not a new thread
  const r = route({ kind: "ticket", project: "widget", ticket: parent, title: "Add the footer", step: "check", round: true })
  assert.equal(r.thread, parent)
})

test("part A: the builder's BLOCKED text becomes one plain question with Try again / Drop it / Open ticket", () => {
  assert.equal(M.blockedQuestion("BLOCKED: Should the export include archived rows? I can do either."), "Should the export include archived rows?")
  assert.equal(M.blockedQuestion("BLOCKED: The payment provider needs a test account. Nothing else is missing."), "The payment provider needs a test account. Try again or drop it?")
  assert.equal(M.blockedQuestion("BLOCKED: `src/pay.ts` imports a module from apps/api/x.ts that does not exist"), M.BLOCKED_FALLBACK)
  assert.equal(M.blockedQuestion("BLOCKED: " + "word ".repeat(80)), M.BLOCKED_FALLBACK)
  for (const s of ["BLOCKED: a?", "BLOCKED: x", "BLOCKED: Which one, A or B?"]) {
    const q = M.blockedQuestion(s)
    assert.ok(q.endsWith("?") && q.length <= 200, q)
  }
  const c = M.blockedCard({ id: 12, project: "widget", title: "Export: add archived rows" }, "BLOCKED: Include archived rows?", "https://dash.example/t/12")
  assert.equal(c.text, "🟡 Needs you · widget · Export: add archived rows\nInclude archived rows?")
  assert.deepEqual(
    c.buttons.map((b) => [b.text, b.url ?? b.data]),
    [
      ["Try again", "queue 12"],
      ["Drop it", "decline 12"],
      ["Open ticket", "https://dash.example/t/12"],
    ],
  )
  assert.equal(M.blockedCard({ id: 12, project: "widget", title: "x" }, "BLOCKED: y").buttons.length, 2) // no dashboard link: no link button
  const r = M.blockedCard({ id: 12, project: "widget", title: "x" }, "BLOCKED: y", "https://dash.example/t/12", true) // same reason twice: no Try again
  assert.deepEqual(
    r.buttons.map((b) => [b.text, b.url ?? b.data]),
    [
      ["Edit ticket", "https://dash.example/t/12?edit=1"],
      ["Drop it", "decline 12"],
    ],
  )
})

test("part A/B: Shipped says what changed, the review fixes, time, cost and the PR; a deploy adds Live ✓ to the same post", async () => {
  const db = open(":memory:")
  const id = addTicket(db, { project: "widget", title: "Checkout: pay with a card" }).id
  setTicket(db, id, { status: "shipped", branch: `dobby/${id}` })
  const fix = addTicket(db, { project: "widget", title: "Fix review findings", onto: `dobby/${id}`, done_when: "x:\n- a\n- b\n- c" }).id
  setTicket(db, fix, { status: "shipped" })
  logRun(db, { project: "widget", kind: "build", ticket: id, ok: true, duration_ms: 30 * 60_000, cost_usd: 1 })
  logRun(db, { project: "widget", kind: "build", ticket: fix, ok: true, duration_ms: 12 * 60_000, cost_usd: 0.2 })
  const s = M.shippedStats(db, id)
  assert.deepEqual(s, { fixes: 3, ms: 42 * 60_000, usd: 1.2 })
  const text = M.shippedText({ project: "widget", title: "Checkout: pay with a card", summary: "You can now pay with a card at checkout.", url: "https://github.com/acme/widget/pull/9", stats: s })
  assert.equal(text, "✅ Shipped · widget · Checkout: pay with a card\nYou can now pay with a card at checkout.\n3 review fixes · 42 min · $1.20 · [PR](https://github.com/acme/widget/pull/9)")
  assert.equal(M.shippedText({ project: "widget", title: "T", summary: "Done.", url: "https://x/pull/1", stats: { fixes: 0, ms: 0, usd: 0 } }).split("\n")[2], "[PR](https://x/pull/1)") // nothing to say: left out
  // no chat set up: the plain send; with chat: one upsert per key, remembered for the deploy
  const sent: string[] = [],
    ups: [string, string][] = []
  await M.postShipped(db, "widget", `shipped:${id}`, text, async (t) => sent.push(t), { chat: null })
  assert.deepEqual(sent, [text])
  const upsert = async (_db: unknown, key: string, _e: unknown, t: string) => (ups.push([key, t]), "m1")
  await M.postShipped(db, "widget", `shipped:${id}`, text, async (t) => sent.push(t), { chat: db, upsert })
  assert.deepEqual(
    ups.map((u) => u[0]),
    [`shipped:${id}`],
  )
  assert.equal(await M.markLive(db, "widget", { chat: db, upsert }), 1)
  assert.equal(ups[1][1].split("\n")[0], "✅ Shipped · widget · Checkout: pay with a card · Live ✓")
  assert.equal(ups[1][0], `shipped:${id}`, "the same post is edited, no separate Deployed post")
  assert.equal(await M.markLive(db, "widget", { chat: db, upsert }), 0, "only once")
  // a failed edit is kept for the next deploy, not dropped
  await M.postShipped(db, "widget", "shipped:b", "✅ Shipped · widget · B", async () => {}, { chat: db, upsert })
  const failing = async () => {
    throw new Error("edit failed")
  }
  assert.equal(await M.markLive(db, "widget", { chat: db, upsert: failing }), 0)
  assert.equal(await M.markLive(db, "widget", { chat: db, upsert }), 1)
  assert.equal(ups.at(-1)![1], "✅ Shipped · widget · B · Live ✓")
})

test("part B: the live board in plain words, at most 5 building, and its empty state", () => {
  const db = open(":memory:")
  const now = Date.parse("2026-11-22T08:35:00Z")
  assert.match(M.boardText(db, now), /^📋 Right now · updated \d\d:\d\d\nNothing building and nothing queued\.\nWaiting for you: 0$/)
  const ids = [...Array(6)].map((_, i) => addTicket(db, { project: "widget", title: `Feature ${i}: part` }).id)
  for (const id of ids) setTicket(db, id, { status: "running" })
  db.prepare("INSERT INTO kv VALUES (?, ?)").run(`chat:doing:${ids[0]}`, "Testing: running 3 flows · 2nd try")
  addTicket(db, { project: "widget", title: "Queued thing" })
  const shipped = addTicket(db, { project: "widget", title: "Old: win" }).id
  setTicket(db, shipped, { status: "shipped" })
  db.prepare("UPDATE tickets SET updated_at=? WHERE id=?").run(new Date(now - 2 * 3600_000).toISOString(), shipped)
  const waiting = addTicket(db, { project: "widget", title: "Needs a merge" }).id
  setTicket(db, waiting, { status: "approval" })
  const lines = M.boardText(db, now, ["widget"]).split("\n")
  assert.equal(lines[1], "Building: widget · Feature 0: part (Testing)")
  assert.equal(lines.filter((l) => l.startsWith("Building:")).length, 5)
  assert.ok(lines.includes("and 1 more building"))
  assert.ok(lines.includes("Queued: 1"))
  assert.ok(lines.includes("Waiting for you: 1"))
  assert.ok(lines.includes("Last shipped: Old: win, 2 h ago"))
  assert.equal(lines.at(-1), "Paused: widget")
  assert.ok(!lines.some((l) => /#\d/.test(l)), "no ticket numbers")
})

test("part B: the morning brief is at most chat.briefMaxLines lines, the rest on the dashboard", () => {
  const sections = [
    "## Morning summary · Sun 22 Nov\n**Do first:** x",
    `### Shipped\n${[...Array(10)].map((_, i) => `- s${i}`).join("\n")}`,
    `### Failed\n${[...Array(10)].map((_, i) => `- f${i}`).join("\n")}`,
  ]
  const out = M.capBrief(sections, 15)
  assert.ok(out.join("\n").split("\n").length <= 15)
  assert.equal(out.at(-1), "and 10 more on the dashboard") // the Failed heading would stand alone, so its 10 lines are all on the dashboard
  assert.equal(M.capBrief(sections, 16).join("\n").split("\n").length, 16)
  assert.equal(M.capBrief(sections, 16).at(-1), "and 9 more on the dashboard")
  assert.deepEqual(M.capBrief(sections, 0), sections)
  assert.deepEqual(M.capBrief(sections.slice(0, 1), 15), sections.slice(0, 1))
  assert.ok(!M.capBrief(sections, 14).some((s) => /^###[^\n]*$/.test(s)), "no heading left alone")
})

test("part B: sendBrief sends no per-PR cards and no usage post by default; the owner's config still gets both", async () => {
  const { sendBrief } = await import("../src/graphs/cos.ts")
  const db = open(":memory:")
  const facts = { done: [], waiting: [{ project: "widget", id: 3, title: "Needs merge", checker: "" }], ready: [], leads: [], health: [], spend: 0, usage: null, active: ["widget"], paused: [] }
  const run = async () => {
    const kinds: string[] = []
    await sendBrief(db, { facts, now: Date.parse("2026-11-22T08:05:00Z"), dir }, async (_t: string, _f?: unknown, _b?: unknown, to?: { kind: string }) => (kinds.push(to?.kind ?? ""), true))
    return kinds
  }
  try {
    fresh()
    assert.deepEqual(await run(), ["brief"])
    owner()
    db.prepare("DELETE FROM kv").run()
    assert.deepEqual((await run()).sort(), ["approval", "brief", "brief"]) // brief + usage (#daily-update) + one card
  } finally {
    setConfig()
  }
})
