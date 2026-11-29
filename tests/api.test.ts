import assert from "node:assert/strict"
import { test } from "node:test"
import { open } from "../src/db.ts"
import { zoned } from "../src/config.ts"
import { apiCommand, callApi, useApi } from "../src/api.ts"

const TEXT = ["--setting-sources", "project", "--tools", ""]
const reply = (status: number, body: object) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

test("only tool-less calls with a key use the API; off and an empty balance fall back to the plan", async () => {
  process.env.DOBBY_API_KEY = "test"
  const db = open(":memory:")
  assert.equal(useApi(db, TEXT), true)
  assert.equal(useApi(db, ["--allowedTools", "Read"]), false) // tools = Claude Code, not covered

  const ok = await callApi(db, "haiku", "hi", reply(200, { content: [{ type: "text", text: "hello" }], usage: { input_tokens: 3, output_tokens: 1 } }))
  assert.equal(ok.ok, true)
  assert.equal(ok.ok && ok.text, "hello")

  const now = Date.now()
  const empty = await callApi(db, "haiku", "hi", reply(400, { error: { message: "Your credit balance is too low to access the Anthropic API." } }), now)
  assert.equal(empty.ok, false)
  assert.equal(useApi(db, TEXT, now + 3600_000), false) // paused: plan for a day
  assert.equal(useApi(db, TEXT, now + 25 * 3600_000), true) // tries again, picks up the refill

  const other = await callApi(db, "haiku", "hi", reply(529, { error: { message: "Overloaded" } }), now + 25 * 3600_000)
  assert.equal(other.ok, false)
  assert.equal(useApi(db, TEXT, now + 25 * 3600_000), true) // a one-off error does not pause

  apiCommand(db, "off")
  assert.equal(useApi(db, TEXT, now + 25 * 3600_000), false)
  apiCommand(db, "on")
  assert.equal(useApi(db, TEXT, now + 25 * 3600_000), true)

  process.env.DOBBY_API_KEY = ""
  assert.equal(useApi(db, TEXT), false) // no key: plan
})

test("router: credits when the weekly limit is ahead of pace or the credit month is ending, else the plan", async () => {
  const { apiWanted } = await import("../src/api.ts")
  const { ensure } = await import("../src/usage.ts")
  const db = open(":memory:")
  const mid = Date.parse("2026-10-10T06:00:00Z") // 10 Oct: 22 days left in the month
  assert.equal(apiWanted(db, mid).api, true) // no reading yet: as before
  ensure(db)
  const tick = (week: number) => db.prepare("INSERT OR REPLACE INTO usage_ticks VALUES (?,?,?,?,?)").run(mid, 10, week, mid + 3600_000, mid + 3.5 * 86400_000)
  tick(30) // half the week gone, 30% used: behind pace, the plan has room
  assert.equal(apiWanted(db, mid).api, false)
  tick(70) // ahead of pace: protect the weekly cap
  assert.equal(apiWanted(db, mid).api, true)
  tick(30)
  assert.equal(apiWanted(db, Date.parse("2026-10-28T06:00:00Z")).api, true) // last 5 days of October: spend the credits
})

test("credit month: renews on api.creditRenewDay, clamped to short months", async () => {
  const { creditMonth } = await import("../src/api.ts")
  const day = (s: number) => new Date(s).toISOString().slice(0, 10)
  const at = (s: string) => Date.parse(`${s}T12:00:00Z`) - (zoned(0).getTime() - 0) // noon in the configured timezone
  assert.equal(creditMonth(at("2026-10-28"), 1).daysLeft, 4, "default 1 = the calendar month, as before")
  const nov = creditMonth(at("2026-11-12"), 24)
  assert.equal(nov.daysLeft, 12)
  assert.equal(day(nov.next + 13 * 3600_000), "2026-11-24")
  assert.equal(day(creditMonth(at("2026-11-29"), 31).next + 13 * 3600_000), "2026-11-30", "31 in a 30-day month = the 30th")
  assert.equal(creditMonth(at("2026-11-30"), 31).daysLeft, 31, "the 30th is the renewal: a new month to Dec 31")
  assert.equal(day(creditMonth(at("2027-02-10"), 30).next + 13 * 3600_000), "2027-02-28", "February: its last day")
  assert.equal(day(creditMonth(at("2028-02-10"), 30).next + 13 * 3600_000), "2028-02-29", "leap February")
  assert.equal(day(creditMonth(at("2027-03-05"), 30).start + 13 * 3600_000), "2027-02-28", "the month that started in February")
})

test("router: a stale usage reading sends eligible calls to the credits", async () => {
  const { apiWanted } = await import("../src/api.ts")
  const { ensure } = await import("../src/usage.ts")
  const db = open(":memory:")
  ensure(db)
  const mid = Date.parse("2026-10-10T06:00:00Z")
  db.prepare("INSERT INTO usage_ticks VALUES (?,?,?,?,?)").run(mid, 10, 30, mid + 3600_000, mid + 3.5 * 86400_000) // behind pace
  assert.equal(apiWanted(db, mid + 60_000).api, false, "fresh: the plan has room")
  const stale = apiWanted(db, mid + 5 * 3600_000)
  assert.equal(stale.api, true)
  assert.match(stale.why, /no fresh usage reading/)
})

test("an organisation-level key: billing.workspaceId goes on Messages calls and into Claude Code's env", async () => {
  const { claudeKeyEnv, workspaceHeaders } = await import("../src/api.ts")
  process.env.DOBBY_API_KEY = "test"
  assert.deepEqual(workspaceHeaders(""), {}) // unset: nothing extra
  assert.deepEqual(workspaceHeaders("wrkspc_1"), { "anthropic-workspace-id": "wrkspc_1" })
  assert.equal(claudeKeyEnv().ANTHROPIC_CUSTOM_HEADERS, undefined)
  assert.equal(claudeKeyEnv().ANTHROPIC_API_KEY, "test")
})

test("credits for Claude Code: env has the key and header and no other login; the key is redacted", async () => {
  const { creditEnv, redactKey } = await import("../src/api.ts")
  const { config, setConfig } = await import("../src/config.ts")
  process.env.DOBBY_API_KEY = "sk-ant-secret-1"
  setConfig({ ...config(), billing: { mode: "plan", dailyUsd: 20, workspaceId: "wrkspc_9" } })
  const env = creditEnv({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_BASE_URL: "x", DOBBY_ROLE: "review" })
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, "an OAuth token would bill the plan")
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(env.ANTHROPIC_BASE_URL, undefined)
  assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-secret-1")
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, "anthropic-workspace-id: wrkspc_9")
  assert.equal(env.PATH, "/bin")
  assert.equal(redactKey("401 for key sk-ant-secret-1 refused"), "401 for key [DOBBY_API_KEY] refused")
  setConfig(undefined)
})

test("credits for Claude Code: paced to the renewal, earlier kinds first, the last days sweep, a refusal pauses to the renewal", async () => {
  const { creditKind, creditPace, creditsRefused, creditMonth, CREDIT_REFUSED } = await import("../src/api.ts")
  const { config, setConfig } = await import("../src/config.ts")
  process.env.DOBBY_API_KEY = "test"
  setConfig({ ...config(), api: { creditRenewDay: 1, monthlyCredit: 100, lastDays: 5, claudeKinds: ["review", "check"] } })
  const db = open(":memory:")
  const mid = creditMonth(Date.parse("2026-11-16T06:00:00Z")).start + 15 * 86400_000 // half of a 30-day month
  const spend = (usd: number) => db.prepare("INSERT INTO runs (at, project, kind, ok, cost_usd, credit) VALUES (?, 'alpha', 'review', 1, ?, 1)").run(new Date(mid - 3600_000).toISOString(), usd)
  assert.equal(Math.round(creditPace(db, "review", mid).allowance), 50)
  assert.equal(creditKind(db, "lead", mid), false, "not listed: stays on the plan")
  spend(30)
  assert.equal(creditKind(db, "review", mid), true, "$30 of a $50 allowance")
  assert.equal(creditKind(db, "check", mid), false, "the second of two kinds gets half: $25")
  spend(25)
  assert.equal(creditKind(db, "review", mid), false, "at the pace")
  const late = creditMonth(mid).next - 2 * 86400_000
  assert.equal(creditKind(db, "check", late), true, "last days: the rest goes")
  spend(50)
  assert.equal(creditKind(db, "review", late), false, "used up")
  assert.equal(CREDIT_REFUSED.test("Your credit balance is too low"), true)
  assert.equal(CREDIT_REFUSED.test("API key is not scoped to a workspace"), true)
  assert.equal(CREDIT_REFUSED.test("tests failed in 3 files"), false)
  db.prepare("DELETE FROM runs").run()
  const told: string[] = []
  creditsRefused(db, "credit balance too low", (t) => told.push(t), mid)
  creditsRefused(db, "credit balance too low", (t) => told.push(t), mid + 1)
  assert.equal(told.length, 1, "told once")
  assert.equal(creditKind(db, "review", mid + 1), false, "paused")
  assert.equal(creditKind(db, "review", creditMonth(mid).next + 15 * 86400_000), true, "the renewal lifts it")
  setConfig(undefined)
})

test("api.reviewDepth: all keeps every review on the credits, deep sends only deep reviews there, dobby api status shows it", async () => {
  const { planOnly, apiCommand } = await import("../src/api.ts")
  const { config, setConfig } = await import("../src/config.ts")
  const db = open(":memory:")
  setConfig({ ...config(), api: { claudeKinds: ["review"] } })
  for (const level of ["quick", "standard", "deep", undefined]) assert.equal(planOnly(level), false, `default all: ${level} may use the credits`)
  assert.match(apiCommand(db), /Reviews on the credits \(api\.reviewDepth\): all/)
  setConfig({ ...config(), api: { claudeKinds: ["review"], reviewDepth: "all" } })
  assert.equal(planOnly("quick"), false)
  setConfig({ ...config(), api: { claudeKinds: ["review"], reviewDepth: "deep" } })
  assert.equal(planOnly("quick"), true, "quick stays on the plan")
  assert.equal(planOnly("standard"), true)
  assert.equal(planOnly(undefined), true, "no depth picked = not deep")
  assert.equal(planOnly("deep"), false, "deep uses the credits")
  assert.match(apiCommand(db), /api\.reviewDepth\): deep only/)
  setConfig(undefined)
})

test("api.creditPace: weekly ahead of pace and spend at the even share picks plan (even), credits (week), credits (free)", async () => {
  const { creditKind, creditMonth } = await import("../src/api.ts")
  const { config, setConfig } = await import("../src/config.ts")
  const { ensure } = await import("../src/usage.ts")
  process.env.DOBBY_API_KEY = "test"
  const db = open(":memory:")
  ensure(db)
  const mid = creditMonth(Date.parse("2026-11-16T06:00:00Z")).start + 15 * 86400_000 // $50 of $100 is the even share
  db.prepare("INSERT INTO runs (at, project, kind, ok, cost_usd, credit) VALUES (?, 'alpha', 'review', 1, 50, 1)").run(new Date(mid - 3600_000).toISOString())
  const tick = (week: number) => db.prepare("INSERT OR REPLACE INTO usage_ticks VALUES (?,?,?,?,?)").run(mid - 60_000, 0, week, 0, mid + 3.5 * 86400_000) // half the week gone: pace 50
  const pick = (creditPace?: "even" | "week" | "free") => {
    setConfig({ ...config(), api: { monthlyCredit: 100, lastDays: 5, claudeKinds: ["review"], creditPace } })
    return creditKind(db, "review", mid) ? "credits" : "plan"
  }
  tick(80)
  assert.deepEqual(
    ["even", "week", "free"].map((m) => pick(m as "even")),
    ["plan", "credits", "credits"],
  )
  assert.equal(pick(undefined), "plan", "unset = even")
  tick(10)
  assert.equal(pick("week"), "plan", "weekly behind pace: week stays at the even share")
  assert.equal(pick("free"), "credits")
  assert.match(apiCommand(db), /api\.creditPace\): free/)
  assert.equal(useApi(db, TEXT, mid), true, "free: text-only calls use the credits even when weekly is behind pace")
  setConfig({ ...config(), api: { monthlyCredit: 100, lastDays: 5, claudeKinds: ["review"] } })
  assert.equal(useApi(db, TEXT, mid), false, "even: weekly behind pace keeps text-only calls on the plan")
  tick(80)
  db.prepare("UPDATE usage_ticks SET at = ?").run(mid - 3 * 3600_000) // stale reading
  assert.equal(pick("week"), "plan", "week: a stale reading is not 'ahead of pace'")
  db.prepare("DELETE FROM usage_ticks").run()
  assert.equal(pick("week"), "plan", "week: no reading is not 'ahead of pace'")
  setConfig(undefined)
})

test("dobby api balance: sets spent to monthlyCredit minus the console balance, later runs add on top, status says so, a renewal drops it", async () => {
  const { creditSpent, creditMonth } = await import("../src/api.ts")
  const { config, setConfig } = await import("../src/config.ts")
  setConfig({ ...config(), api: { creditRenewDay: 1, monthlyCredit: 100, claudeKinds: ["review"] } })
  const db = open(":memory:")
  const mid = creditMonth(Date.parse("2026-11-16T06:00:00Z")).start + 15 * 86400_000
  const spend = (usd: number, at: number) => db.prepare("INSERT INTO runs (at, project, kind, ok, cost_usd, credit) VALUES (?, 'alpha', 'review', 1, ?, 1)").run(new Date(at).toISOString(), usd)
  spend(10, mid - 3600_000)
  assert.equal(creditSpent(db, mid), 10, "before: Dobby's own sum")
  assert.match(apiCommand(db, "balance", mid, "x"), /^Usage/, "a non-number is refused")
  assert.equal(creditSpent(db, mid), 10)
  apiCommand(db, "balance", mid, "12.51")
  assert.equal(Math.round(creditSpent(db, mid) * 100), 8749, "reset: 100 - 12.51")
  spend(2, mid + 3600_000)
  assert.equal(Math.round(creditSpent(db, mid + 7200_000) * 100), 8949, "a later run adds on top")
  assert.match(apiCommand(db, "status", mid + 7200_000), /\$89\.49 on 2 runs; about \$10\.51 of \$100 left, set from the console on 1[67] Nov/)
  assert.equal(creditSpent(db, creditMonth(mid).next + 3600_000), 0, "the renewal drops the console figure")
  setConfig(undefined)
})
