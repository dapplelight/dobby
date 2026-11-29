// The live setup checklist (dobby_setup_progress), the `dobby setup --agent` hand-off block, and where the checklist shows (status, snapshot).
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-setup-progress-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
const { open } = await import("../src/db.ts")
const { checklist, noteProblem, saveProgress, savedLine, resetProgress, readProgress } = await import("../src/setup-progress.ts")
const { agentBlock } = await import("../src/setup-steps.ts")
const { statusText } = await import("../src/view.ts")
const { snapshot } = await import("../src/dashboard.ts")
const { Schema } = await import("../src/config.ts")
const { Snapshot } = await import("../src/api-schema.ts")

test("notes: plain words pass; long, code, paths and secrets are refused", () => {
  assert.equal(noteProblem("Found 3 repos, asking which ones"), undefined)
  assert.equal(noteProblem("acme/shop tests pass; 12 s and/or less"), undefined)
  assert.equal(noteProblem(`${"ab ".repeat(85)}a`), undefined) // exactly 256 characters
  assert.equal(noteProblem(`${"word ".repeat(52)}`), "too long")
  assert.equal(noteProblem("run `npm test`"), "code")
  assert.equal(noteProblem("const a = () => 1"), "code")
  assert.equal(noteProblem("repo is in /Users/jane/code/shop"), "path")
  assert.equal(noteProblem("see ~/code/shop"), "path")
  assert.equal(noteProblem("see C:\\Users\\sam"), "path")
  assert.equal(noteProblem("token " + "ghp_" + "a".repeat(36)), "secret")
  assert.equal(noteProblem("key sk-ant-abc123"), "secret")
})

test("saving a stage: the reply is one line, a refused note still saves the stage and clears the old note", () => {
  const db = open(":memory:")
  assert.equal(readProgress(db).repos, undefined)
  let r = saveProgress(db, "repos", "waiting", "Which repos should Dobby use?")
  assert.equal(savedLine("repos", "waiting", r.noteSaved), "Saved: Repos waiting on you.")
  assert.equal(readProgress(db).repos?.note, "Which repos should Dobby use?")
  r = saveProgress(db, "repos", "active", "reading /Users/jane/shop")
  assert.equal(savedLine("repos", "active", r.noteSaved), "Saved: Repos working.\nNote not saved: keep it under 256 characters, with no code, paths or secrets.")
  assert.deepEqual(readProgress(db).repos, { status: "active", note: "" })
  saveProgress(db, "first PR", "failed")
  assert.equal(savedLine("first PR", "failed", true), "Saved: First PR failed.")
})

test("checklist: none until started, counts completed, now = furthest active or waiting stage, gone once First PR is done", () => {
  const db = open(":memory:")
  assert.equal(checklist(db), null)
  ;(saveProgress(db, "machine", "completed"), saveProgress(db, "sign-in", "completed"), saveProgress(db, "repos", "waiting", "Pick repos"), saveProgress(db, "chat", "skipped"))
  const c = checklist(db)!
  ;(assert.equal(c.done, 2), assert.equal(c.of, 9))
  assert.deepEqual(c.now, { stage: "repos", status: "waiting", note: "Pick repos" })
  assert.deepEqual(
    c.stages.map((s) => s.status),
    ["completed", "completed", "waiting", null, "skipped", null, null, null, null],
  )
  saveProgress(db, "first PR", "completed")
  assert.equal(checklist(db), null)
  resetProgress(db)
  assert.deepEqual(readProgress(db), {})
})

test("dobby status: the Setup line sits before the queue line while a setup runs, with failed stages under it; nothing otherwise", () => {
  const db = open(":memory:")
  assert.doesNotMatch(statusText(db), /Setup/)
  ;(saveProgress(db, "machine", "completed"), saveProgress(db, "repos", "active", "word ".repeat(30)), saveProgress(db, "repo tests", "failed", "shop tests fail on main"))
  const lines = statusText(db, Date.now(), undefined, undefined, true).split("\n"),
    i = lines.findIndex((l) => l.startsWith("Setup "))
  assert.match(lines[i], /^Setup 1 of 9 · now: Repos \(working\) · word word/)
  assert.ok(lines[i].length < 120, "the note is clipped to 60")
  assert.equal(lines[i + 1], "  Failed: Repo tests: shop tests fail on main")
  assert.ok(lines.findIndex((l) => l.startsWith("Building now")) > i)
  assert.doesNotMatch(statusText(db, Date.now(), undefined, "alpha"), /Setup/, "a one-project view leaves the machine-wide checklist out")
  saveProgress(db, "first PR", "completed")
  assert.doesNotMatch(statusText(db), /Setup/)
})

test("dashboard snapshot: setup is null without a setup, the checklist with one, and the schema accepts both", () => {
  const db = open(":memory:")
  const off = snapshot(db, Date.now(), 7)
  ;(assert.equal(off.setup, null), assert.equal(Snapshot.parse(off).setup, null))
  ;(saveProgress(db, "machine", "completed"), saveProgress(db, "sign-in", "waiting", "Sign in to GitHub"))
  const on = Snapshot.parse(snapshot(db, Date.now(), 7)).setup!
  ;(assert.equal(on.done, 1), assert.equal(on.stages.length, 9))
  assert.deepEqual(on.stages[1], { stage: "sign-in", label: "Sign-in", status: "waiting", word: "waiting on you", note: "Sign in to GitHub" })
})

const row = (name: string, ok: boolean, detail = "", required = true) => ({ name, ok, detail, fix: "fix it", required })
const good = [row("git", true), row("GitHub sign-in", true, "signed in as sam"), row("Claude sign-in", true, "signed in")]
const wide = (b: string) => b.split("\n").every((l) => l.length < 80)

test("setup --agent block: who is signed in, repos found, the guide; short, plain, no paths", () => {
  const b = agentBlock(good, 3)
  assert.equal(
    b,
    "Dobby setup: checks done.\nSigned in: GitHub sam · Claude plan\nRepos found: 3\nYou are onboarding a new Dobby user. Read the guide before asking them\nanything: dobby docs agent-setup",
  )
  assert.ok(b.split("\n").length <= 7 && wide(b))
  assert.match(agentBlock([good[0], good[1], row("API key", true, "set")], 1), /Signed in: GitHub sam · Anthropic API key/)
})

test("setup --agent block: not signed in, no repos and failed checks are said plainly", () => {
  const b = agentBlock([row("git", false), row("GitHub sign-in", false, "not signed in"), row("Claude sign-in", false, "not signed in")], 0)
  ;(assert.match(b, /^GitHub: not signed in$/m), assert.match(b, /^Claude: not signed in$/m))
  assert.doesNotMatch(b, /Signed in:/)
  assert.match(b, /^Repos found: 0\. Ask the user where their code lives\.$/m)
  assert.match(b, /^Fix first: git, GitHub sign-in, Claude sign-in$/m)
  assert.ok(b.indexOf("Fix first") < b.indexOf("You are onboarding"))
  assert.ok(b.split("\n").length <= 7 && wide(b))
  const half = agentBlock([good[0], good[1], row("Claude sign-in", false, "not signed in")], 2)
  ;(assert.match(half, /^Signed in: GitHub sam$/m), assert.match(half, /^Claude: not signed in$/m))
  assert.doesNotMatch(half, /\/Users|~\/|token/i)
})

const { onboardRead, ONBOARD_TURNS } = await import("../src/onboard-read.ts")
const { readFileSync } = await import("node:fs")

test("onboarder: light by default with a turn cap; full reads everything with no cap unless one is set; the cap is a config key", () => {
  const d = onboardRead(),
    l = d.reading(d.turns)
  ;(assert.equal(d.turns, ONBOARD_TURNS), assert.ok(ONBOARD_TURNS <= 20, "about half of the 38 turns the full read took"))
  ;(assert.match(l, /README/), assert.match(l, /file tree/), assert.match(l, /graphify-out/), assert.match(l, new RegExp(`about ${ONBOARD_TURNS} turns`)))
  assert.doesNotMatch(l, /EVERYTHING|every skill/)
  const full = onboardRead({ depth: "full" })
  ;(assert.equal(full.turns, 0), assert.match(full.reading(0), /Read EVERYTHING/), assert.match(full.reading(0), /every skill in \.claude\/skills/))
  ;(assert.equal(onboardRead({ maxTurns: 8 }).turns, 8), assert.equal(onboardRead({ depth: "full", maxTurns: 40 }).turns, 40), assert.equal(onboardRead({ maxTurns: 0 }).turns, 0))
  assert.doesNotMatch(onboardRead({ maxTurns: 0 }).reading(0), /turns:/, "no cap, no turn talk")
  const role = readFileSync(new URL("../roles/onboarder.md", import.meta.url), "utf8")
  ;(assert.match(role, /\{reading\}/), assert.match(role, /\{project\}/))
  ;(assert.ok(Schema.shape.onboard.safeParse({ depth: "full", maxTurns: 12 }).success), assert.ok(!Schema.shape.onboard.safeParse({ depth: "deep" }).success))
})
