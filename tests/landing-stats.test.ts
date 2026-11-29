// The landing page counts (POST /v1/landing): only the fixed list is accepted, only counts are stored, the report shows them, the purge covers them.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import Database from "better-sqlite3"
import { createApp, purge, type D1, type Env } from "../stats-worker/src/index.ts"
import { referrerKind } from "../src/landing-schema.ts"
import { privacy } from "../site/facts.ts"

const MIGRATION = ["0001_init", "0002_landing"].map((f) => readFileSync(new URL(`../stats-worker/migrations/${f}.sql`, import.meta.url), "utf8")).join("\n")
const NOW = Date.parse("2026-10-26T10:00:00Z")
function setup() {
  const sql = new Database(":memory:")
  sql.exec(MIGRATION)
  const stmt = (q: string, args: unknown[] = []): ReturnType<D1["prepare"]> =>
    ({
      bind: (...v: unknown[]) => stmt(q, v),
      run: async () => sql.prepare(q).run(...args),
      all: async <T>() => ({ results: sql.prepare(q).all(...args) as T[] }),
      first: async <T>() => (sql.prepare(q).get(...args) as T | undefined) ?? null,
    }) as never
  const db: D1 = { prepare: (q) => stmt(q), batch: async (ss) => sql.transaction(() => ss.map((s) => (s as unknown as { run(): unknown }).run()))() as unknown[] }
  const env: Env = { DB: db, REPORT_TOKEN: "t" }
  const app = createApp(() => NOW)
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("/v1/landing", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }, env)
  return { sql, env, app, post }
}
const rows = (s: ReturnType<typeof setup>) => s.sql.prepare("SELECT day, name, which, n FROM landing ORDER BY name, which").all()
const E = (name: string, props?: object) => ({ name, ts: 0, ...(props ? { props } : {}) })

test("the fixed events are counted per day, a repeat adds one, and the report shows them", async () => {
  const s = setup()
  const r = await s.post({ events: [E("referrer", { kind: "github" }), E("cta_click", { button: "docs" }), E("install_copy")] })
  assert.equal(r.status, 202)
  await s.post({ events: [E("cta_click", { button: "docs" }), E("scrolled_to_install")] })
  assert.deepEqual(rows(s), [
    { day: "2026-10-26", name: "cta_click", which: "docs", n: 2 },
    { day: "2026-10-26", name: "install_copy", which: "", n: 1 },
    { day: "2026-10-26", name: "referrer", which: "github", n: 1 },
    { day: "2026-10-26", name: "scrolled_to_install", which: "", n: 1 },
  ])
  const rep = (await (await s.app.request("/v1/report", { headers: { authorization: "Bearer t" } }, s.env)).json()) as { landing: unknown[] }
  assert.deepEqual(
    rep.landing.find((x: any) => x.name === "cta_click"),
    { name: "cta_click", which: "docs", n: 2 },
  )
})

test("an event, prop or value outside the list is refused and nothing from the batch is stored", async () => {
  const s = setup()
  const bad = [
    { events: [E("pageview")] },
    { events: [E("cta_click", { button: "pricing" })] },
    { events: [E("cta_click")] },
    { events: [E("cta_click", { button: "docs", url: "https://x.example/a?b=1" })] },
    { events: [E("referrer", { kind: "https://news.example/story" })] },
    { events: [E("referrer", { kind: "other", url: "https://x.example" })] },
    { events: [E("install_copy", { text: "free text" })] },
    { events: [{ ...E("install_copy"), anonymousId: "abc", sessionId: "def" }] },
    { events: [{ ...E("install_copy"), ts: 1767225600000 }] },
    { events: [] },
    { events: Array.from({ length: 6 }, () => E("install_copy")) },
    { events: [E("install_copy")], userId: "u" },
    [E("install_copy")],
    "not json",
    { events: [E("install_copy"), E("nope")] },
  ]
  for (const b of bad) assert.equal((await s.post(b)).status, 400, JSON.stringify(b).slice(0, 80))
  assert.equal((await s.post(JSON.stringify({ events: [E("install_copy")] }) + " ".repeat(2000))).status, 413)
  assert.deepEqual(rows(s), [])
})

test("no id, URL, IP or header reaches storage, and the table has no column for them", async () => {
  const s = setup()
  const headers = {
    "cf-connecting-ip": "203.0.113.77",
    "x-forwarded-for": "198.51.100.9",
    "user-agent": "curl/9 secret-agent",
    referer: "https://news.example/story?id=77",
    origin: "https://dobby.dapplelight.in",
  }
  assert.equal((await s.post({ events: [E("referrer", { kind: "social" }), E("install_copy")] }, headers)).status, 202)
  const dump = JSON.stringify(s.sql.prepare("SELECT * FROM landing").all())
  for (const v of Object.values(headers)) assert.ok(!dump.includes(v), v)
  const cols = (s.sql.prepare("PRAGMA table_info(landing)").all() as { name: string }[]).map((c) => c.name)
  assert.deepEqual(cols, ["day", "name", "which", "n"])
})

test("CORS is for the site's own origin on /v1/landing only; /v1/events still has none", async () => {
  const s = setup()
  const pre = await s.app.request(
    "/v1/landing",
    { method: "OPTIONS", headers: { origin: "https://dobby.dapplelight.in", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } },
    s.env,
  )
  assert.equal(pre.headers.get("access-control-allow-origin"), "https://dobby.dapplelight.in")
  assert.equal(pre.headers.get("access-control-allow-credentials"), "true", "sendBeacon sends credentials: without this a browser drops the beacon before it arrives")
  const post = await s.post({ events: [E("install_copy")] }, { origin: "https://dobby.dapplelight.in" })
  assert.equal(post.headers.get("access-control-allow-origin"), "https://dobby.dapplelight.in")
  assert.equal(post.headers.get("access-control-allow-credentials"), "true")
  const ev = await s.app.request("/v1/events", { method: "OPTIONS", headers: { origin: "https://dobby.dapplelight.in", "access-control-request-method": "POST" } }, s.env)
  assert.equal(ev.headers.get("access-control-allow-origin"), null)
})

test("the 180-day purge covers the landing counts", async () => {
  const s = setup()
  s.sql.prepare("INSERT INTO landing VALUES ('2026-01-01','install_copy','',3), ('2026-10-25','install_copy','',1)").run()
  await purge(s.env.DB, NOW)
  assert.deepEqual(
    (s.sql.prepare("SELECT day FROM landing").all() as { day: string }[]).map((r) => r.day),
    ["2026-10-25"],
  )
})

test("referrerKind sorts a referrer into a kind and never returns the address", () => {
  const own = "dobby.dapplelight.in"
  const cases: [string, string | null][] = [
    ["", "direct"],
    ["https://www.google.com/search?q=dobby", "search"],
    ["https://duckduckgo.com/", "search"],
    ["https://www.google.co.uk/", "search"],
    ["https://github.com/dapplelight/dobby", "github"],
    ["https://gist.github.com/x", "github"],
    ["https://t.co/abc", "social"],
    ["https://news.ycombinator.com/item?id=1", "social"],
    ["https://www.reddit.com/r/x", "social"],
    ["https://blog.example/post", "other"],
    ["not a url", "other"],
    ["https://notgithub.com/", "other"],
    [`https://${own}/docs/`, null],
  ]
  for (const [ref, kind] of cases) assert.equal(referrerKind(ref, own), kind, ref)
})

test("the privacy line on the site names every fixed thing that is counted", () => {
  for (const w of ["install copies", "button clicks", "Get started", "search", "social", "GitHub", "direct", "No cookies", "no IDs", "no IP addresses", "Do Not Track"])
    assert.ok(privacy.note.includes(w), w)
})
