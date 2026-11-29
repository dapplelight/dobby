// What the owner reads: word-boundary cuts, the missing-id answer, did-you-mean, grouped inbox, and no bare ids in status, inbox or scoreboard. Offline.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-readable-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))
writeFileSync(`${dir}/projects/tally/dobby.md`, "---\nbase: main\nverify: npm test\n---\n## Goals\n- Ship")
const { open } = await import("../src/db.ts")
const { addTicket, setTicket } = await import("../src/lib.ts")
const { wordClip, missingId, unknownCommand, humanCause, testerNote, prFooter } = await import("../src/plain-words.ts")
const { inboxText } = await import("../src/mcp-apps.ts")
const { stampPrBody, GATE_DEFAULTS } = await import("../src/gates.ts")
const { statusText, scoreboardText } = await import("../src/view.ts")

const env = { ...process.env, DOBBY_DIR: `${dir}/cli`, JEV_API_KEY: "" }
const cli = (...a: string[]) => spawnSync(new URL("../bin/dobby", import.meta.url).pathname, a, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] })

test("wordClip cuts at a word boundary, never mid-word", () => {
  assert.equal(wordClip("At the weekly limit nothing new starts and the user sees one calm message", 30), "At the weekly limit nothing…")
  assert.equal(wordClip("short", 30), "short")
  assert.equal(wordClip("Supercalifragilisticexpialidocious and more", 10), "Supercalifragilisticexpialidocious…") // a first word longer than the limit stays whole
})

test("a missing or non-numeric ticket id gets one answer for every command that takes an id, and exits 1", () => {
  assert.match(missingId("queue", [])!, /^No ticket number given\.\nNext: run dobby list to find it, then: dobby queue 12$/)
  assert.match(missingId("retry", ["banana"])!, /"banana" is not a ticket number/)
  const a = ["#12"]
  assert.equal(missingId("show", a), null)
  assert.deepEqual(a, ["12"], "a leading # is fine")
  assert.equal(missingId("status", []), null)
  for (const c of ["queue", "retry", "show", "cancel", "merge"]) {
    const r = cli(c)
    assert.equal(r.status, 1, c)
    assert.match(r.stderr, /No ticket number given/)
    assert.doesNotMatch(r.stderr + r.stdout, /NaN/)
  }
})

test("an invalid pause target exits 1", () => {
  const r = cli("pause", "banana")
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Pause what\?/)
})

test("unknown command: did you mean, and the CLI form of an MCP name", () => {
  assert.match(unknownCommand("pauses", ["pause", "status"]), /dobby pause status/)
  assert.match(unknownCommand("staus", ["pause", "status", "show"]), /Did you mean: dobby status\?/)
  assert.match(unknownCommand("zzzzzz", ["pause", "status"]), /Run dobby help to see every command\.$/)
})

test("raw errors become plain causes", () => {
  assert.equal(humanCause('Post "https://api.github.com/graphql": read tcp 172.16.0.2:53827->20.207.73.85:443: read: connection reset by peer')?.key, "network")
  assert.equal(humanCause("Could not resolve hostname github.com")?.key, "network")
  assert.equal(humanCause("no test command for sample-app: set verify in projects/sample-app.md")?.key, "verify:sample-app")
  assert.equal(humanCause("check failed: test (test)")?.key, "tests-failed")
  assert.equal(humanCause("checks still running after 40 min")?.key, "checks-hang")
  assert.equal(humanCause("something unknown"), null)
})

const failed = (db: ReturnType<typeof open>, title: string, note: string) => {
  const id = addTicket(db, { project: "tally", title }).id
  setTicket(db, id, { status: "failed", note })
  return id
}

test("inbox groups tickets that share a cause, in plain words, three lines once and the tickets by name", () => {
  const db = open(":memory:")
  for (let i = 1; i <= 7; i++) failed(db, `Check screen ${i}`, "no test command for sample-app: set verify in projects/sample-app.md")
  for (let i = 1; i <= 2; i++)
    failed(db, `Publish fix ${i}`, 'ship: could not read the checks, PR left open: Post "https://api.github.com/graphql": read tcp 172.16.0.2:1->20.207.73.85:443: read: connection reset by peer')
  failed(db, "Odd one", "Something odd happened")
  const t = inboxText(db, Date.now())
  assert.match(t, /^10 things need you\. Start with the first one below\./)
  assert.match(
    t,
    /7 sample-app tasks can't start: the project has no test command\.\n  Next: add a test command in projects\/sample-app\.md\. Then retry each ticket below with: dobby retry <ticket number>\./,
  )
  assert.match(t, /2 finished tickets are not published: GitHub dropped the connection\./)
  assert.equal((t.match(/^  - (?!and )/gm) ?? []).length, 5 + 2, "5 of the 7 shown (+2 more), both of the 2")
  assert.match(t, /and 2 more/)
  assert.doesNotMatch(t, /read tcp|172\.16|connection reset by peer/, "no raw network errors")
  assert.ok(t.indexOf("7 sample-app") < t.indexOf("2 finished"), "biggest group first")
  assert.match(t, /Odd one \(tally, ticket \d+\)\n  Not finished: Something odd happened\n  Next:/)
})

test("no line of status, inbox or scoreboard shows an id without a title next to it", () => {
  const db = open(":memory:")
  failed(db, "Publish fix", "connection reset by peer")
  const text = [statusText(db, Date.now()), inboxText(db, Date.now()), scoreboardText({ opened: 2, sentBack: 1, merged: 1, sentBackPrs: [{ repo: "o/r", pr: 9, url: "", rounds: 2 }] })].join("\n")
  for (const l of text.split("\n")) {
    if (!/#\d+|ticket \d+/.test(l)) continue
    assert.doesNotMatch(l, /^\s*[-•]?\s*(#\d+|ticket \d+)/, l)
    assert.match(l, /[A-Za-z]{3,}[^#\n]*(\(|#)/, `title before the id: ${l}`)
  }
})

test("PR footer: the tester note shows only when it adds something; the Verified-by stamp inside <details> is still read and rewritten", async () => {
  assert.equal(testerNote("Shows the order total on the cart page.", "shows the order total on the cart page"), "")
  assert.equal(testerNote("Shows the total.", "Discount codes are not counted."), "Not done / risks\nDiscount codes are not counted.\n\n")
  assert.equal(prFooter("Show the order total", 2623, "passed"), "Built by Dobby for: Show the order total (ticket 2623). Tests: passed. Review: Dobby reviews it next.")
  let body = "Did the thing.\n\nCloses o/r#9\n\n<details><summary>Checks</summary>\n\nMerge: approved by the owner\n\nVerified-by: tests=pass tester=pass review=none device=none\n\n</details>"
  const run = (_c: string, a: string[]) => {
    if (a[1] === "view") return { ok: true, out: `${body}\n` }
    body = a[a.indexOf("--body") + 1]
    return { ok: true, out: "" }
  }
  await stampPrBody(run, "o/r", 5, "Verified-by: tests=pass tester=pass review=2 rounds device=none", GATE_DEFAULTS)
  assert.match(body, /<details>[\s\S]*Verified-by: tests=pass tester=pass review=2 rounds device=none[\s\S]*<\/details>/)
  assert.match(body, /\nCloses o\/r#9\n/, "Closes stays as it was")
})
