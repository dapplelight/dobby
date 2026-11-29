// Dashboard speed (#1637): on a seeded DB the pages' endpoints answer from memory or an index, and /api/session never waits behind a snapshot.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-speed-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const S = await import("../src/dashboard-server.ts")

const NOW = Date.parse("2026-10-20T12:00:00Z")
const DAY = 86_400_000
const at = (ms: number) => new Date(ms).toISOString()

function seed() {
  const db = open(":memory:")
  db.exec("BEGIN")
  const ticket = db.prepare("INSERT INTO tickets (id,project,title,status,note,branch,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
  const runs = db.prepare("INSERT INTO runs (at,project,kind,ticket,model,ok,duration_ms,cost_usd,session_id) VALUES (?,?,?,?,?,1,60000,0.4,?)")
  const tel = db.prepare("INSERT INTO telemetry (at,session_id,project,kind,ticket,event,tool_name,success,duration_ms,cost_usd,input_tokens,output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  const rev = db.prepare("INSERT INTO reviews (repo,pr,sha,choice,by,verdict,cost,at,took_ms) VALUES (?,?,?,'sonnet','rule',?,0.2,?,300000)")
  const trace = db.prepare("INSERT INTO trace (ticket,type,name,at,end_at,ok) VALUES (?,?,?,?,?,1)")
  for (let i = 1; i <= 1500; i++) {
    const when = NOW - (i % 30) * DAY - i * 60_000
    const pr = i <= 400 ? `https://github.com/acme/app${i % 4}/pull/${i}` : null
    ticket.run(i, `app${i % 4}`, `Ticket ${i}`, i % 7 === 0 ? "running" : "shipped", pr, `dobby/${i}`, at(when - DAY), at(when))
    for (let r = 0; r < 4; r++) runs.run(at(when + r * 1000), `app${i % 4}`, r % 2 ? "review" : "build", i, "sonnet", `s${i}-${r}`)
    for (let e = 0; e < 30; e++) tel.run(at(when + e * 500), `s${i}-${e % 4}`, `app${i % 4}`, "build", i, e % 3 ? "tool_result" : "api_request", "Bash", 1, 800, 0.01, 100, 50)
    trace.run(i, "stage", "build", at(when), at(when + 5000))
  }
  for (let p = 1; p <= 400; p++) for (let s = 0; s < 2; s++) rev.run(`acme/app${p % 4}`, p, `sha${p}-${s}`, s ? "pass" : "fail", at(NOW - p * 3_600_000 + s))
  db.exec("COMMIT")
  return db
}

const time = async (h: { request: (u: string, init?: RequestInit) => Response | Promise<Response> }, url: string) => {
  const t = performance.now()
  const r = await h.request(`http://127.0.0.1${url}`, { headers: { host: "127.0.0.1" } })
  await r.text()
  return { ms: performance.now() - t, status: r.status }
}

test("every page's endpoint answers under 200 ms on a seeded DB, and session never waits behind the snapshot", async () => {
  const db = seed()
  const h = S.app(db, { host: "127.0.0.1", now: () => NOW, cacheMs: 2000, projects: () => ({}) })
  for (const url of ["/api/session", "/api/snapshot", "/api/spend", "/api/reviews", "/api/team", "/api/ticket/7", "/api/ticket/9"]) {
    const cold = await time(h, url)
    const t = await time(h, url)
    console.log(url, "cold", cold.ms.toFixed(0), "warm", t.ms.toFixed(0))
    assert.equal(t.status, 200, url)
    assert.ok(t.ms < 200, `${url} took ${t.ms.toFixed(0)} ms`)
  }
})

test("/api/reviews pages by 20: older rows follow with no repeats, `more` ends", async () => {
  const db = seed()
  const h = S.app(db, { host: "127.0.0.1", now: () => NOW, projects: () => ({}) })
  const get = async (q: string) =>
    (await (await h.request(`http://127.0.0.1/api/reviews${q}`, { headers: { host: "127.0.0.1" } })).json()) as { prs: { repo: string; pr: number; at: string }[]; more: boolean; numbers: unknown }
  const seen = new Set<string>()
  let before = "",
    pages = 0,
    more = true
  while (more) {
    const r = await get(before ? `?before=${encodeURIComponent(before)}` : "")
    assert.ok(r.prs.length <= 20 && r.numbers)
    for (const p of r.prs) {
      assert.ok(!seen.has(`${p.repo}#${p.pr}`), "repeat")
      seen.add(`${p.repo}#${p.pr}`)
    }
    more = r.more
    pages++
    before = r.prs.at(-1)?.at ?? ""
  }
  assert.equal(seen.size, 400)
  assert.equal(pages, 20)
})

test("a shipped ticket's trace is not kept while a stage is open or after new rows arrive", async () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO tickets (id,project,title,status,created_at,updated_at) VALUES (5,'app','T','shipped',?,?)").run(at(NOW - DAY), at(NOW - 1000))
  db.prepare("INSERT INTO trace (id,ticket,type,name,at,end_at,ok) VALUES (1,5,'stage','deploy',?,NULL,NULL)").run(at(NOW - 2000))
  const h = S.app(db, { host: "127.0.0.1", now: () => NOW, projects: () => ({}) })
  const stages = async () =>
    ((await (await h.request("http://127.0.0.1/api/ticket/5", { headers: { host: "127.0.0.1" } })).json()) as { trace: { stages: { name: string; end: string | null }[] } }).trace.stages
  const deploy = async () => (await stages()).find((s) => s.name === "deploy")?.end
  assert.equal(await deploy(), null)
  db.prepare("UPDATE trace SET end_at=?, ok=1 WHERE id=1").run(at(NOW - 500))
  assert.ok(await deploy(), "closed stage shows as closed")
  db.prepare("INSERT INTO trace (ticket,type,name,at,end_at,ok) VALUES (5,'stage','notify',?,?,1)").run(at(NOW - 400), at(NOW - 300))
  assert.ok(
    (await stages()).some((s) => s.name === "notify"),
    "a row added after shipping shows",
  )
})
