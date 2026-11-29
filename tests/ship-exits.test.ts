// Ship's exits, each run as its own graph node: push (a fix round), held, conflict, review-fix, merged, failed. Offline: real local git, a stub gh.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-ship-exits-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt` // missing: nothing can reach Discord or GitHub
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
process.env.DOBBY_BUILDER_SANDBOX = "off" // the re-verify of a rebased fix round must not start a nested sandbox
const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" })
const repo = `${dir}/projects/tally`
mkdirSync(`${dir}/projects`, { recursive: true })
g(dir, "init", "-q", "--bare", "-b", "main", "origin.git")
g(dir, "clone", "-q", `${dir}/origin.git`, repo)
const commit = (f: string, text: string) => {
  writeFileSync(`${repo}/${f}`, text)
  g(repo, "add", f)
  g(repo, "commit", "-qm", text)
}
const branch = (name: string, f: string) => {
  g(repo, "checkout", "-qb", name, "main")
  commit(f, `${name}\n`)
  g(repo, "checkout", "-q", "main")
}
commit("a.txt", "base\n")
commit("package.json", `{"scripts":{"test":"exit 0"}}\n`)
g(repo, "push", "-q", "origin", "HEAD:main") // npm test passes in any worktree: a rebased fix round verifies again
branch("dobby/9", "nine.txt")
branch("dobby/8", "eight.txt")
branch("dobby/7", "seven.txt")
g(repo, "checkout", "-qb", "dobby/4", "main")
commit("a.txt", "mine\n")
g(repo, "checkout", "-q", "main")
for (const n of ["dobby/5", "fix/moved", "fix/conflict"]) g(repo, "push", "-q", "origin", `main:refs/heads/${n}`)
/** Someone else pushes `f` to the PR branch `onto` (one commit on main) after prepare. */
const moveOnto = (onto: string, f: string, text: string) => {
  g(repo, "checkout", "-qb", `tmp-${onto.replace("/", "-")}`, "main")
  commit(f, text)
  g(repo, "push", "-q", "origin", `HEAD:refs/heads/${onto}`)
  g(repo, "checkout", "-q", "main")
}
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))
writeFileSync(`${repo}/dobby.md`, "---\nbase: main\nverify: npm test\n---\n## Goals\n- Ship")
// stub gh: the PR view answers with a head that is the pushed one but a url that is no PR, so the review step ends at once ("no pull request found")
mkdirSync(`${dir}/bin`)
writeFileSync(
  `${dir}/bin/gh`,
  `#!/bin/sh\ncase "$*" in *"--json state -"*) cat ${dir}/bin/state; exit 0;; "pr create"*) echo ${"https://github.com/ownerdev/tally/pull/7"}; exit 0;; "pr checks"*) echo "no checks reported"; exit 0;; "api repos/"*compare*) echo 3; exit 0;; esac\nprintf '{"number":7,"headRefOid":"%s","url":"none","author":{"login":"ownerdev"}}' "$(git -C ${repo} rev-parse "$(cat ${dir}/bin/head)")"\n`,
) // the branch the PR "has" as head: dobby/9 unless a test says otherwise; its state is OPEN unless a test says otherwise
writeFileSync(`${dir}/bin/head`, "dobby/9")
writeFileSync(`${dir}/bin/state`, "OPEN")
chmodSync(`${dir}/bin/gh`, 0o755)
writeFileSync(`${dir}/bin/claude`, "#!/bin/sh\nexit 1\n") // a #needs-you card asks Haiku for its summary; failing at once gives the plain card
chmodSync(`${dir}/bin/claude`, 0o755)
process.env.PATH = `${dir}/bin:${process.env.PATH}`

const { open } = await import("../src/db.ts")
const { addTicket, getTicket } = await import("../src/lib.ts")
const { compileTicketGraph, thread, Command } = await import("../src/graphs/ticket.ts")
const db = open()
const app = compileTicketGraph(db)
const URL = "https://github.com/ownerdev/tally/pull/7"
const end = { url: URL, head: "abc1234", stale: "", out: "" }
const ticket = (o: { onto?: string; done_when?: string } = {}) => addTicket(db, { project: "tally", title: "Tidy the readme", ...o }).id
const go = (node: string, ticketId: number, update: Record<string, unknown> = {}) =>
  app.invoke(new Command({ goto: node as "ship", update: { ticketId, branch: "dobby/9", wt: `${dir}/wt`, ...update } }), thread(ticketId)) as Promise<{ outcome: string; log: string[] }>
const kv = (k: string) => {
  const r = db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined
  return r && JSON.parse(r.v)
}
const local = (ref: string) => g(repo, "rev-parse", ref).stdout.trim()
const origin = (ref: string) => g(dir, "--git-dir", `${dir}/origin.git`, "rev-parse", ref).stdout.trim()

test("push exit: a fix round pushes to the PR branch and reviews the head; a stale lease declines; a refused push fails", async () => {
  const id = ticket({ onto: "dobby/5" })
  const ok = await go("shipPush", id, { ontoSha: origin("dobby/5") })
  assert.equal(ok.outcome, "shipped")
  assert.match(ok.log.at(-1)!, /^ship: pushed to dobby\/5, no PR; review not run: no pull request found/)
  assert.equal(origin("dobby/5"), local("dobby/9"))
  assert.deepEqual([getTicket(db, id)!.status, getTicket(db, id)!.note], ["shipped", "pushed to dobby/5"])

  const gone = ticket({ onto: "dobby/5" }) // the PR branch moved since prepare: nothing pushed, nobody pinged
  const declined = await go("shipPush", gone, { branch: "dobby/8", ontoSha: "0".repeat(40) })
  assert.equal(declined.outcome, "declined: PR branch gone")
  assert.equal(getTicket(db, gone)!.status, "declined")
  assert.notEqual(origin("dobby/5"), local("dobby/8"))

  const refused = ticket({ onto: "dobby/5" }) // no lease and a branch that is not a fast-forward: git refuses
  const bad = await go("shipPush", refused, { branch: "dobby/8", ontoSha: "" })
  assert.equal(bad.outcome, "failed: push")
  assert.equal(getTicket(db, refused)!.status, "failed")
  assert.match(getTicket(db, refused)!.note!, /^push to dobby\/5: /)
  assert.match(bad.log.at(-1)!, /^ship: push FAILED: .*\S/) // tick.log gets the reason, not just the word
})

test("push exit: a PR branch that moved while building gets our commits cherry-picked onto its new head, verified, pushed", async () => {
  const sha = origin("fix/moved") // what prepare built on
  moveOnto("fix/moved", "moved.txt", "theirs\n")
  const moved = origin("fix/moved")
  assert.notEqual(moved, sha)
  const id = ticket({ onto: "fix/moved" })
  writeFileSync(`${dir}/bin/head`, "dobby/7")
  const r = await go("shipPush", id, { branch: "dobby/7", wt: `${dir}/wt7`, ontoSha: sha })
  writeFileSync(`${dir}/bin/head`, "dobby/9")
  assert.equal(r.outcome, "shipped")
  assert.match(r.log.at(-1)!, /^ship: moved, rebased onto [0-9a-f]{7}; pushed to fix\/moved, no PR;/)
  assert.deepEqual([getTicket(db, id)!.status, getTicket(db, id)!.note], ["shipped", "pushed to fix/moved"])
  const files = g(dir, "--git-dir", `${dir}/origin.git`, "ls-tree", "--name-only", "fix/moved").stdout.split("\n")
  assert.ok(files.includes("moved.txt") && files.includes("seven.txt"), files.join(",")) // their commit kept, ours on top
  assert.equal(g(dir, "--git-dir", `${dir}/origin.git`, "rev-parse", "fix/moved^").stdout.trim(), moved)
})

test("push exit: a moved PR branch our commits do not apply to declines, branch back as built; a deleted one declines too", async () => {
  const sha = origin("fix/conflict")
  moveOnto("fix/conflict", "a.txt", "theirs\n")
  const before = local("dobby/4")
  const id = ticket({ onto: "fix/conflict" })
  const r = await go("shipPush", id, { branch: "dobby/4", wt: `${dir}/wt4`, ontoSha: sha })
  assert.equal(r.outcome, "declined: PR branch gone")
  assert.match(getTicket(db, id)!.note!, /^PR branch fix\/conflict is gone or moved \(its commits do not apply cleanly on the new fix\/conflict\); nothing pushed$/)
  assert.equal(local("dobby/4"), before)

  const gone = ticket({ onto: "fix/deleted" }) // no such branch on origin: really gone
  const d = await go("shipPush", gone, { branch: "dobby/8", ontoSha: origin("main") })
  assert.equal(d.outcome, "declined: PR branch gone")
  assert.equal(getTicket(db, gone)!.note, "PR branch fix/deleted is gone or moved; nothing pushed")
})

test("ship: a fix round routes to the push exit, a cancelled ticket pushes nothing", async () => {
  const id = ticket({ onto: "dobby/5" })
  assert.equal((await go("ship", id, { ontoSha: origin("dobby/5") })).outcome, "shipped") // dobby/5 already holds dobby/9: nothing new, still shipped
  const stop = ticket({ onto: "dobby/5" })
  db.prepare("INSERT INTO kv VALUES (?, '1')").run(`cancel:${stop}`)
  const r = await go("ship", stop, { branch: "dobby/8", ontoSha: origin("dobby/5") })
  assert.equal(r.outcome, "cancelled")
  assert.notEqual(origin("dobby/5"), local("dobby/8"))
})

test("held exit: the PR stays open, the sweep key carries the approved head, the ticket waits in fixing", async () => {
  const id = ticket()
  const r = await go("shipHeld", id, { decision: "approve", end: { ...end, why: "held, merges paused by you", note: `Held: merges paused by you.\n${URL}` } })
  assert.equal(r.outcome, "held")
  assert.equal(r.log.at(-1), "ship: held, merges paused by you")
  assert.deepEqual(kv("automerge:ownerdev/tally#7"), { ticket: id, rounds: 0, strict: false, approved: "abc1234" })
  assert.deepEqual([getTicket(db, id)!.status, getTicket(db, id)!.note], ["fixing", `Held: merges paused by you.\n${URL}`])
  const other = ticket() // no owner approval: no approved head on the key
  await go("shipHeld", other, { end: { ...end, why: "w", note: "n" } })
  assert.equal(kv("automerge:ownerdev/tally#7").approved, undefined)
})

test("conflict exit: a plain conflict goes back to ready with the done rule extended; a judgement call goes to the owner", async () => {
  const id = ticket({ done_when: "Do the thing" })
  const r = await go("shipConflict", id, { end: { ...end, conflicts: ["a.txt", "b.txt"] } })
  assert.equal(r.outcome, "conflict")
  assert.equal(getTicket(db, id)!.status, "ready")
  assert.equal(getTicket(db, id)!.note, "merge conflict with origin/main in: a.txt, b.txt")
  assert.match(getTicket(db, id)!.done_when, /^Do the thing\nMerge conflict with origin\/main in: a\.txt, b\.txt\. Dobby starts `git merge origin\/main`/)

  const call = ticket()
  const j = await go("shipConflict", call, { end: { ...end, conflicts: ["a.txt"], call: { file: "a.txt", options: ["keep ours", "keep theirs"] } } })
  assert.equal(j.outcome, "failed: needs owner: merge conflict")
  assert.equal(getTicket(db, call)!.status, "failed")
  assert.match(getTicket(db, call)!.note!, /^needs you: /)
})

test("review-fix exit: no auto-fix round could start, so the ticket leaves fixing and the key records the round", async () => {
  const id = ticket()
  const r = await go("shipReviewFix", id, { big: true, end: { ...end, rounds: 2 } }) // gh is a stub: fixReview cannot read the PR, no round starts
  assert.equal(r.outcome, "failed: review")
  assert.deepEqual(kv("automerge:ownerdev/tally#7"), { ticket: id, rounds: 2, strict: true })
  assert.equal(getTicket(db, id)!.status, "failed")
})

test("merged and failed exits set the final ticket state", async () => {
  const id = ticket()
  const m = await go("shipMerged", id, { deps: "left-pad@1.0.0", baseNote: "tests were red", end: { ...end, stale: "base moved" } })
  assert.equal(m.outcome, "shipped")
  assert.equal(m.log.at(-1), `ship: merged ${URL}`)
  assert.equal(getTicket(db, id)!.status, "shipped")
  assert.equal(getTicket(db, id)!.note, `${URL}\nKnown-broken on base, not this change: tests were red\nbase moved\nNew or changed dependencies: left-pad@1.0.0`)

  const bad = ticket()
  const f = await go("shipFailed", bad, { end: { ...end, out: "check failed: lint (CI). PR left open." } })
  assert.equal(f.outcome, "failed: ship")
  assert.equal(getTicket(db, bad)!.status, "failed")
  assert.equal(getTicket(db, bad)!.note, `ship: check failed: lint (CI). PR left open. ${URL}`)
  assert.equal(f.log.at(-1), "ship: FAILED: check failed: lint (CI). PR left open.")
})

test("failed exit: a PR that is already merged ends shipped, never failed", async () => {
  const id = ticket()
  writeFileSync(`${dir}/bin/state`, "MERGED")
  const r = await go("shipFailed", id, { end: { ...end, out: "merge not confirmed" } })
  writeFileSync(`${dir}/bin/state`, "OPEN")
  assert.equal(r.outcome, "shipped")
  assert.equal(getTicket(db, id)!.status, "shipped")
})

test("rebase onto a moved base that fails verify: back to build with the changed files while builds are left; none left = the failed exit", async () => {
  const { rebaseAndPush } = await import("../src/merge.ts")
  const { movedBack } = await import("../src/graphs/ticket.ts")
  const { run } = await import("../src/graphs/review.ts")
  g(repo, "push", "-q", "origin", "dobby/9:refs/heads/dobby/9")
  g(repo, "checkout", "-q", "main")
  commit("moved.txt", "main moved\n")
  g(repo, "push", "-q", "origin", "HEAD:main")
  const x = await rebaseAndPush(run, repo, `${dir}/wt-moved`, "dobby/9", "main", () => ({ ok: false, out: "1 test failed" }))
  assert.equal(x.ok, false)
  assert.deepEqual(x.moved, ["moved.txt"])
  const left = movedBack("main", x.moved!, x.out, true)!
  assert.equal(left.exit, "build") // ship's edge sends exit "build" to the build node
  assert.equal(left.verifyOk, false)
  assert.match(left.feedback!, /^main moved while you built.*Files changed on main: moved\.txt\./)
  assert.equal(movedBack("main", x.moved!, x.out, false), null) // no builds left: ship takes its failed exit
})

test("ship to build in the graph: a moved base that fails verify sends the ticket back to build, and the worktree size and freshenBranch removed is back on the branch", async () => {
  process.env.DOBBY_SLEEP_SCALE = "0" // landPr's waits
  branch("dobby/6", "six.txt")
  g(repo, "push", "-q", "origin", "dobby/6:refs/heads/dobby/6")
  writeFileSync(`${dir}/bin/head`, "dobby/6")
  g(repo, "checkout", "-q", "main")
  commit("package.json", `{"scripts":{"test":"exit 1"}}\n`)
  g(repo, "push", "-q", "origin", "HEAD:main") // today's base fails the tests, so the rebased branch does too
  const id = ticket()
  const wt = `${dir}/wt-back`
  db.prepare("INSERT OR REPLACE INTO reviews (repo,pr,sha,choice,by,verdict,cost,at) VALUES ('ownerdev/tally',7,?,'opus','rule','pass',0,'now')").run(local("dobby/6")) // reviewed already: the review step answers from this row
  let upd: { exit?: string; feedback?: string } | undefined
  for await (const c of await app.stream(
    new Command({ goto: "ship" as const, update: { ticketId: id, branch: "dobby/6", wt, builds: 1, verifyOk: true, verdict: { pass: true, reason: "ok" }, summary: "s" } }),
    { ...thread(id), streamMode: "updates" },
  )) {
    const u = (c as Record<string, { exit?: string; feedback?: string }>).ship
    if (u) {
      upd = u
      break
    } // stop before build runs: only the hand-over is checked
  }
  assert.equal(upd?.exit, "build", JSON.stringify(upd))
  assert.match(upd!.feedback!, /^main moved while you built.*package\.json/)
  assert.ok(existsSync(`${wt}/six.txt`), "build gets its worktree back, on the branch")
  assert.equal(g(wt, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim(), "dobby/6")
})

test("a GitHub network error while shipping leaves the ticket in fixing for the sweep to retry; a real check failure still fails", async () => {
  const { landPr } = await import("../src/merge.ts")
  const { shipWait } = await import("../src/graphs/ticket.ts")
  const land = (checks: string) =>
    landPr((_c: string, a: string[]) => ({ ok: false, out: a.includes("checks") ? checks : "" }), {
      repo: "ownerdev/tally",
      pr: 7,
      sha: "abc1234",
      merge: ["pr", "merge", "7"],
      rebase: () => assert.fail("no rebase"),
      sleep: () => {},
    })
  const tls = await land('Post "https://api.github.com/graphql": net/http: TLS handshake timeout') // the checks read never gets through
  assert.equal(tls.transient, true)
  const wait = shipWait(tls, URL)!
  assert.match(wait.why, /^GitHub unreachable or slow, left to the sweep: could not read the checks/)
  const id = ticket()
  const r = await go("shipHeld", id, { end: { ...end, ...wait } })
  assert.equal(r.outcome, "held")
  assert.equal(getTicket(db, id)!.status, "fixing") // not failed
  assert.equal(kv("automerge:ownerdev/tally#7").ticket, id) // the sweep lands it later
  const red = await land(JSON.stringify([{ name: "lint", bucket: "fail", workflow: "CI" }]))
  assert.equal(shipWait(red, URL), null) // a real failing check goes on to shipFailed
  assert.match(red.out, /^check failed: lint/)
})
