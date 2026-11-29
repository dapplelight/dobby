// #1779: the plan's numbers read live from the account. Response shape, the fallback path, no estimate ever stored, the token never in a log.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { open } from "../src/db.ts"
import { accountToken, ensure, parseAccount, pollLive, readAccount, type Reading } from "../src/usage.ts"
import { limits, limitsLive } from "../src/view.ts"

const TOKEN = ["fake", "login", "token", "for", "tests"].join("-") // a placeholder, not a real key
const NOW = Date.UTC(2026, 10, 19, 12, 0, 0)
const iso = (ms: number) => new Date(ms).toISOString()
const body = {
  five_hour: { utilization: 41.6, resets_at: iso(NOW + 3 * 3600_000) },
  seven_day: { utilization: 12.2, resets_at: iso(NOW + 4 * 86400_000) },
  seven_day_opus: null,
  seven_day_fable: { utilization: 7.4, resets_at: iso(NOW + 4 * 86400_000) },
  extra_usage: { is_enabled: false },
}
const reading = (o: Partial<Reading> = {}): Reading => ({ at: NOW, five: 42, week: 12, fiveReset: NOW + 3 * 3600_000, weekReset: NOW + 4 * 86400_000, ...o })
const count = (db: ReturnType<typeof open>, t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n

test("response shape: five-hour, weekly and the Fable figure with exact reset times; an unknown shape is null, never a partial guess", () => {
  const r = parseAccount(body, NOW)!
  assert.deepEqual(r, { at: NOW, five: 42, week: 12, fiveReset: NOW + 3 * 3600_000, weekReset: NOW + 4 * 86400_000, model: { name: "fable", pct: 7, reset: NOW + 4 * 86400_000 } })
  assert.equal(parseAccount({ ...body, seven_day_fable: undefined }, NOW)!.model, undefined, "no per-model figure: none")
  assert.deepEqual(parseAccount({ ...body, five_hour: null }, NOW)!.five, 0, "no 5-hour window (Ultra): five stays 0")
  const idle = parseAccount({ ...body, five_hour: { utilization: 0, resets_at: null } }, NOW)! // overnight: the window has not started, no reset time yet
  assert.deepEqual([idle.five, idle.fiveReset], [0, NOW + 5 * 3600_000], "0% used and resets_at null is a valid reading")
  for (const bad of [null, {}, { seven_day: { utilization: "12", resets_at: iso(NOW) } }, { seven_day: body.seven_day, five_hour: { resets_at: iso(NOW) } }, { five_hour: body.five_hour }])
    assert.equal(parseAccount(bad, NOW), null)
})

test("readAccount sends the login to the usage endpoint only and returns the parsed reading; every failure is null", async () => {
  let seen: { url: string; auth: string } | null = null
  const ok: typeof fetch = async (url, init) => {
    seen = { url: String(url), auth: String((init?.headers as Record<string, string>).Authorization) }
    return Response.json(body)
  }
  assert.deepEqual((await readAccount(ok, TOKEN, NOW))?.week, 12)
  assert.deepEqual(seen, { url: "https://api.anthropic.com/api/oauth/usage", auth: `Bearer ${TOKEN}` })
  assert.equal(await readAccount((async () => new Response("no", { status: 401 })) as typeof fetch, TOKEN, NOW), null)
  assert.equal(await readAccount((async () => Response.json({ weird: 1 })) as typeof fetch, TOKEN, NOW), null)
  assert.equal(
    await readAccount(
      (async () => {
        throw new Error(`boom with ${TOKEN}`)
      }) as typeof fetch,
      TOKEN,
      NOW,
    ),
    null,
  )
  assert.equal(await readAccount(ok, null, NOW), null, "no login: no request")
})

test("accountToken: the credentials file's login; expired or missing = none", () => {
  const dir = mkdtempSync(`${tmpdir()}/dobby-cred-`),
    file = `${dir}/.credentials.json`
  assert.equal(
    accountToken(file, "linux", () => "", NOW),
    null,
    "no file",
  )
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: NOW + 1000 } }))
  assert.equal(
    accountToken(file, "linux", () => "", NOW),
    TOKEN,
  )
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: NOW - 1000 } }))
  assert.equal(
    accountToken(file, "linux", () => "", NOW),
    null,
    "expired",
  )
  assert.equal(
    accountToken(file, "darwin", () => JSON.stringify({ claudeAiOauth: { accessToken: "from-keychain" } }), NOW),
    "from-keychain",
    "macOS: past the dead file to the keychain",
  )
})

test("a real reading is stored with its source; a failed read stores nothing, and no estimate is ever stored", async () => {
  const db = open(":memory:")
  ensure(db)
  const told: string[] = []
  const tell = (_db: unknown, t: string) => void told.push(t)
  assert.equal(await pollLive(db, { source: "account", account: async () => null, plugin: () => reading(), tell: tell as never }), null, "1st failure: nothing, no plugin yet")
  assert.equal(count(db, "usage_ticks") + count(db, "usage_reads"), 0)
  const r = await pollLive(db, { source: "account", account: async () => reading({ model: { name: "fable", pct: 7, reset: NOW + 1 } }), tell: tell as never })
  assert.equal(r?.five, 42)
  assert.deepEqual(
    { ...(db.prepare("SELECT * FROM usage_reads").get() as object) },
    { at: NOW, source: "account", five: 42, week: 12, five_reset: NOW + 3 * 3600_000, week_reset: NOW + 4 * 86400_000, model: "fable", model_pct: 7, model_reset: NOW + 1 },
  )
  assert.equal(count(db, "usage_ticks"), 1)
  assert.deepEqual(told, [])
})

test("fallback: after 3 failed account reads the plugin reader is used with one chat line; the account takes over again with one chat line", async () => {
  const db = open(":memory:")
  ensure(db)
  const told: string[] = []
  const tell = ((_db: unknown, t: string) => void told.push(t)) as never
  const plugin = (at: number) => () => reading({ at, five: 50 })
  const fail = async () => null
  assert.equal(await pollLive(db, { source: "account", account: fail, plugin: plugin(NOW), tell }), null)
  assert.equal(await pollLive(db, { source: "account", account: fail, plugin: plugin(NOW), tell }), null)
  assert.equal(count(db, "usage_reads"), 0, "two failures: still nothing stored")
  assert.equal((await pollLive(db, { source: "account", account: fail, plugin: plugin(NOW), tell }))?.five, 50, "third: the plugin's reading")
  assert.equal((await pollLive(db, { source: "account", account: fail, plugin: plugin(NOW + 1), tell }))?.five, 50)
  assert.deepEqual(told, ["Dobby could not read plan usage from your Claude account 3 times in a row, so it is using the Claude Code plugin's reading for now."], "one line, once")
  assert.deepEqual(
    (db.prepare("SELECT source FROM usage_reads ORDER BY at").all() as { source: string }[]).map((x) => x.source),
    ["plugin", "plugin"],
  )
  await pollLive(db, { source: "account", account: async () => reading({ at: NOW + 2 }), tell })
  await pollLive(db, { source: "account", account: async () => reading({ at: NOW + 3 }), tell })
  assert.equal(told.length, 2)
  assert.equal(told[1], "Plan usage is read from your Claude account again.")
  assert.equal((db.prepare("SELECT source FROM usage_reads ORDER BY at DESC LIMIT 1").get() as { source: string }).source, "account")
})

test("usageSource plugin never asks the account", async () => {
  const db = open(":memory:")
  let asked = 0
  const r = await pollLive(db, { source: "plugin", account: async () => (asked++, null), plugin: () => reading() })
  assert.equal(r?.week, 12)
  assert.equal(asked, 0)
})

test("the plan panel: a fresh reading shows its numbers, source and model; a failed or old one is unknown with the last reading time, never a guess", () => {
  const db = open(":memory:")
  ensure(db)
  const none = limitsLive(db, NOW)
  assert.equal(none.state, "unknown")
  assert.equal("lastReadAt" in none ? none.lastReadAt : 1, null, "no reading yet")
  db.prepare("INSERT INTO usage_reads VALUES (?,?,?,?,?,?,?,?,?)").run(NOW - 4 * 60_000, "account", 42, 12, NOW + 3 * 3600_000, NOW + 4 * 86400_000, "fable", 7, NOW + 4 * 86400_000)
  const l = limitsLive(db, NOW)
  assert.ok("week" in l)
  if ("week" in l) {
    assert.deepEqual([l.five.used, l.week.used, l.week.resetsAt], [42, 12, NOW + 4 * 86400_000])
    assert.deepEqual(l.reading, { source: "account", at: NOW - 4 * 60_000, model: { name: "fable", used: 7, resetsAt: NOW + 4 * 86400_000 } })
    assert.doesNotMatch(l.line, /estimated/)
  }
  const old = limitsLive(db, NOW + 8 * 60_000) // 12 minutes after the last read: the reads since failed
  assert.equal(old.state, "unknown")
  assert.equal("lastReadAt" in old ? old.lastReadAt : 0, NOW - 4 * 60_000)
})

test("the token never reaches a log, a chat line or the database", async () => {
  const db = open(":memory:")
  ensure(db)
  const out: string[] = [],
    told: string[] = []
  const w = { log: console.log, error: console.error, warn: console.warn, so: process.stdout.write, se: process.stderr.write }
  console.log = console.error = console.warn = (...a: unknown[]) => void out.push(a.join(" "))
  process.stdout.write = ((s: string) => (out.push(String(s)), true)) as never
  process.stderr.write = ((s: string) => (out.push(String(s)), true)) as never
  try {
    const boom = (async () => {
      throw new Error(`socket hang up, Authorization: Bearer ${TOKEN}`)
    }) as typeof fetch
    for (let i = 0; i < 4; i++)
      await pollLive(db, { source: "account", account: () => readAccount(boom, TOKEN, NOW), plugin: () => null, tell: ((_d: unknown, t: string) => void told.push(t)) as never })
    await pollLive(db, { source: "account", account: () => readAccount((async () => Response.json(body)) as typeof fetch, TOKEN, NOW), tell: ((_d: unknown, t: string) => void told.push(t)) as never })
  } finally {
    console.log = w.log
    console.error = w.error
    console.warn = w.warn
    process.stdout.write = w.so
    process.stderr.write = w.se
  }
  const dump = JSON.stringify([out, told, db.prepare("SELECT * FROM kv").all(), db.prepare("SELECT * FROM usage_reads").all(), db.prepare("SELECT * FROM usage_ticks").all()])
  assert.ok(!dump.includes(TOKEN) && !dump.includes("SECRET"), "no token anywhere")
  assert.ok(told.length === 2, "the fallback and the return were announced")
})

test("an estimated reading keeps its '(estimated: …)' suffix in the status line", () => {
  const u = { fiveUsed: 63, weekUsed: 20, weekMsToReset: 4 * 86400_000, fiveMsToReset: 3 * 3600_000 }
  assert.match(limits({ ...u, estimatedFrom: 2 * 3600_000 }, { weekCap: 95 }, NOW).line, /\(estimated: no live reading for 2 h\)/)
  assert.doesNotMatch(limits(u, { weekCap: 95 }, NOW).line, /estimated/)
})
