// A bug ticket or a revert that points at a reviewed PR: recorded once, one card, one tap adds a check, the scoreboard counts it.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-misses-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const { traceMisses, tapMiss, checksFor, pickChecks, citedChecks, bumpChecks, pruneable, pruneChecks } = await import("../src/misses.ts")
type Check = import("../src/misses.ts").Check
const { scoreboard, scoreboardText } = await import("../src/view.ts")
const { extras } = await import("../src/reviewer/prompt.ts")
const { DEFAULTS } = await import("../src/reviewer/settings.ts")

const NOW = Date.parse("2026-11-01T12:00:00Z")
const REPO = "acme/widgets"
const setup = () => {
  const db = open(":memory:")
  const rev = (pr: number, verdict: string) =>
    db.prepare("INSERT INTO reviews (repo,pr,sha,verdict,at) VALUES (?,?,?,?,?)").run(REPO, pr, `sha${pr}`, verdict, new Date(NOW - 86_400_000).toISOString())
  const ticket = (title: string, done_when: string, onto: string | null = null) =>
    db
      .prepare("INSERT INTO tickets (project,title,done_when,onto,created_at,updated_at) VALUES ('widgets',?,?,?,?,?)")
      .run(title, done_when, onto, new Date(NOW).toISOString(), new Date(NOW).toISOString())
  return { db, rev, ticket }
}
const cards: { text: string; buttons: { text: string; data: string }[]; key: string }[] = []
const send = async (text: string, buttons: { text: string; data: string }[], key: string) => {
  cards.push({ text, buttons, key })
}
const gh =
  (state: string, prs: unknown[] = []) =>
  (_c: string, args: string[]) => ({ ok: true, out: args[1] === "view" ? `${state}\n` : JSON.stringify(prs) })
const opts = (run: ReturnType<typeof gh>, on = true) => ({ run, repos: [REPO], on: () => on, send, now: NOW })

test("a bug ticket that names a merged, reviewed PR is recorded once with one card; the tap adds the check", async () => {
  const { db, rev, ticket } = setup()
  rev(7, "pass")
  ticket("Bug: totals wrong after refund", `Fixes a regression from https://github.com/${REPO}/pull/7`)
  cards.length = 0
  const out = await traceMisses(db, opts(gh("MERGED")))
  assert.equal(out.length, 1)
  assert.equal(cards.length, 1)
  assert.match(cards[0].text, /Missed in review: Bug: totals wrong after refund \(widgets PR 7\)/)
  assert.deepEqual(
    cards[0].buttons.map((b) => b.data),
    ["misscheck 1", "missdrop 1"],
  )
  assert.deepEqual(await traceMisses(db, opts(gh("MERGED"))), [], "a second scan repeats nothing")
  assert.equal(cards.length, 1)
  assert.match(
    tapMiss(db, "misscheck", 1, () => 20),
    /Check added/,
  )
  const [c] = checksFor(db, REPO)
  assert.deepEqual(
    [c.id, c.text, c.source, c.paths, c.words],
    [1, "Check that a change does not bring back this bug: Bug: totals wrong after refund", `https://github.com/${REPO}/pull/7`, [], ["totals", "refund"]],
    "no file list from gh: the title's words are the trigger",
  )
  assert.match(
    tapMiss(db, "misscheck", 1, () => 20),
    /already ruled/,
  )
  const sb = scoreboard(db, 7, NOW + 1000)
  assert.deepEqual([sb.missed, sb.checksAdded], [1, 1])
  assert.match(scoreboardText(sb), /1 bug got past review this week; 1 new check now catches them/)
  assert.match(
    extras(DEFAULTS, { checks: checksFor(db, REPO) }),
    /CHECKS FROM PAST MISSES[\s\S]*- \[check 1\] [^\n]*totals wrong after refund \(missed in https:\/\/github\.com\/acme\/widgets\/pull\/7\)/,
  )
})

const diffOf = (path: string, ...lines: string[]) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n${lines.join("\n")}`
const chk = (id: number, o: Partial<Check> = {}): Check => ({ id, text: `check ${id}`, source: "", paths: [], words: [], fires: 0, catches: 0, ...o })
const S = { checkTriggers: true, untriggeredChecks: "always" as "always" | "skip", maxChecksPerReview: 10 }

test("the missed PR's files become the check's path trigger; a review gets only the checks its diff triggers", async () => {
  const { db, rev, ticket } = setup()
  rev(7, "pass")
  ticket("Bug: totals wrong after refund", `https://github.com/${REPO}/pull/7`)
  await traceMisses(
    db,
    opts((_c, args) => ({ ok: true, out: args[1] === "view" ? "MERGED\nsrc/cart/total.ts\nsrc/cart/refund.ts\n" : "[]" })),
  )
  assert.match(
    tapMiss(db, "misscheck", 1, () => 20),
    /touches 2 file/,
  )
  const all = checksFor(db, REPO)
  assert.deepEqual([all[0].paths, all[0].words], [["src/cart/total.ts", "src/cart/refund.ts"], []])
  assert.deepEqual(
    pickChecks(all, ["src/cart/total.ts"], diffOf("src/cart/total.ts", "+x"), S).map((c) => c.id),
    [1],
  )
  assert.deepEqual(pickChecks(all, ["docs/a.md"], diffOf("docs/a.md", "+x"), S), [], "another file: not triggered")
})

test("matching: path globs, diff words in changed lines only, untriggered by setting, checkTriggers false = all", () => {
  const all = [chk(1, { paths: ["src/pay/**"] }), chk(2, { words: ["refund"] }), chk(3)]
  const ids = (files: string[], diff: string, s = S) => pickChecks(all, files, diff, s).map((c) => c.id)
  assert.deepEqual(ids(["src/pay/x.ts"], diffOf("src/pay/x.ts", "+a")), [1, 3])
  assert.deepEqual(ids(["a.ts"], diffOf("a.ts", "+const Refund = 1")), [2, 3], "word matches case-insensitively")
  assert.deepEqual(ids(["a.ts"], diffOf("a.ts", " refund in an unchanged line", "+b")), [3], "context lines do not trigger")
  assert.deepEqual(ids(["a.ts"], diffOf("a.ts", "+refunds")), [3], "whole words only")
  assert.deepEqual(ids(["a.ts"], diffOf("a.ts", "+b"), { ...S, untriggeredChecks: "skip" }), [])
  assert.deepEqual(ids(["a.ts"], diffOf("a.ts", "+b"), { ...S, checkTriggers: false }), [1, 2, 3])
  const legacy = setup().db
  legacy.prepare("INSERT INTO kv VALUES ('review:checks:acme/widgets', ?)").run(JSON.stringify(["Check old thing"]))
  assert.deepEqual(
    pickChecks(checksFor(legacy, REPO), ["a.ts"], "", S).map((c) => c.text),
    ["Check old thing"],
    "a plain-text check from before triggers is untriggered",
  )
})

test("cap: at most maxChecksPerReview, triggered before untriggered", () => {
  const all = [chk(1), chk(2), ...Array.from({ length: 12 }, (_, i) => chk(10 + i, { paths: ["**"] }))]
  const got = pickChecks(all, ["a.ts"], "", S)
  assert.equal(got.length, 10)
  assert.ok(
    got.every((c) => c.id >= 10),
    "the 10 triggered ones fill the cap",
  )
  assert.equal(pickChecks(all, ["a.ts"], "", { ...S, maxChecksPerReview: 3 }).length, 3)
})

test("citation: a finding citing [check N] counts a catch for that check only if it was given; fires count per review", () => {
  const { db } = setup()
  db.prepare("INSERT INTO kv VALUES ('review:checks:acme/widgets', ?)").run(JSON.stringify([chk(4), chk(5)]))
  const given = checksFor(db, REPO)
  const cited = citedChecks([{ problem: "[check 4] refund total can go negative", trigger: "" }, { problem: "[check 99] not given" }, { problem: "plain finding" }], given)
  assert.deepEqual(cited, [4])
  bumpChecks(
    db,
    REPO,
    given.map((c) => c.id),
    "fires",
    NOW,
  )
  bumpChecks(db, REPO, cited, "catches", NOW)
  assert.deepEqual(
    checksFor(db, REPO).map((c) => [c.id, c.fires, c.catches, c.last]),
    [
      [4, 1, 1, new Date(NOW).toISOString()],
      [5, 1, 0, new Date(NOW).toISOString()],
    ],
  )
})

test("prune selection: idle pruneIdleDays, or pruneFiresNoCatch fires with no catch; a catch or recent fire keeps it", () => {
  const day = 86_400_000,
    iso = (ms: number) => new Date(ms).toISOString()
  const all = [
    chk(1, { added: iso(NOW - 100 * day) }), // never fired, added 100 days ago: idle
    chk(2, { added: iso(NOW - 200 * day), last: iso(NOW - 10 * day), fires: 3 }), // fired recently
    chk(3, { last: iso(NOW - day), fires: 50 }), // noise
    chk(4, { last: iso(NOW - day), fires: 80, catches: 1 }), // caught once: kept
    chk(5), // no dates (legacy): never idle
  ]
  assert.deepEqual(
    pruneable(all, { pruneIdleDays: 90, pruneFiresNoCatch: 50 }, NOW).map((p) => [p.check.id, p.why]),
    [
      [1, "idle 100 days"],
      [3, "50 fires, no catch"],
    ],
  )
})

test("monthly prune: observe records and removes nothing; enforce removes and sends one card; once a month; off does nothing", async () => {
  const day = 86_400_000
  const seed = () => {
    const { db } = setup()
    db.prepare("INSERT INTO kv VALUES ('review:checks:acme/widgets', ?)").run(
      JSON.stringify([chk(1, { added: new Date(NOW - 100 * day).toISOString(), source: "https://github.com/acme/widgets/pull/7" }), chk(2, { added: new Date(NOW).toISOString() })]),
    )
    return db
  }
  const sent: string[] = []
  const run = (db: ReturnType<typeof seed>, mode: "off" | "observe" | "enforce", now = NOW) =>
    pruneChecks(db, {
      repos: [REPO],
      settings: () => ({ pruneChecks: mode, pruneIdleDays: 90, pruneFiresNoCatch: 50 }),
      send: async (t) => {
        sent.push(t)
      },
      now,
    })
  const off = seed()
  assert.deepEqual(await run(off, "off"), [])
  const obs = seed()
  assert.match((await run(obs, "observe"))[0], /1 miss check\(s\) would be pruned/)
  assert.equal(checksFor(obs, REPO).length, 2)
  assert.deepEqual(
    obs
      .prepare("SELECT gate, outcome FROM gate_events")
      .all()
      .map((r) => ({ ...(r as object) })),
    [{ gate: "pruneChecks", outcome: "would-block" }],
  )
  const enf = seed()
  assert.match((await run(enf, "enforce"))[0], /pruned 1/)
  assert.deepEqual(
    checksFor(enf, REPO).map((c) => c.id),
    [2],
  )
  assert.equal(sent.length, 1)
  assert.match(sent[0], /\[check 1\][\s\S]*idle 100 days; from https:\/\/github\.com\/acme\/widgets\/pull\/7/)
  assert.deepEqual(await run(enf, "enforce", NOW + 10 * day), [], "not again within the month")
})

test("not traced: tracing off, PR never reviewed, PR still open, a fix ticket on the PR's own branch, a ticket that is not a bug", async () => {
  const { db, rev, ticket } = setup()
  rev(7, "pass")
  ticket("Bug: crash on empty cart", `see https://github.com/${REPO}/pull/7`)
  assert.deepEqual(await traceMisses(db, opts(gh("MERGED"), false)), [], "off")
  assert.deepEqual(await traceMisses(db, opts(gh("OPEN"))), [], "open PR")
  const b = setup()
  b.ticket("Bug: crash on empty cart", `see https://github.com/${REPO}/pull/9`)
  assert.deepEqual(await traceMisses(b.db, opts(gh("MERGED"))), [], "never reviewed")
  const c = setup()
  c.rev(7, "pass")
  c.ticket("Bug: crash", `https://github.com/${REPO}/pull/7`, "dobby/12")
  c.ticket("Add a dark theme", `https://github.com/${REPO}/pull/7`)
  assert.deepEqual(await traceMisses(c.db, opts(gh("MERGED"))), [], "own branch / not a bug")
  assert.equal(scoreboard(c.db, 7, NOW).missed, 0)
})

test("a revert PR (GitHub's wording) points at the reviewed PR; dropping it adds no check", async () => {
  const { db, rev } = setup()
  rev(5, "fail")
  cards.length = 0
  const out = await traceMisses(
    db,
    opts(
      gh("MERGED", [
        { number: 11, title: 'Revert "Cache prices (#5)"', body: `Reverts ${REPO}#5`, mergedAt: "2026-10-31T00:00:00Z" },
        { number: 12, title: "Add search", body: "" },
      ]),
    ),
  )
  assert.equal(out.length, 1)
  assert.match(cards[0].text, /sent back \(and it was merged later\)[\s\S]*revert PR #11 undid it[\s\S]*Cache prices/)
  assert.match(
    tapMiss(db, "missdrop", 1, () => 20),
    /Dropped/,
  )
  assert.deepEqual(checksFor(db, REPO), [])
  assert.equal(scoreboard(db, 7, NOW + 1000).missed, 0)
})

test("a revert PR that is open or closed unmerged is not a miss", async () => {
  const { db, rev } = setup()
  rev(5, "fail")
  const prs = [
    { number: 11, title: 'Revert "Cache prices (#5)"', body: `Reverts ${REPO}#5`, mergedAt: null },
    { number: 13, title: 'Revert "Cache prices (#5)"', body: `Reverts ${REPO}#5` },
  ]
  assert.deepEqual(await traceMisses(db, opts(gh("MERGED", prs))), [])
  assert.equal(scoreboard(db, 7, NOW + 1000).missed, 0)
})

test("a ticket link under another owner stores the miss under the reviewed repo, so the approved check reaches the review", async () => {
  const { db, rev, ticket } = setup()
  rev(7, "pass")
  ticket("Bug: totals wrong", "regression from https://github.com/Fork-Owner/widgets/pull/7")
  assert.equal((await traceMisses(db, opts(gh("MERGED")))).length, 1)
  tapMiss(db, "misscheck", 1, () => 20)
  assert.equal(checksFor(db, REPO).length, 1)
})

test("the bug classifier decides which tickets count: a Jev yes traces a ticket with no bug word, a Jev no skips one with a bug word", async () => {
  const { db, rev, ticket } = setup()
  rev(7, "pass")
  rev(8, "pass")
  ticket("Totals off after a refund", `https://github.com/${REPO}/pull/7`)
  ticket("Bug: rename the crash report page", `https://github.com/${REPO}/pull/8`)
  const out = await traceMisses(db, { ...opts(gh("MERGED")), classify: async (title) => /Totals/.test(title) })
  assert.deepEqual(
    out.map((l) => l.split(" ")[0]),
    ["acme/widgets#7:"],
  )
})

test("a Jev outage cannot stall the scan: PR-linked tickets are classified at most 10 times per scan, once each across observe and trace", async () => {
  const { db, ticket } = setup()
  for (let i = 0; i < 25; i++) ticket(`Totals off ${i}`, `https://github.com/${REPO}/pull/${i + 1}`)
  const asked: number[] = []
  await traceMisses(db, {
    ...opts(gh("MERGED")),
    observe: () => true,
    classify: async (_t, _d, _p, id) => {
      asked.push(id)
      return false
    },
  })
  assert.equal(asked.length, 10)
  assert.equal(new Set(asked).size, 10, "a ticket is never asked twice in one scan")
})

test("saved verdicts do not use up the classify cap, and the newest tickets are asked first", async () => {
  const { db, ticket } = setup()
  for (let i = 0; i < 25; i++) ticket(`Totals off ${i}`, `https://github.com/${REPO}/pull/${i + 1}`)
  const asked: number[] = []
  const classify = Object.assign(
    async (_t: string, _d: string, _p: string, id: number) => {
      asked.push(id)
      return false
    },
    { cached: (id: number) => (id <= 12 ? false : undefined) },
  )
  await traceMisses(db, { ...opts(gh("MERGED")), observe: () => true, classify })
  assert.equal(asked.length, 10, "only real calls count")
  assert.deepEqual(asked, [25, 24, 23, 22, 21, 20, 19, 18, 17, 16], "newest first")
})

test("reportsBug: Jev answers when sure; low confidence, an error or no key gives the keyword guess", async () => {
  const { reportsBug } = await import("../src/jev.ts")
  const answer = (choice: string, confidence: number) => (async () => new Response(JSON.stringify({ answers: { bug: { choice, confidence } } }))) as unknown as typeof fetch
  const was = process.env.JEV_API_KEY
  try {
    process.env.JEV_API_KEY = "test-key"
    assert.deepEqual(await reportsBug("t", "", false, answer("bug", 0.99)), { bug: true, fromJev: true })
    assert.deepEqual(await reportsBug("t", "", true, answer("not-bug", 0.99)), { bug: false, fromJev: true })
    assert.deepEqual(await reportsBug("t", "", true, answer("not-bug", 0.5)), { bug: true, fromJev: false }, "low confidence: the guess")
    assert.deepEqual(
      await reportsBug("t", "", false, (async () => {
        throw new Error("down")
      }) as unknown as typeof fetch),
      { bug: false, fromJev: false },
      "error: the guess",
    )
    process.env.JEV_API_KEY = ""
    assert.deepEqual(await reportsBug("t", "", true, answer("not-bug", 0.99)), { bug: true, fromJev: false }, "no key: the guess")
  } finally {
    if (was === undefined) delete process.env.JEV_API_KEY
    else process.env.JEV_API_KEY = was
  }
})

const C = "c".repeat(40),
  D = "d".repeat(40)
const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -5,2 +5,3 @@",
  "-x",
  "-y",
  "+z",
  "diff --git a/src/new.ts b/src/new.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/new.ts",
  "@@ -0,0 +1,4 @@",
].join("\n")
const blameRun = (c: string, args: string[]) => {
  if (c === "gh" && args[0] === "pr") return { ok: true, out: "abc1234\n" }
  if (c === "git" && args[0] === "diff") return { ok: true, out: DIFF }
  if (c === "git" && args[0] === "blame") return { ok: true, out: [C, C, D].map((s, i) => `${s} ${i + 5} ${i + 5}${i ? "" : " 3"}\nauthor x`).join("\n") }
  if (c === "git" && args[0] === "log") return { ok: true, out: args[3] === C ? "Add cart totals (#7)\n" : "Older work (#3)\n" }
  return { ok: false, out: "" }
}

test("a post-ship bug ticket gets the PR whose lines its fix changed (git blame); one that names a PR keeps that one; found once, not again", async () => {
  const { blameCause } = await import("../src/misses.ts")
  assert.equal(blameCause(blameRun, REPO, "/clone", 20), `https://github.com/${REPO}/pull/7`, "two of three blamed lines are PR 7's; the added-only file blames nothing")
  assert.equal(
    blameCause((c, a) => (c === "gh" ? { ok: false, out: "" } : blameRun(c, a)), REPO, "/clone", 20),
    null,
    "gh failed: could not look",
  )
  assert.equal(
    blameCause((c, a) => (a[0] === "diff" ? { ok: false, out: "" } : blameRun(c, a)), REPO, "/clone", 20),
    null,
    "merge commit not fetched yet: could not look",
  )
  assert.equal(
    blameCause((c, a) => (c === "gh" ? { ok: true, out: "null\n" } : blameRun(c, a)), REPO, "/clone", 20),
    undefined,
    "no merge commit: nothing to blame",
  )
  const { db } = setup()
  const ship = (title: string, done: string, fix: number) =>
    db
      .prepare("INSERT INTO tickets (project,title,done_when,status,note,created_at,updated_at) VALUES ('widgets',?,?,'shipped',?,?,?)")
      .run(title, done, `https://github.com/${REPO}/pull/${fix}`, new Date(NOW).toISOString(), new Date(NOW).toISOString())
  ship("Bug: totals wrong after refund", "", 20)
  ship("Bug: crash on empty cart", `caused by https://github.com/${REPO}/pull/5`, 21)
  ship("Add a dark theme", "", 22)
  let calls = 0
  const run = (c: string, a: string[]) => (a[0] === "diff" && calls++, blameRun(c, a))
  const o = { ...opts(run), dir: () => "/clone" }
  const out = await traceMisses(db, o)
  assert.deepEqual(out, [`ticket #1: bug caused by https://github.com/${REPO}/pull/7`, `ticket #2: bug caused by https://github.com/${REPO}/pull/5`])
  assert.deepEqual(db.prepare("SELECT id, caused_by FROM tickets ORDER BY id").all(), [
    { id: 1, caused_by: `https://github.com/${REPO}/pull/7` },
    { id: 2, caused_by: `https://github.com/${REPO}/pull/5` },
    { id: 3, caused_by: "" },
  ])
  const before = calls
  assert.deepEqual(await traceMisses(db, o), [])
  assert.equal(calls, before, "traced tickets are not looked at again")
  const asked: number[] = []
  await traceMisses(db, {
    ...o,
    classify: async (_t, _d, _p, id) => {
      asked.push(id)
      return true
    },
  })
  assert.ok(!asked.includes(3), "a ticket judged not a bug is not classified again")
  const { board, verifyBoardLine } = await import("../src/verify-board.ts")
  assert.deepEqual(
    board(db, 30, NOW + 1000).bugs.map((b) => b.ticket),
    [1, 2],
  )
  assert.match(verifyBoardLine(db, 30, NOW + 1000), /2 post-ship bug\(s\) traced to their cause \(#1 from acme\/widgets#7, #2 from acme\/widgets#5\)/)
  const { showText } = await import("../src/actions.ts")
  assert.match(await showText(db, 1, "short"), /caused by: https:\/\/github\.com\/acme\/widgets\/pull\/7/)
})

test("blame: a failed gh or git call leaves caused_by NULL so the next scan retries; one scan examines at most 5 tickets, found or not", async () => {
  const { db } = setup()
  const ship = (d: typeof db, title: string, fix: number) =>
    d
      .prepare("INSERT INTO tickets (project,title,done_when,status,note,created_at,updated_at) VALUES ('widgets',?,'','shipped',?,?,?)")
      .run(title, `https://github.com/${REPO}/pull/${fix}`, new Date(NOW).toISOString(), new Date(NOW).toISOString())
  ship(db, "Bug: totals wrong after refund", 20)
  let fetched = false
  const run = (c: string, a: string[]) => (a[0] === "diff" && !fetched ? { ok: false, out: "" } : blameRun(c, a))
  const o = { ...opts(run), dir: () => "/clone" }
  assert.deepEqual(await traceMisses(db, o), [])
  assert.equal((db.prepare("SELECT caused_by FROM tickets WHERE id=1").get() as { caused_by: string | null }).caused_by, null, "diff failed: not marked as looked")
  fetched = true
  assert.deepEqual(await traceMisses(db, o), [`ticket #1: bug caused by https://github.com/${REPO}/pull/7`], "the retry finds it")

  const many = setup().db
  for (let i = 0; i < 8; i++) ship(many, "Bug: nothing blamed", 30 + i)
  await traceMisses(many, { ...opts((c, a) => (c === "gh" && a[1] === "view" ? { ok: true, out: "null\n" } : blameRun(c, a))), dir: () => "/clone" })
  assert.equal((many.prepare("SELECT COUNT(*) n FROM tickets WHERE caused_by=''").get() as { n: number }).n, 5, "tickets with no cause found still count toward the cap")
})
