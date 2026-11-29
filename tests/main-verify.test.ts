// #2311: a PR whose verify failed on its base cannot merge until verify passes there; after a merge the new main is verified once,
// and a red main names the PR that broke it and files ONE fix ticket that links it. Stubbed gh/git; no network.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-mainverify-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const { landPr, markVerifyFailed, verifyGate } = await import("../src/merge.ts")
const { freshenBase, ticketBrokenOnBase, verifyFailedOnBase } = await import("../src/graphs/ticket.ts")
const { culprit, mergedPrs, verifyMainAfterMerge } = await import("../src/mainverify.ts")

type Out = { ok: boolean; out: string }
const gh =
  (calls: string[], mergeable = true) =>
  (cmd: string, args: string[]): Out => {
    calls.push(`${cmd} ${args.slice(0, 2).join(" ")}`)
    const a = args.join(" ")
    if (a.includes("pr checks")) return { ok: true, out: "[]" }
    if (a.includes("pr merge")) return { ok: mergeable, out: "" }
    if (a.includes("pr view")) return { ok: true, out: "MERGED" }
    if (a.includes("compare/")) return { ok: true, out: "0" } // not behind its base
    return { ok: true, out: "" }
  }

test("a PR whose verify failed on its base is marked, and landPr will not merge it until verify passes there", async () => {
  const db = open(":memory:")
  assert.equal(verifyFailedOnBase("rebased onto main but verify failed there, so the branch is as built"), true)
  assert.equal(verifyFailedOnBase("main moved; the builder's rebase failed verify, so the branch is as built"), true)
  assert.equal(verifyFailedOnBase("main moved and the builder could not rebase it in one go"), false)
  assert.equal(verifyFailedOnBase(""), false)
  assert.equal(verifyGate(db, "o/r", 5).mustVerify, false, "an unmarked PR merges as before")
  markVerifyFailed(db, "o/r", 5, "rebased onto main but verify failed there")
  // still red there: no merge call at all
  const calls: string[] = []
  const red = await landPr(gh(calls), {
    repo: "o/r",
    pr: 5,
    sha: "a",
    base: "main",
    merge: ["pr", "merge", "5"],
    ...verifyGate(db, "o/r", 5),
    rebase: () => ({ ok: false, out: "verify failed after rebase:\n1 failing" }),
    sleep: () => {},
  })
  assert.equal(red.ok, false)
  assert.match(red.out, /verify failed on main earlier and does not pass there yet/)
  assert.ok(!calls.some((c) => c.includes("pr merge")), "never merged")
  assert.equal(verifyGate(db, "o/r", 5).mustVerify, true, "the mark stays")
  // verify passes on the current base (even though the head is not behind it): unblocked, merged, mark cleared
  const ok = await landPr(gh(calls), {
    repo: "o/r",
    pr: 5,
    sha: "a",
    base: "main",
    merge: ["pr", "merge", "5"],
    ...verifyGate(db, "o/r", 5),
    rebase: () => ({ ok: true, out: "", sha: "b" }),
    sleep: () => {},
  })
  assert.equal(ok.ok, true)
  assert.equal(verifyGate(db, "o/r", 5).mustVerify, false)
})

test("freshenBase: a rebase whose verify fails leaves the branch as built and the note says verify failed", async () => {
  const sh = (cmd: string) => ({ ok: !cmd.startsWith("git merge-base") && !cmd.startsWith("test"), out: cmd === "git rev-parse HEAD" ? "abc\n" : "" })
  const note = await freshenBase({ sh, base: "main", verify: async () => ({ ok: false, out: "boom" }), resume: async () => {} })
  assert.ok(verifyFailedOnBase(note), note)
})

test("culprit: one merge since the last green names its PR; several list candidates; no green on record says so", () => {
  const log = "aaa111111\tAdd x (#41)\nbbb222222\tMerge pull request #42 from o/b\nccc333333\tplain commit"
  assert.deepEqual(mergedPrs(log), ["#41", "#42", "ccc3333"])
  assert.match(culprit("o/r", ["#41"], 41, { sha: "g", pr: 40 }), /^PR #41 \(https:\/\/github.com\/o\/r\/pull\/41\)$/)
  assert.match(culprit("o/r", ["#41", "#42"], 42, { sha: "g", pr: 40 }), /^one of PR #41 .*PR #42 .*PR #40/)
  assert.match(culprit("o/r", [], 42), /PR #42 .*no earlier green main/)
})

const project = { repo: "/repo", base: "main", verify: "npm test", install: "true" }
const git =
  (head: { sha: string }, log: () => string, calls: string[] = []) =>
  (cmd: string, args: string[]): Out => {
    calls.push(`${cmd} ${args.join(" ")}`)
    if (args[0] === "rev-parse") return { ok: true, out: `${head.sha}\n` }
    if (args[0] === "log") return { ok: true, out: log() }
    return { ok: true, out: "" }
  }
const tickets = (db: ReturnType<typeof open>) => db.prepare("SELECT title, done_when FROM tickets ORDER BY id").all() as { title: string; done_when: string }[]

test("verify main after a merge: green is recorded; red names the PR and files ONE ticket linking it, never a second for the same tests", async () => {
  const db = open(":memory:")
  const head = { sha: "sha1" }
  let out: Out = { ok: true, out: "" },
    verified = 0
  const run = git(head, () => "sha2\tBreak things (#12)\n")
  const o = { project: "tally", p: project, repo: "o/tally", run, install: async () => ({ ok: true, out: "" }), verify: async () => (verified++, out) }
  assert.match(await verifyMainAfterMerge(db, { ...o, pr: 11 }), /main is green after #11/)
  assert.equal(tickets(db).length, 0)
  // merge #12 breaks main
  head.sha = "sha2"
  out = { ok: false, out: "✖ parses the statement (3ms)\n✖ totals add up (1ms)\n" }
  const said = await verifyMainAfterMerge(db, { ...o, pr: 12 })
  assert.match(said, /main is red after #12\. Broken by PR #12/)
  const t = tickets(db)
  assert.equal(t.length, 1)
  assert.equal(t[0].title, "Fix tests failing on main")
  assert.match(t[0].done_when, /Caused by: PR #12 \(https:\/\/github.com\/o\/tally\/pull\/12\)/)
  assert.match(t[0].done_when, /parses the statement/)
  // the next merge finds the same tests red: no second ticket
  head.sha = "sha3"
  await verifyMainAfterMerge(db, { ...o, pr: 13 })
  assert.equal(tickets(db).length, 1, "same failing tests, one ticket")
  // a failure with no test names (typecheck) files its own single ticket once
  head.sha = "sha4"
  out = { ok: false, out: "src/a.ts(3,1): error TS2322: nope\n" }
  await verifyMainAfterMerge(db, { ...o, pr: 14 })
  await verifyMainAfterMerge(db, { ...o, pr: 15 })
  assert.equal(tickets(db).length, 1, "the typecheck failure joins the open ticket, no new one")
  assert.equal(verified, 5, "verify ran once per merged PR")
})

test("a ticket a builder filed first (same names, no cause) gets the 'Caused by:' line when verify main finds the same tests", async () => {
  const db = open(":memory:")
  const names = ["parses the statement", "totals add up"]
  ticketBrokenOnBase(db, "tally", project, names) // a builder's verify found them first: no cause
  assert.ok(!/Caused by:/.test(tickets(db)[0].done_when))
  const head = { sha: "sha2" }
  const o = {
    project: "tally",
    p: project,
    repo: "o/tally",
    run: git(head, () => "sha2\tBreak things (#12)\n"),
    install: async () => ({ ok: true, out: "" }),
    verify: async () => ({ ok: false, out: names.map((n) => `✖ ${n} (1ms)`).join("\n") }),
  }
  await verifyMainAfterMerge(db, { ...o, pr: 12 })
  assert.equal(tickets(db).length, 1)
  assert.match(tickets(db)[0].done_when, /Caused by: PR #12 \(https:\/\/github.com\/o\/tally\/pull\/12\)/)
  ticketBrokenOnBase(db, "tally", project, names, {}, "broken", culprit("o/tally", [], 12)) // same cause again: unchanged
  assert.equal(tickets(db)[0].done_when.match(/Caused by:/g)?.length, 1)
})

test("verify main: one run per PR, one at a time per repo, and merge.verifyMainAfter false turns it off", async () => {
  const db = open(":memory:")
  let active = 0,
    peak = 0,
    runs = 0
  const o = {
    project: "tally",
    p: project,
    repo: "o/tally",
    run: git({ sha: "s" }, () => ""),
    install: async () => ({ ok: true, out: "" }),
    verify: async () => {
      runs++
      peak = Math.max(peak, ++active)
      await new Promise((r) => setTimeout(r, 10))
      active--
      return { ok: true, out: "" }
    },
  }
  const run = git({ sha: "a" }, () => "")
  await Promise.all([1, 2, 3].map((n) => verifyMainAfterMerge(db, { ...o, run: git({ sha: `s${n}` }, () => ""), pr: n })))
  assert.equal(peak, 1, "never two verifies at once in one repo")
  await verifyMainAfterMerge(db, { ...o, run, pr: 1 })
  assert.equal(runs, 3, "a PR already looked at is not verified again")
  setConfig({ ...config(), merge: { verifyMainAfter: false } })
  try {
    assert.equal(await verifyMainAfterMerge(db, { ...o, run, pr: 99 }), "")
    assert.equal(runs, 3)
  } finally {
    setConfig(undefined)
  }
  assert.equal(config().merge?.verifyMainAfter, undefined, "default: unset = on")
})
