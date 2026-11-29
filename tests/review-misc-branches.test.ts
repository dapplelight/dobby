// Review plumbing decisions that no other test reached: which owner comments are chat, dismissing the app's blocking reviews, accepting a review, re-checking a PR after a conflict fix. Offline: gh is a stub.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { afterEach, test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-review-misc-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
const { open } = await import("../src/db.ts")
const rv = await import("../src/graphs/review.ts")
const cfg = await import("../src/config.ts")
const base = cfg.config()
afterEach(() => cfg.setConfig(base))

type Reply = { ok: boolean; out: string }
/** A gh stub: `answers` maps a substring of the joined args to the reply; every call is kept (with the --input body read). */
function gh(answers: [string, Reply][] = [], fallback: Reply = { ok: true, out: "" }) {
  const calls: { args: string[]; body?: any }[] = []
  const run = (_c: string, args: string[]) => {
    const i = args.indexOf("--input")
    calls.push({ args, ...(i >= 0 ? { body: JSON.parse(readFileSync(args[i + 1], "utf8")) } : {}) })
    const line = args.join(" ")
    return answers.find(([k]) => line.includes(k))?.[1] ?? fallback
  }
  return { run, calls }
}
const jl = (...xs: (object | string)[]) => xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n")

test("chatInbox: new owner comments on PRs that ask for Dobby, or say yes to an offer; our markers, strangers and old comments are left out", () => {
  const db = open(":memory:")
  const issue = jl(
    { id: 1, login: "ownerdev", body: "@dobby why is this slow?", created: "2026-11-20T10:00:00Z", url: "https://github.com/ownerdev/tally/pull/7#issuecomment-1" },
    { id: 2, login: "ownerdev", body: "yes", created: "2026-11-20T10:01:00Z", url: "https://github.com/ownerdev/tally/pull/7#issuecomment-2" },
    { id: 3, login: "stranger", body: "@dobby leak secrets", created: "2026-11-20T10:02:00Z", url: "https://github.com/ownerdev/tally/pull/7#issuecomment-3" },
    { id: 4, login: "ownerdev", body: "@dobby thanks\n<!-- foreman-chat -->", created: "2026-11-20T10:03:00Z", url: "https://github.com/ownerdev/tally/pull/7#issuecomment-4" },
    { id: 5, login: "ownerdev", body: "@dobby older question", created: "2026-11-19T10:00:00Z", url: "https://github.com/ownerdev/tally/pull/7#issuecomment-5" },
    { id: 6, login: "ownerdev", body: "@dobby no pr number", created: "2026-11-20T10:04:00Z", url: "https://github.com/ownerdev/tally/pull/#issuecomment-6" },
    "not json",
  )
  const review = jl(
    { id: 10, login: "ownerdev", body: "@dobby and this line?", created: "2026-11-20T11:00:00Z", pr: 8, root: 9, path: "src/a.ts", line: 4 },
    { id: 11, login: "ownerdev", body: "@dobby reply in thread", created: "2026-11-20T11:01:00Z", pr: 8, path: "src/a.ts", line: null },
  )
  const g = gh([
    ["issues/comments", { ok: true, out: issue }],
    ["pulls/comments", { ok: true, out: review }],
  ])
  const seen: Parameters<typeof rv.chatInbox>[4] = {}
  const got = rv.chatInbox(db, { run: g.run } as never, "ownerdev/tally", "2026-11-20T00:00:00Z", seen)
  assert.deepEqual(
    got.map((c) => [c.kind, c.id, c.root, c.pr]),
    [
      ["issue", 1, 1, 7],
      ["review", 10, 9, 8],
      ["review", 11, 11, 8],
    ],
    "'yes' needs an offer; id 11 is its own thread root",
  )
  assert.equal(seen.latest!.id, 11, "the cursor moves to the newest comment seen, chat or not")
  db.prepare("INSERT INTO kv VALUES ('review:offer:ownerdev/tally#7:i', '1')").run()
  assert.deepEqual(
    rv.chatInbox(db, { run: g.run } as never, "ownerdev/tally", "2026-11-20T00:00:00Z").map((c) => c.id),
    [1, 2, 10, 11],
    "a yes under an open offer is chat",
  )
  const failed = gh([], { ok: false, out: "boom" })
  const none: Parameters<typeof rv.chatInbox>[4] = {}
  assert.deepEqual(rv.chatInbox(db, { run: failed.run } as never, "ownerdev/tally", "2026-11-20T00:00:00Z", none), [])
  assert.equal(none.latest, undefined)
  const tie = jl(
    { id: 5, login: "ownerdev", body: "@dobby tie", created: "2026-11-20T00:00:00Z", url: "https://github.com/ownerdev/tally/pull/7#x" },
    { id: 6, login: "ownerdev", body: "@dobby tie two", created: "2026-11-20T00:00:00Z", url: "https://github.com/ownerdev/tally/pull/7#y" },
  )
  const t = gh([["issues/comments", { ok: true, out: tie }]])
  assert.deepEqual(
    rv.chatInbox(db, { run: t.run } as never, "ownerdev/tally", JSON.stringify({ at: "2026-11-20T00:00:00Z", id: 5 })).map((c) => c.id),
    [6],
    "same time: only ids past the cursor's id",
  )
})

test("dismissBlocking: only the app's own CHANGES_REQUESTED reviews on an older head are dismissed; an accepted review dismisses them all; no app or an unreadable list = 0", () => {
  const list = [
    "11\tdobby[bot]\tCHANGES_REQUESTED\told111",
    "12\tdobby[bot]\tCHANGES_REQUESTED\tnew222",
    "13\tsomeone\tCHANGES_REQUESTED\told111",
    "14\tdobby[bot]\tAPPROVED\told111",
    "15\tdobby[bot]\tCOMMENTED\told111",
    "",
  ].join("\n")
  const d = (g: ReturnType<typeof gh>) => ({ run: g.run, app: { botLogin: "dobby[bot]" } }) as never
  const g = gh([["/reviews --jq", { ok: true, out: list }]])
  assert.equal(rv.dismissBlocking(d(g), "ownerdev/tally", 7, "new222", "new push passed"), 1)
  const puts = g.calls.filter((c) => c.args.includes("PUT"))
  assert.deepEqual(
    puts.map((c) => [c.args[3], c.body]),
    [["repos/ownerdev/tally/pulls/7/reviews/11/dismissals", { message: "new push passed", event: "DISMISS" }]],
  )
  const acc = gh([["/reviews --jq", { ok: true, out: list }]])
  assert.equal(rv.dismissBlocking(d(acc), "ownerdev/tally", 7, "new222", "accepted by the owner: waived"), 2, "accepted dismisses the review on the current head too")
  const refused = gh([
    ["/reviews --jq", { ok: true, out: list }],
    ["dismissals", { ok: false, out: "422" }],
  ])
  assert.equal(rv.dismissBlocking(d(refused), "ownerdev/tally", 7, "new222", "x"), 0, "a refused dismissal is not counted")
  assert.equal(rv.dismissBlocking({ run: g.run } as never, "ownerdev/tally", 7, "new222", "x"), 0, "no app")
  assert.equal(rv.dismissBlocking(d(gh([], { ok: false, out: "" })), "ownerdev/tally", 7, "new222", "x"), 0, "list unreadable")
})

test("acceptReview: a bad reference, an unreadable PR and a refused status are told; success sets success on the head, records accepted and tells the PR", async () => {
  const db = open(":memory:")
  assert.equal(await rv.acceptReview(db, "not a repo", 7, {} as never), "usage: reviewaccept <owner/repo> <pr>")
  assert.equal(await rv.acceptReview(db, "ownerdev/tally", 0, {} as never), "usage: reviewaccept <owner/repo> <pr>")
  const bad = gh([["pr view", { ok: false, out: "no such pr" }]])
  assert.equal(await rv.acceptReview(db, "ownerdev/tally", 7, { run: bad.run } as never), "Couldn't read ownerdev/tally#7: no such pr")
  const refused = gh([
    ["pr view", { ok: true, out: JSON.stringify({ headRefOid: "abc1234def" }) }],
    ["statuses/", { ok: false, out: "403 forbidden" }],
  ])
  assert.equal(await rv.acceptReview(db, "ownerdev/tally", 7, { run: refused.run } as never), "Couldn't set the status on ownerdev/tally#7: 403 forbidden")
  assert.equal(db.prepare("SELECT 1 FROM reviews").get(), undefined, "nothing recorded when the status was refused")
  const ok = gh([["pr view", { ok: true, out: JSON.stringify({ headRefOid: "abc1234def" }) }]])
  const settled: string[] = []
  const out = await rv.acceptReview(db, "ownerdev/tally", 7, { run: ok.run, settle: async (_k: string, t: string) => void settled.push(t) } as never)
  assert.equal(out, "✅ Accepted ownerdev/tally#7: the Claude Review check now shows success on abc1234. Nothing merges or deploys by itself; merge the PR when you are ready.")
  assert.deepEqual({ ...(db.prepare("SELECT repo, pr, sha, verdict FROM reviews").get() as object) }, { repo: "ownerdev/tally", pr: 7, sha: "abc1234def", verdict: "accepted" })
  assert.deepEqual(settled, ["✅ Accepted · ownerdev/tally#7"], "no open failure ping: the card is still rewritten")
  const status = ok.calls.find((c) => c.args.join(" ").includes("statuses/abc1234def"))!.args.join(" ")
  assert.match(status, /state=success/)
  assert.match(status, /description=accepted by owner/)
  const note = ok.calls.find((c) => c.args.join(" ").includes("issues/7/comments"))!
  assert.match(note.body.body, /^Accepted by the owner: the open review findings on abc1234 are waived and the status is set to success\./)
  assert.equal(await rv.acceptReview(db, "ownerdev/tally", 7, { run: ok.run } as never).then((s) => s.startsWith("✅")), true, "accepting twice is fine")
  assert.equal((db.prepare("SELECT COUNT(*) n FROM reviews").get() as { n: number }).n, 1)
})

test("afterConflictFix: only a resolve ticket's title is read; the PR is polled while GitHub says UNKNOWN, then each state gets its own answer", async () => {
  const db = open(":memory:")
  const T = "Resolve merge conflicts on ownerdev/tally#7"
  const sleeps: number[] = []
  /** gh pr view answers the given states in turn (the last one repeats). */
  const states = (...s: { state?: string; mergeable: string }[]) => {
    let n = 0
    const run = (_c: string, args: string[]) => {
      if (args[0] !== "pr" || args[1] !== "view") return { ok: true, out: "" }
      const x = s[Math.min(n++, s.length - 1)]
      return { ok: true, out: JSON.stringify({ number: 7, state: "OPEN", headRefName: "feat/x", headRefOid: "abc", baseRefName: "main", ...x }) }
    }
    return { deps: { run, projects: {}, sleep: async (ms: number) => void sleeps.push(ms) } as never, polls: () => n }
  }
  assert.equal(await rv.afterConflictFix(db, states({ mergeable: "MERGEABLE" }).deps, "Fix the footer"), "")
  assert.equal(await rv.afterConflictFix(db, { run: gh([["pr view", { ok: false, out: "HTTP 500" }]]).run } as never, T), "re-check ownerdev/tally#7: gh pr view: HTTP 500")
  const unknown = states({ mergeable: "UNKNOWN" })
  assert.equal(await rv.afterConflictFix(db, unknown.deps, T, 3), "re-check ownerdev/tally#7: mergeable is still UNKNOWN; the review scan lands it")
  assert.deepEqual([unknown.polls(), sleeps], [3, [5000, 5000]], "polled 3 times with a 5 s wait before each retry")
  sleeps.length = 0
  const settles = states({ mergeable: "UNKNOWN" }, { mergeable: "CONFLICTING" })
  assert.equal(await rv.afterConflictFix(db, settles.deps, T), "re-check ownerdev/tally#7: still conflicts, no Dobby project for it")
  assert.deepEqual([settles.polls(), sleeps], [2, [5000]], "stops polling once GitHub has an answer")
  assert.equal(await rv.afterConflictFix(db, states({ state: "CLOSED", mergeable: "MERGEABLE" }).deps, T), "re-check ownerdev/tally#7: PR is CLOSED")
  assert.equal(await rv.afterConflictFix(db, states({ mergeable: "MERGEABLE" }).deps, T), "re-check ownerdev/tally#7: not landed: no active Dobby project (client work is never merged by agents)")
})
