// UAT 26 Oct, CLI group: --help never runs the command, refusals are one line and exit 1, flags come before the project word. Real CLI, temp data dir.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { before, test } from "node:test"
import { commandHelp } from "../src/view.ts"

const dir = mkdtempSync(`${tmpdir()}/dobby-uat-cli-`)
const base = { ...process.env, DOBBY_DIR: dir, DOBBY_SECRETS: `${dir}/s.txt`, DOBBY_CONFIG: `${dir}/config.json`, JEV_API_KEY: "", DOBBY_DEBUG: "" }
const bin = new URL("../bin/dobby", import.meta.url).pathname
/** The real CLI, async so one test can start several at once (each start costs ~0.4 s). Same result shape as spawnSync. */
const run = (a: string[], extra: Record<string, string> = {}) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const c = spawn(bin, a, { env: { ...base, ...extra }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 })
    let stdout = "",
      stderr = ""
    c.stdout.setEncoding("utf8").on("data", (d) => (stdout += d))
    c.stderr.setEncoding("utf8").on("data", (d) => (stderr += d))
    c.on("close", (status) => resolve({ status, stdout, stderr }))
  })

// Create the data dir's database once: several fresh CLIs creating it at the same moment can hit "database is locked".
before(async () => {
  await run(["list"])
})

test("--help or -h anywhere prints that command's row and runs nothing", async () => {
  const cases = [
    ["dashboard", "--help"],
    ["init", "-h"],
    ["add", "mcp", "--help"],
    ["add", "--help"],
    ["mcp", "--help"],
  ]
  const [results, dash, pause] = await Promise.all([Promise.all(cases.map((a) => run(a))), run(["dashboard", "--help"]), run(["pause", "-h"])])
  for (const [i, a] of cases.entries()) {
    const r = results[i]
    assert.equal(r.status, 0, a.join(" "))
    assert.equal(r.stderr, "")
    assert.match(r.stdout, new RegExp(`^${a[0]}\\b`, "m"))
  }
  assert.match(dash.stdout, /local web dashboard/)
  assert.match(pause.stdout, /^pause \| resume/m)
  assert.match(commandHelp("nope"), /No help for nope/)
})

test("a refusal is one line on stderr, exit 1, no stack; DOBBY_DEBUG=1 keeps the stack", async () => {
  const [r, dbg] = await Promise.all([run(["idea"]), run(["idea"], { DOBBY_DEBUG: "1" })])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /usage: idea/)
  assert.doesNotMatch(r.stderr, /\n\s+at /)
  assert.match(dbg.stderr, /\n\s+at /)
})

test("a missing ticket exits 1 for every verb; both lists say the same when empty", async () => {
  const verbs = ["cancel", "approve", "decline", "show", "cost", "retry", "merge", "queue", "takeover"]
  const [rs, l1, l2] = await Promise.all([Promise.all(verbs.map((v) => run([v, "1"]))), run(["list"]), run(["list", "--all"])])
  for (const [i, v] of verbs.entries()) {
    const r = rs[i]
    assert.equal(r.status, 1, v)
    assert.match(r.stderr, /no ticket #1/, v)
  }
  assert.equal(l1.stdout.trim(), "nothing open")
  assert.equal(l2.stdout.trim(), "nothing open")
})

test("flags come before the project word: add mcp --yes is not a project", async () => {
  const [a, b] = await Promise.all([run(["add", "-y", "mcp", "--http"]), run(["add", "nosuch", "a ticket"])])
  assert.doesNotMatch(a.stderr, /no dobby\.md for mcp/)
  assert.match(b.stderr, /Run dobby init/)
})

test("small wording: config path and stats forced off", async () => {
  const [cp, st] = await Promise.all([run(["config", "path"]), run(["stats"], { DO_NOT_TRACK: "1" })])
  assert.match(cp.stdout, /dobby init or dobby config set creates it/)
  assert.match(st.stdout, /Crash reports: off\nUsage stats: off\nForced off: DO_NOT_TRACK/)
})

test("safety explain on ticket text says migrations are judged from the PR's files", async () => {
  const r = await run(["safety", "explain", "drop the users table"])
  assert.match(r.stdout, /migrations are checked from the PR's files, not the ticket text/)
})

test("`do usagefix <key>` (the Apply button on a usage review card) reaches applyUsageFix, not the front desk", async () => {
  const r = await run(["do", "usagefix aaaaaaaaaaaa"])
  assert.match(r.stdout, /already applied or is gone/)
})
