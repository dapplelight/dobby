// Reviews and the pull request view: findings kept per row, the review numbers, GET /api/ticket/:id and /api/reviews, the diff (clipped, read only from the project's clone), and the finding actions through their three doors.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { mock, test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-reviews-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const D = await import("../src/dashboard.ts")
const S = await import("../src/dashboard-server.ts")
const A = await import("../src/actions.ts")
const F = await import("../src/findings.ts")
const { windowStart } = await import("../src/config.ts")
const G = await import("../src/graphs/review.ts")
const { DIFF_MAX, diffTextReader } = await import("../src/diffstat.ts")
const { parseDiff } = await import("../src/diff-parse.ts")
const { TicketDetail, ReviewsPage } = await import("../src/api-schema.ts")

const NOW = Date.parse("2026-10-20T12:00:00Z")
const WEEK = 7 * 86_400_000
const at = (ms: number) => new Date(ms).toISOString()
const kv = (db: any, k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v
const find = (path: string, line: number, severity: "high" | "medium" | "low" = "medium", problem = `Problem at ${path}:${line}`, suggestion?: string) => ({
  path,
  line,
  severity,
  problem,
  fix: "",
  suggestion,
})
const review = (db: any, repo: string, pr: number, sha: string, verdict: string, when: number, tookMin: number | null = 6) =>
  db
    .prepare("INSERT INTO reviews (repo,pr,sha,choice,by,verdict,cost,at,took_ms) VALUES (?,?,?,'sonnet','rule',?,0.2,?,?)")
    .run(repo, pr, sha, verdict, at(when), tookMin === null ? null : tookMin * 60_000)
const DIFF = ["diff --git a/api/orders.ts b/api/orders.ts", "--- a/api/orders.ts", "+++ b/api/orders.ts", "@@ -1,2 +1,4 @@", " keep", "+one", "+two", " tail", ""].join("\n")

test("findings: stored per head, unsafe paths dropped, a re-reported one is not doubled, a gone one is fixed, an open thread stays open", () => {
  const db = open(":memory:")
  F.saveFindings(db, "acme/shop", 7, "s1", 1, at(NOW - 3000), [find("a.ts", 10, "high"), find("b.ts", 5), find("c.ts", 1, "low"), find("../../etc/passwd", 1), find("/abs/path", 2)])
  const rows = (sha: string) => db.prepare("SELECT path, state FROM findings WHERE sha=? ORDER BY path").all(sha) as { path: string; state: string }[]
  assert.deepEqual(
    rows("s1").map((r) => r.path),
    ["a.ts", "b.ts", "c.ts"],
    "paths up a directory or absolute are never stored",
  )
  F.saveFindings(db, "acme/shop", 7, "s2", 2, at(NOW - 2000), [find("a.ts", 10, "high", "Same problem again")], [{ path: "b.ts", line: 5 }])
  assert.deepEqual(
    rows("s1").map((r) => [r.path, r.state]),
    [
      ["b.ts", "open"],
      ["c.ts", "fixed"],
    ],
  ) // a.ts moved to s2; b.ts has an open thread; c.ts is gone
  assert.equal(rows("s2").length, 1)
  assert.equal(F.findingsOf(db, "acme/shop", 7).length, 3)
  assert.equal(F.findingsOf(db, "fork/shop", 7).length, 3, "matched on repo name and number")
  assert.equal(F.kindOf("Add a test for the empty list"), "Missing test")
  assert.equal(F.kindOf("User input reaches the query unescaped"), "Security")
  assert.equal(F.kindOf("Hmm"), "Other")
})

test("a merged finding (#2316): one row with its other lines, unsafe ones dropped, counted once, and the ticket view lists every line", () => {
  const db = open(":memory:")
  const f = {
    ...find("a.ts", 10, "high", "Expected built from the result"),
    also: [
      { path: "a.ts", line: 20 },
      { path: "b.ts", line: 3 },
      { path: "../x", line: 1 },
    ],
  }
  F.saveFindings(db, "acme/shop", 7, "s1", 1, at(NOW), [f, find("c.ts", 1, "low")])
  assert.equal(F.findingsOf(db, "acme/shop", 7).length, 2, "13 lines or 3, one finding is one row")
  const row = F.findingsOf(db, "acme/shop", 7)[0]
  assert.deepEqual(F.alsoOf(row.also), [
    { path: "a.ts", line: 20 },
    { path: "b.ts", line: 3 },
  ])
  assert.equal(F.alsoText(row.also), " Also on: a.ts:20, b.ts:3")
  assert.equal(F.alsoText(F.findingsOf(db, "acme/shop", 7)[1].also), "", "a one-line finding has no also")
  assert.deepEqual(F.alsoOf("not json"), [])
})

test("review numbers: six weekly send-back rates, median review time, share of findings fixed, reverts", () => {
  const db = open(":memory:")
  // week w (0 = oldest of the six, the newest starting at midnight six days back) holds w+2 pull requests, the first sent back: rates 50, 33, 25, 20, 17, 14
  let n = 0
  const start = windowStart(7, NOW)
  for (let w = 0; w < 6; w++) for (let i = 0; i < w + 2; i++) review(db, "acme/shop", 100 + n, `h${n++}`, i === 0 ? "fail" : "pass", start - (5 - w) * WEEK + 3_600_000 * (i + 1) + 1000, 2 + (n % 5))
  review(db, "acme/shop", 100 + n - 1, "again", "pass", NOW - 60_000, 3) // a second round of a PR this week: still one pull request
  const m = F.reviewNumbers(db, NOW)
  assert.deepEqual(
    m.weeks.map((w) => w.pct),
    [50, 33, 25, 20, 17, 14],
  )
  assert.equal(m.weeks.at(-1)!.reviews, 7)
  assert.equal(m.reviewed, 7)
  assert.equal(m.sentBackPct, 14) // this week's reviews only
  assert.ok(m.medianMinutes! >= 2 && m.medianMinutes! <= 6)
  // 10 findings: 4 fixed, 1 queued, 2 dismissed, 3 open; fixed + queued + ruled = 50 %
  const states = ["fixed", "fixed", "fixed", "fixed", "queued", "dismissed", "dismissed", "open", "open", "open"]
  states.forEach((st, i) =>
    db
      .prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,round,state,at) VALUES ('acme/shop',1,?,?,?,?,?,?,1,?,?)")
      .run(`s${i}`, "f.ts", i, i < 2 ? "high" : i < 5 ? "medium" : "low", i < 4 ? "Missing test" : "Edge case", "p", st, at(NOW - 3_600_000)),
  )
  db.prepare("INSERT INTO runs (at,project,kind,ok,human) VALUES (?, 'shop', 'build', 1, 'reverted')").run(at(NOW - 3_600_000))
  const m2 = F.reviewNumbers(db, NOW)
  assert.deepEqual(m2.findings, { total: 10, fixed: 5, dismissed: 2, open: 3 })
  assert.equal(m2.fixedPct, 50)
  assert.equal(m2.reverts, 1)
  assert.equal(m2.weeks.at(-1)!.reviews, m2.reviewed, "the newest week bar is the headline")
  assert.deepEqual(
    m2.kinds.map((k) => [k.kind, k.b, k.s, k.n]),
    [
      ["Edge case", 0, 1, 5],
      ["Missing test", 2, 2, 0],
    ],
  )
  assert.equal(F.reviewNumbers(open(":memory:"), NOW).medianMinutes, null, "no reviews: no median")
})

const withPr = () => {
  const db = open(":memory:")
  db.prepare(
    "INSERT INTO tickets (id,project,title,status,note,branch,created_at,updated_at) VALUES (198,'shop','Bulk delete','fixing','https://github.com/acme/shop/pull/198','dobby/198-bulk',?,?)",
  ).run(at(NOW - WEEK), at(NOW - 3600))
  review(db, "acme/shop", 198, "r1", "fail", NOW - 7200_000, 9)
  review(db, "acme/shop", 198, "r2", "fail", NOW - 3600_000, 8)
  F.saveFindings(db, "acme/shop", 198, "r1", 1, at(NOW - 7200_000), [find("api/orders.ts", 3, "high", "No undo.", "two2")])
  F.saveFindings(db, "acme/shop", 198, "r2", 2, at(NOW - 3600_000), [find("api/orders.ts", 3, "high", "Still no undo.", "two2"), find("api/orders.ts", 99, "low", "Naming.")])
  return db
}
const diffOf =
  (text = DIFF) =>
  () => ({ text, clipped: 0 })

test("ticketDetail: files with add and del, findings with their line's own text, rounds, and the diff; shaped as the schema says", () => {
  const db = withPr()
  const t = D.ticketDetail(db, 198, NOW, diffOf())!
  TicketDetail.parse(JSON.parse(JSON.stringify(t)))
  assert.deepEqual(t.files, [{ path: "api/orders.ts", add: 2, del: 0, blocking: 1, findings: 2 }])
  const f = t.findings.find((x) => x.line === 3)!
  assert.equal(f.was, "two")
  assert.equal(f.suggestion, "two2")
  assert.equal(f.round, 2)
  assert.equal(f.state, "open")
  assert.equal(f.word, "Blocking")
  assert.equal(t.findings.find((x) => x.line === 99)!.was, null)
  assert.deepEqual(
    t.rounds.map((r) => [r.n, r.verdict]),
    [
      [1, "fail"],
      [2, "fail"],
    ],
  )
  assert.match(t.rounds[1].what, /^Changes requested: Still no undo; Naming/)
  assert.equal(D.ticketDetail(db, 198, NOW)!.diff, null, "no reader: no diff")
  assert.equal(D.ticketDetail(db, 1, NOW), null)
  const r = D.reviewsPage(db, NOW)
  ReviewsPage.parse(JSON.parse(JSON.stringify(r)))
  assert.equal(r.prs[0].ticket, 198)
  assert.equal(r.prs[0].round, 2)
  assert.deepEqual([r.prs[0].b, r.prs[0].s, r.prs[0].n], [1, 0, 1])
  assert.equal(r.prs[0].tookMin, 8)
})

test("ticketDetail outside: the reader's answer is added and fits the schema; no reader, no graph or no PR: the field is absent, never an error", () => {
  const db = withPr()
  const out = [{ file: "api/orders.ts", name: "remove", total: 1, callers: [{ file: "web/list.ts", line: 4, tested: false }] }]
  const seen: string[][] = []
  const t = D.ticketDetail(db, 198, NOW, diffOf(), (project, repo, diff) => (seen.push([project, repo, diff]), out))!
  assert.deepEqual(t.outside, out)
  assert.deepEqual(seen, [["shop", "acme/shop", DIFF]])
  assert.equal(TicketDetail.safeParse(JSON.parse(JSON.stringify(t))).success, true)
  assert.ok(!("outside" in D.ticketDetail(db, 198, NOW, diffOf())!), "no reader")
  assert.ok(!("outside" in D.ticketDetail(db, 198, NOW, diffOf(), () => null)!), "no graph")
  assert.equal(TicketDetail.safeParse({ ...JSON.parse(JSON.stringify(t)), outside: [{ file: 1 }] }).success, false)
})

test("diff: clipped at 200 KB with the count left out; read with git in the project's own clone only; a finding's path outside it is never used", () => {
  const calls: { args: string[]; cwd: string }[] = []
  const big = `${DIFF}${"+x\n".repeat(DIFF_MAX)}`
  const read = diffTextReader(
    (args, cwd) => (calls.push({ args, cwd }), big),
    () => ({ shop: { repo: "/clones/shop", base: "main" } as any }),
  )
  const d = read("shop", "dobby/198-bulk")!
  assert.equal(d.text.length, DIFF_MAX)
  assert.equal(d.clipped, big.length - DIFF_MAX)
  // the fake answers the origin/main check too, so the diff is against GitHub's copy of main
  assert.deepEqual(calls, [
    { args: ["rev-parse", "--verify", "--quiet", "origin/main"], cwd: "/clones/shop" },
    { args: ["diff", "origin/main...dobby/198-bulk"], cwd: "/clones/shop" },
  ])
  for (const bad of ["../../etc", "-x", "a b", "a;b", ""]) assert.equal(read("shop", bad), null, bad)
  assert.equal(read("nope", "dobby/1"), null)
  assert.equal(calls.length, 2, "nothing else reached git")
  assert.equal(
    diffTextReader(
      () => null,
      () => ({ shop: { repo: "/c", base: "main" } as any }),
    )("shop", "dobby/1"),
    null,
  )
  // a stored finding whose path leaves the clone (an old row) is not served, and no file is ever opened for it
  const db = withPr()
  for (const p of ["../../etc/passwd", "/etc/passwd"])
    db.prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,round,state,at) VALUES ('acme/shop',198,'r2',?,1,'high','Other','x',2,'open',?)").run(p, at(NOW))
  const t = D.ticketDetail(db, 198, NOW, diffOf())!
  assert.ok(t.findings.length === 2 && t.findings.every((f) => !f.file.includes("..") && !f.file.startsWith("/")))
  assert.equal(parseDiff(DIFF)[0].lines.find((l) => l.new === 3)!.text, "two")
})

const TOKEN = "tok-reviews"
type Reply = { status: number; body: any }
const call = (base: string, o: { method?: string; path: string; body?: object; token?: boolean; origin?: string }) =>
  new Promise<Reply>((ok, bad) => {
    const u = new URL(base)
    const req = request(
      {
        host: u.hostname,
        port: u.port,
        path: o.path,
        method: o.method ?? "GET",
        headers: { ...(o.token === false ? {} : { "x-foreman-token": TOKEN }), origin: o.origin ?? base, "content-type": "application/json" },
      },
      (res) => {
        let b = ""
        res.on("data", (x) => (b += x))
        res.on("end", () => {
          let j: any = b
          try {
            j = JSON.parse(b)
          } catch {}
          ok({ status: res.statusCode!, body: j })
        })
      },
    )
    req.on("error", bad)
    req.end(o.body ? JSON.stringify(o.body) : undefined)
  })
async function up(db = withPr()) {
  const calls: { args: string[]; direct?: boolean }[] = []
  const server = S.createDashboard(db, {
    token: TOKEN,
    now: () => NOW,
    dist: `${dir}/no-dist`,
    diffText: diffOf(),
    exec: async (args, direct) => (calls.push({ args, direct }), { ok: true, out: "done\n" }),
  })
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  return { db, server, calls, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

test("GET /api/ticket/:id and /api/reviews need the token like every /api route, and send the schema's shape", async () => {
  const { server, base } = await up()
  try {
    for (const path of ["/api/ticket/198", "/api/reviews"]) {
      assert.equal((await call(base, { path, token: false })).status, 401, path)
      assert.equal((await call(base, { path })).status, 200, path)
    }
    const t = (await call(base, { path: "/api/ticket/198" })).body
    assert.equal(TicketDetail.safeParse(t).success, true)
    assert.equal(t.files.length, 1)
    assert.equal(t.diff.clipped, 0)
    assert.equal(ReviewsPage.safeParse((await call(base, { path: "/api/reviews" })).body).success, true)
    assert.equal((await call(base, { path: "/api/ticket/9999" })).status, 404)
  } finally {
    server.close()
  }
})

test("finding actions over POST /api/action: token and same-origin first; apply and rule run their verb, dismiss is held 8 s and undo stops it; bad input runs nothing", async () => {
  const { db, server, base, calls } = await up()
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const id = F.findingsOf(db, "acme/shop", 198)[0].id
    const go = (body: object, o: object = {}) => call(base, { method: "POST", path: "/api/action", body, ...o })
    assert.equal((await go({ action: "applyFinding", finding: id }, { token: false })).status, 401)
    assert.equal((await go({ action: "applyFinding", finding: id }, { origin: "http://evil.example" })).status, 403)
    assert.equal(calls.length, 0)
    assert.equal((await go({ action: "applyFinding", finding: id })).status, 200)
    assert.equal((await go({ action: "ruleFromFinding", finding: id, text: "Soft delete is fine here" })).status, 200)
    assert.equal((await go({ action: "ruleFromFinding", finding: id })).status, 200)
    assert.deepEqual(calls, [
      { args: ["applyfinding", String(id)], direct: true },
      { args: ["findingrule", String(id), "Soft delete is fine here"], direct: true },
      { args: ["findingrule", String(id)], direct: true },
    ])
    for (const body of [
      { action: "applyFinding" },
      { action: "dismissFinding", finding: "1" },
      { action: "ruleFromFinding", finding: -1 },
      { action: "applyFinding", finding: 9999 },
      { action: "ruleFromFinding", finding: id, text: 5 },
    ]) {
      const r = await go(body)
      assert.ok(r.status === 400 || r.status === 404, JSON.stringify(body))
      assert.equal(r.body.ok, false)
    }
    assert.equal(calls.length, 3, "a refusal runs nothing")
    const d = await go({ action: "dismissFinding", finding: id })
    assert.equal(d.status, 200)
    assert.ok(d.body.actionId)
    assert.equal(calls.length, 3, "held, not run")
    assert.equal((await go({ action: "undo", actionId: d.body.actionId })).status, 200)
    mock.timers.tick(20_000)
    await new Promise((r) => setImmediate(r))
    assert.equal(calls.length, 3, "an undone dismissal never runs")
    await go({ action: "dismissFinding", finding: id })
    mock.timers.tick(8000)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(calls.at(-1), { args: ["dismissfinding", String(id)], direct: true })
  } finally {
    mock.timers.reset()
    server.close()
  }
})

test("finding actions: dismiss and rule store a learning for the repo and set the state; apply goes through the injected fix", async () => {
  const db = withPr()
  const [a, b] = F.findingsOf(db, "acme/shop", 198)
  const learned = () => JSON.parse(kv(db, "review:learn:acme/shop") ?? "[]") as { path: string; problem: string }[]
  const cards: { text: string; buttons: { data: string }[] }[] = []
  const dd = { ...A.real, inbox: async (text: string, buttons: any) => void cards.push({ text, buttons }) }
  const dismissed = (await A.runAction(db, "dismiss-finding", { id: a.id }, dd)).text
  assert.match(dismissed, /Dismissed/)
  assert.match(dismissed, new RegExp(`Save it as a repo rule\\? "${F.proposeRule(a.problem)}" \\(dobby findingrule ${a.id}\\)`)) // the proposal is one line, "we allow X here"
  assert.equal(F.proposeRule("Totals are summed twice. Remove one."), "We allow this here: Totals are summed twice.")
  assert.deepEqual(
    cards.map((c) => [c.text.includes(F.proposeRule(a.problem)), c.buttons[0].data]),
    [[true, `findingrule ${a.id}`]],
  ) // the card's one tap saves it
  assert.equal(learned().length, 1) // the dismissal itself saves the finding as intentional; the rule waits for the tap
  assert.deepEqual(
    learned().map((l) => [l.path, l.problem]),
    [["api/orders.ts", a.problem]],
  )
  assert.equal(F.findingById(db, a.id)!.state, "dismissed")
  assert.match((await A.runAction(db, "dismiss-finding", { id: a.id })).text, /already dismissed/)
  assert.match((await A.runAction(db, "rule-from-finding", { id: b.id, text: "  Names are the owner's call.  " })).text, /Rule saved/)
  assert.equal(learned()[0].path, "any file")
  assert.equal(learned()[0].problem, "Names are the owner's call.")
  assert.equal(F.findingById(db, b.id)!.state, "ruled")
  assert.equal(G.ruleText("x".repeat(500)).length, 300)
  const seen: number[] = []
  const d = { ...A.real, applyFinding: async (_db: any, id: number) => (seen.push(id), "queued") }
  assert.equal((await A.runAction(db, "apply-finding", { id: b.id }, d)).text, "queued")
  assert.deepEqual(seen, [b.id])
  assert.match((await A.runAction(db, "dismiss-finding", { id: 9999 })).text, /no finding/)
  await assert.rejects(A.runAction(db, "apply-finding", {}, d), /ticket id/)
})

test("apply: a fixed or unknown finding is refused before anything runs", async () => {
  const db = withPr()
  const [a] = F.findingsOf(db, "acme/shop", 198)
  const ran: string[] = []
  const d = { run: (cmd: string) => (ran.push(cmd), { ok: false, out: "" }) } as any
  db.prepare("UPDATE findings SET state='fixed' WHERE id=?").run(a.id)
  assert.match(await G.applyFinding(db, a.id, d, {}), /is fixed; there is nothing to apply/)
  assert.match(await G.applyFinding(db, 9999, d, {}), /no finding/)
  assert.deepEqual(ran, [])
})

test("a pass settles the earlier findings as fixed", () => {
  const db = open(":memory:")
  review(db, "acme/shop", 3, "p1", "fail", NOW - 100_000, 5)
  F.saveFindings(db, "acme/shop", 3, "p1", 1, at(NOW), [find("a.ts", 1, "high")])
  review(db, "acme/shop", 3, "p2", "pass", NOW, 3)
  F.saveFindings(db, "acme/shop", 3, "p2", 2, at(NOW), [], [])
  assert.deepEqual(
    F.findingsOf(db, "acme/shop", 3).map((f) => f.state),
    ["fixed"],
  )
})

test("UAT 3 Nov: a PR no ticket made shows its own title; /api/tickets lists every ticket for the palette", async () => {
  const db = withPr()
  review(db, "acme/shop", 731, "z1", "pass", NOW - 3_600_000)
  assert.equal(D.reviewsPage(db, NOW).prs.find((p) => p.pr === 731)!.title, "Pull request 731") // no title stored yet
  db.prepare("UPDATE reviews SET title='Bump the lockfile' WHERE pr=731").run()
  assert.equal(D.reviewsPage(db, NOW).prs.find((p) => p.pr === 731)!.title, "Bump the lockfile")
  db.prepare("UPDATE tickets SET status='done' WHERE id=198").run()
  const { server, base } = await up(db)
  try {
    assert.equal((await call(base, { path: "/api/tickets", token: false })).status, 401)
    const all = (await call(base, { path: "/api/tickets" })).body as { id: number; ref: string; status: string }[]
    const t = all.find((x) => x.id === 198)!
    assert.equal(t.status, "done")
    assert.match(t.ref, /#198$/)
  } finally {
    server.close()
  }
})
