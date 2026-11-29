// Reviewer accuracy (#2315): fix-round outcomes (only `fixed` counts as fixed), the silent audit (review.auditRate), `dobby reviewers`,
// the experiment report's audit rows and the review-model promotion guard, the owner card's "Fix rounds so far" line. Offline, in-memory DB.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-reviewers-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(process.env.DOBBY_CONFIG, JSON.stringify({ pacing: { plan: "max20x" } })) // $26 per 1% of the week
const { open, logRun } = await import("../src/db.ts")
const F = await import("../src/findings.ts")
const V = await import("../src/reviewers.ts")
const S = await import("../src/savings.ts")
const R = await import("../src/experiment-report.ts")
const { baseConfig, experimentSchema } = await import("../src/config.ts")
const { resolve } = await import("../src/reviewer/settings.ts")

const NOW = Date.parse("2026-11-20T12:00:00Z")
const at = (ms: number) => new Date(ms).toISOString()
const review = (db: any, repo: string, pr: number, sha: string, choice: string, verdict: string, ageH = 1) =>
  db.prepare("INSERT INTO reviews (repo,pr,sha,choice,verdict,at) VALUES (?,?,?,?,?,?)").run(repo, pr, sha, choice, verdict, at(NOW - ageH * 3_600_000))
const finding = (db: any, o: { repo?: string; pr?: number; sha?: string; path?: string; line?: number; state?: string; outcome?: string | null; note?: string | null } = {}) =>
  db
    .prepare("INSERT INTO findings (repo,pr,sha,path,line,severity,kind,problem,round,state,at,outcome,outcome_note) VALUES (?,?,?,?,?,'medium','Edge case','p',1,?,?,?,?)")
    .run(o.repo ?? "acme/shop", o.pr ?? 1, o.sha ?? "s1", o.path ?? "a.ts", o.line ?? 1, o.state ?? "open", at(NOW - 3_600_000), o.outcome ?? null, o.note ?? null)

test("settings: review.auditRate defaults to 0.1 and a repo can override it", () => {
  assert.equal(resolve(undefined).auditRate, 0.1)
  assert.equal(resolve({ auditRate: 0.5, repos: { "acme/shop": { auditRate: 0 } } }, "acme/shop").auditRate, 0)
  assert.equal(resolve({ auditRate: 0.5, repos: { "acme/shop": { auditRate: 0 } } }, "acme/blog").auditRate, 0.5)
})

test("parseOutcomes: fixed, disagreed and not needed; a disagreement without a reason is not read; the last line per finding wins", () => {
  const got = F.parseOutcomes(
    [
      "All done.",
      "Finding src/a.ts:12: fixed",
      "- Finding src/b.ts:3: disagreed: the caller already checks null, see c.ts:9.",
      "Finding src/c.ts:7: not needed: the line is dead code removed by the earlier commit",
      "Finding src/d.ts:1: disagreed",
      "Finding src/e.ts:2: disagreed: first",
      "Finding src/e.ts:2: fixed",
    ].join("\n"),
  )
  assert.deepEqual(
    got.map((o) => `${o.path}:${o.line} ${o.outcome}`),
    ["src/a.ts:12 fixed", "src/b.ts:3 disagreed", "src/c.ts:7 not needed", "src/e.ts:2 fixed"],
  )
  assert.match(got[1].note, /caller already checks null/)
  assert.deepEqual(F.parseOutcomes("Finding ../x.ts:1: fixed"), [], "an unsafe path is dropped")
})

test("only 'fixed' counts as fixed: a finding the builder disagreed with does not, even when it is gone from the next head", () => {
  const db = open(":memory:")
  finding(db, { path: "a.ts", state: "fixed" })
  finding(db, { path: "b.ts", state: "fixed" })
  finding(db, { path: "c.ts", state: "fixed" })
  finding(db, { path: "d.ts", state: "queued" })
  assert.equal(
    F.saveOutcomes(db, "acme/shop", 1, [
      { path: "a.ts", line: 1, outcome: "fixed", note: "" },
      { path: "b.ts", line: 1, outcome: "disagreed", note: "intended" },
      { path: "c.ts", line: 1, outcome: "not needed", note: "dead code" },
    ]),
    0,
    "outcomes are stored on open or queued rows: a settled row is left alone",
  )
  db.prepare("UPDATE findings SET state='open' WHERE path IN ('a.ts','b.ts','c.ts')").run()
  assert.equal(
    F.saveOutcomes(db, "acme/shop", 1, [
      { path: "a.ts", line: 1, outcome: "fixed", note: "" },
      { path: "b.ts", line: 1, outcome: "disagreed", note: "intended" },
      { path: "c.ts", line: 1, outcome: "not needed", note: "dead code" },
    ]),
    3,
  )
  db.prepare("UPDATE findings SET state='fixed' WHERE path IN ('a.ts','b.ts','c.ts')").run() // the next head no longer has any of them
  const [a] = F.accuracy(db, NOW + 3_600_000)
  assert.deepEqual([a.fixed, a.dismissed], [2, 2], "a.ts and the unrecorded d.ts (queued) are fixed; b.ts and c.ts are not")
  assert.match(F.accuracyText(F.accuracy(db, NOW + 3_600_000)), /Review comments that led to a fix: 50%\. Per project/, "the accuracy line says the share that led to a fix")
})

test("a disagreed finding that the reviewer reports again keeps the builder's word on the new row", () => {
  const db = open(":memory:")
  F.saveFindings(db, "acme/shop", 1, "h1", 1, at(NOW), [{ path: "a.ts", line: 5, severity: "high", problem: "p" }])
  F.saveOutcomes(db, "acme/shop", 1, [{ path: "a.ts", line: 5, outcome: "disagreed", note: "it is intended" }])
  F.saveFindings(db, "acme/shop", 1, "h2", 2, at(NOW + 1000), [{ path: "a.ts", line: 5, severity: "high", problem: "p" }])
  const rows = db.prepare("SELECT sha, outcome, outcome_note FROM findings").all() as { sha: string; outcome: string; outcome_note: string }[]
  assert.deepEqual(rows, [{ sha: "h2", outcome: "disagreed", outcome_note: "it is intended" }])
})

test("reviewersText: per model and project, bare repo name, `–` and `no audits yet` when there is no data, most reviews first", () => {
  const db = open(":memory:")
  for (let i = 1; i <= 4; i++) review(db, "acme/shop", i, `s${i}`, "sonnet", i === 1 ? "fail" : "pass")
  review(db, "acme/shop", 9, "x", "haiku", "pass")
  finding(db, { repo: "acme/shop", pr: 1, sha: "s1", path: "z.ts", line: 4, state: "open", outcome: "disagreed", note: "z is guarded by the caller" })
  db.prepare("INSERT INTO audits (repo,pr,model,auditor,high,found,at) VALUES ('acme/shop',2,'sonnet','opus',2,'[]',?)").run(at(NOW))
  db.prepare("INSERT INTO audits (repo,pr,model,auditor,high,found,at) VALUES ('acme/shop',3,'sonnet','opus',0,'[]',?)").run(at(NOW))
  db.prepare("INSERT INTO audits (repo,pr,model,auditor,high,found,at) VALUES ('acme/shop',4,'sonnet','opus',NULL,NULL,?)").run(at(NOW)) // skipped: not counted
  db.prepare("INSERT INTO misses (repo,pr,source,what,rule,verdict,state,at) VALUES ('acme/shop',3,'bug','b','r','v','proposed',?)").run(at(NOW))
  const t = V.reviewersText(db, 30, "short", NOW).split("\n")
  assert.equal(t[0], "Reviewers, last 30 days (reviews · sent back · builder disagreed · audit misses · post-ship bugs):")
  assert.equal(t[1], "• sonnet · shop: 4 reviews · 25% sent back · 1 disagreed · 1 missed of 2 audited · 1 bug")
  assert.equal(t[2], "• haiku · shop: 1 review · 0% sent back · 0 disagreed · no audits yet · 0 bugs")
  assert.equal(t.length, 3, "short has no detail lines")
  const full = V.reviewersText(db, 30, "full", NOW).split("\n")
  assert.equal(full[2], "  ↳ z.ts:4 — z is guarded by the caller")
  assert.equal(V.reviewersText(open(":memory:"), 30), "No reviews in the last 30 days.")
  assert.match(V.reviewersText(db, 1, "short", NOW + 5 * 86_400_000), /^No reviews in the last 1 days\.$/, "reviews older than the window are not counted")
})

test("reviewersText: 12 lines at most, then +N more; each reason clipped to 120 characters, 3 disagreements a line", () => {
  const db = open(":memory:")
  for (let i = 0; i < 14; i++) review(db, `acme/p${i}`, 1, "s", "sonnet", "pass")
  for (let i = 0; i < 5; i++) {
    review(db, "acme/p0", 10 + i, `n${i}`, "sonnet", "pass")
    finding(db, { repo: "acme/p0", pr: 10 + i, sha: `n${i}`, line: i, outcome: "disagreed", note: "r".repeat(300) })
  }
  const t = V.reviewersText(db, 30, "full", NOW).split("\n")
  assert.equal(t.filter((l) => l.startsWith("• ")).length, 12)
  assert.equal(t.at(-1), "+2 more")
  const notes = t.filter((l) => l.startsWith("  ↳ "))
  assert.equal(notes.length, 3)
  assert.ok(notes.every((l) => l.length <= "  ↳ a.ts:1 — ".length + 120))
})

test("auditScan: a sampled, merged PR gets one review by a different model; high findings are stored as misses, nothing is posted, a closed PR is skipped once", async () => {
  const db = open(":memory:")
  review(db, "acme/shop", 1, "s1", "sonnet", "pass")
  review(db, "acme/shop", 2, "s2", "sonnet", "pass")
  review(db, "acme/shop", 3, "s3", "sonnet", "fail")
  review(db, "acme/shop", 4, "s4", "haiku", "pass")
  const calls: string[] = [],
    said: string[] = []
  const state: Record<string, string> = { "1": "MERGED", "2": "CLOSED", "4": "OPEN" }
  const d = {
    run: (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.slice(0, 2).join(" ")}`)
      return args[1] === "view" || (args[0] === "pr" && args[1] === "view") ? { ok: true, out: JSON.stringify({ state: state[args[2]], title: "t" }) } : { ok: true, out: "diff --git a/a.ts b/a.ts" }
    },
    claude: async (_db: unknown, o: { model: string; kind: string; prompt: string }) => {
      said.push(`${o.kind}:${o.model}`)
      return {
        ok: true,
        text:
          "```json\n" +
          JSON.stringify({
            summary: "s",
            changes: [],
            risk: "r",
            findings: [
              { path: "a.ts", line: 3, severity: "high", problem: "leaks the key", trigger: "t", fix: "f" },
              { path: "a.ts", line: 4, severity: "low", problem: "nit", trigger: "t", fix: "f" },
            ],
            owner: [],
          }) +
          "\n```",
        cost: 0.1,
      }
    },
  }
  assert.deepEqual(await V.auditScan(db, d as never, { rate: () => 0, now: NOW }), [], "rate 0: no audit, no gh call")
  assert.equal(calls.length, 0)
  const out = await V.auditScan(db, d as never, { rate: () => 1, now: NOW, max: 5 })
  assert.deepEqual(said, ["audit:opus"], "sonnet is audited by opus, once; PR 3 failed its last review and PR 4 is still open")
  assert.match(out[0], /acme\/shop#1: sonnet -> opus, 1 high/)
  const rows = db.prepare("SELECT pr, model, auditor, high FROM audits ORDER BY pr").all()
  assert.deepEqual(rows, [
    { pr: 1, model: "sonnet", auditor: "opus", high: 1 },
    { pr: 2, model: "sonnet", auditor: "opus", high: null },
  ])
  assert.ok(!calls.some((c) => /comment|review|api/.test(c.split(" ")[1] ?? "") && !/view|diff/.test(c)), "nothing is posted")
  said.length = 0
  await V.auditScan(db, d as never, { rate: () => 1, now: NOW, max: 5 })
  assert.deepEqual(said, [], "a PR is audited once")
  assert.match(V.reviewersText(db, 30, "short", NOW), /sonnet · shop: .*1 missed of 1 audited/)
})

test("auditScan: the share follows the rate (a stable pick per PR) and the first reviewer's model never audits itself", () => {
  let n = 0
  for (let pr = 1; pr <= 400; pr++) if (V.sampled("acme/shop", pr, 0.1)) n++
  assert.ok(n > 15 && n < 70, `about 10% of 400 PRs, got ${n}`)
  assert.equal(V.sampled("acme/shop", 7, 0.1), V.sampled("acme/shop", 7, 0.1))
  for (const m of ["haiku", "sonnet", "opus", "something-else"]) assert.notEqual(V.auditorFor(m), m)
})

test("experiment report: 'misses (audit)' and 'post-ship bugs' rows, `–` without data; a review-model arm is not promoted on cost alone", async () => {
  const db = open(":memory:")
  const e = experimentSchema.parse({ name: "rm", arms: [{ name: "opus" }, { name: "sonnet", set: { "review.reviewer": "sonnet" } }] })
  const cfg = { ...baseConfig(), experiments: [e] }
  const mk = (arm: string, n: number, audit?: number, bugs = 0) => {
    const id = Number(
      db
        .prepare("INSERT INTO tickets (project,title,status,note,experiment,created_at,updated_at) VALUES ('shop',?,'shipped',?,?,?,?)")
        .run(`T${n}`, `https://github.com/acme/shop/pull/${n}`, `rm/${arm}`, at(NOW), at(NOW)).lastInsertRowid,
    )
    logRun(db, { project: "shop", kind: "build", ticket: id, ok: true, turns: 1, cost_usd: 1 })
    if (audit !== undefined) db.prepare("INSERT INTO audits (repo,pr,model,auditor,high,found,at) VALUES ('acme/shop',?,'x','y',?,'[]',?)").run(n, audit, at(NOW))
    for (let i = 0; i < bugs; i++)
      db.prepare("INSERT INTO tickets (project,title,status,caused_by,created_at,updated_at) VALUES ('shop',?,'shipped',?,?,?)").run(
        `bug${n}-${i}`,
        `https://github.com/acme/shop/pull/${n}`,
        at(NOW),
        at(NOW),
      ) // post-ship bugs count tickets whose caused_by is the PR
  }
  mk("opus", 1, 0)
  mk("opus", 2)
  mk("sonnet", 3, 2, 1)
  mk("sonnet", 4, 0, 2)
  const r = await R.reportData(db, "rm", cfg)
  const row = (m: string) => r.rows.find((x) => x.metric === m)!
  assert.deepEqual(r.rows.map((x) => x.metric).slice(r.rows.findIndex((x) => x.metric === "reverted")), ["reverted", "misses (audit)", "post-ship bugs", "time to merge"])
  assert.deepEqual(
    row("misses (audit)").arms.map((c) => [c.mean, c.n]),
    [
      [0, 1],
      [0.5, 2],
    ],
    "a mean per ticket with an audit; the unaudited ticket has no value",
  )
  assert.deepEqual(
    row("post-ship bugs").arms.map((c) => c.mean),
    [0, 1.5],
  )
  assert.match(R.renderReport(r), /misses \(audit\) +0 \(n=1\)/)
  assert.equal(await R.reviewModelWhy(db, "rm", "sonnet", cfg), "", "both arms have audit numbers")
  db.prepare("DELETE FROM audits WHERE pr IN (1)").run()
  assert.match(await R.reviewModelWhy(db, "rm", "sonnet", cfg), /Not promoted: sonnet changes the review model.*cost alone/, "no audit numbers for the control: not promoted on cost alone")
  const other = { ...baseConfig(), experiments: [experimentSchema.parse({ name: "o", arms: [{ name: "a" }, { name: "b", set: { "review.maxFindings": 3 } }] })] }
  assert.equal(await R.reviewModelWhy(db, "o", "b", other), "", "an arm that does not change a review model is not held back")
})

test("fixRoundsLine: rounds and cost under 45 characters; plan = % of the week, API key = dollars; nothing without rounds; rounds alone without a cost", () => {
  const db = open(":memory:")
  const branch = "dobby/50"
  assert.equal(S.fixRoundsLine(db, "acme/shop", 9, branch, false), "")
  const orig = Number(db.prepare("INSERT INTO tickets (project,title,status,branch,created_at,updated_at) VALUES ('shop','Add it','fixing',?,'x','x')").run(branch).lastInsertRowid)
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO tickets (project,title,status,onto,created_at,updated_at) VALUES ('shop','Fix review findings on acme/shop#9','shipped',?,'x','x')").run(branch)
  db.prepare("INSERT INTO tickets (project,title,status,onto,created_at,updated_at) VALUES ('shop','Resolve conflicts','shipped',?,'x','x')").run(branch) // not a fix round
  assert.equal(S.fixRoundsLine(db, "acme/shop", 9, branch, false), "Fix rounds so far: 3", "cost unknown")
  logRun(db, { project: "shop", kind: "build", ticket: orig, ok: true, turns: 1, cost_usd: 26 * 3.2 - 1 })
  review(db, "acme/shop", 9, "s", "sonnet", "fail")
  db.prepare("UPDATE reviews SET cost=1 WHERE pr=9").run()
  assert.equal(S.fixRoundsLine(db, "acme/shop", 9, branch, false), "Fix rounds so far: 3 · 3.20% of your week")
  assert.equal(S.fixRoundsLine(db, "acme/shop", 9, branch, true), "Fix rounds so far: 3 · $83.20")
  assert.ok(S.fixRoundsLine(db, "acme/shop", 9, branch, false).length < 45)
  assert.equal(S.moneyText(0.001, true), "<$0.01")
  assert.equal(S.moneyText(0.001, false), "<0.01%")
})

test("dobby reviewers (CLI) and dobby_read view reviewers (MCP) are one action with days default 30", async () => {
  const { runAction, actions } = await import("../src/actions.ts")
  const a = actions.find((x) => x.cli === "reviewers")!
  assert.deepEqual([a.mcp.tool, a.mcp.op], ["dobby_read", "reviewers"])
  const db = open(":memory:")
  assert.equal((await runAction(db, "reviewers", {})).text, "No reviews in the last 30 days.")
  review(db, "acme/shop", 1, "s", "sonnet", "pass", 0)
  assert.match((await runAction(db, "reviewers", { days: 30, detail: "short" })).text, /^Reviewers, last 30 days .*\n• sonnet · shop: 1 review · 0% sent back/)
})

test("a fix round's build prompt asks for one outcome line per finding, and the answer is stored", async () => {
  const { readFileSync } = await import("node:fs")
  const src = readFileSync(new URL("../src/graphs/ticket.ts", import.meta.url), "utf8")
  assert.match(src, /OUTCOMES_ASK/, "the fix-round prompt carries the ask")
  assert.match(src, /saveOutcomes\(db, fixPr\[1\]/, "the builder's answer is stored on the PR's findings")
  assert.match(F.OUTCOMES_ASK, /`Finding <path>:<line>: fixed`.*disagreed: <your reason.*not needed: <your reason/s)
})
