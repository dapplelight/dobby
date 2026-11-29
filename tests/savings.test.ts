// Token savings: every piece is off by default and switched on by config. Offline: temp dirs, :memory: db, fake runners.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-savings-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
process.env.JEV_API_KEY = ""
const { open, logRun } = await import("../src/db.ts")
const { config, defaults, setConfig, loadConfig } = await import("../src/config.ts")
const L = await import("../src/lib.ts")
const S = await import("../src/savings.ts")
const lead = await import("../src/graphs/lead.ts")
const view = await import("../src/view.ts")
const { handoffText, progressSection, stageWork } = await import("../src/graphs/ticket.ts")
const { spawnSync } = await import("node:child_process")
const on = (c: Partial<ReturnType<typeof defaults>>) => setConfig({ ...defaults(), ...c })

const ticket = (db: ReturnType<typeof open>, size = "S", status = "ready") => {
  const { id } = L.addTicket(db, { project: "tally", title: `Ticket ${Math.random()}`, size })
  db.prepare("UPDATE tickets SET status=? WHERE id=?").run(status, id)
  return id
}

test("everything is off by default", () => {
  setConfig(defaults())
  const db = open(":memory:")
  const id = ticket(db)
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true, cost_usd: 500 })
  assert.equal(S.overBudget(db, { id, size: "S" }), "")
  assert.equal(config().retryLimit, undefined)
  assert.equal(config().builderContextCeiling, undefined)
  assert.equal(config().shipPreflight, undefined)
})

test("config accepts the new keys and rejects bad ones", () => {
  const f = `${dir}/c.json`
  writeFileSync(
    f,
    JSON.stringify({
      ticketBudget: { S: 0.2, M: 0.5, L: 1 },
      retryLimit: 2,
      builderContextCeiling: 150000,
      shipPreflight: true,
      sameFailure: true,
      harnessInstall: true,
      freshRetries: true,
      recoverOutput: true,
    }),
  )
  const l = loadConfig({ private: f, repo: `${dir}/none.json` })
  assert.deepEqual(l.warnings, [])
  assert.equal(l.config.retryLimit, 2)
  writeFileSync(f, JSON.stringify({ retryLimit: 0 }))
  assert.match(loadConfig({ private: f, repo: `${dir}/none.json` }).warnings[0], /retryLimit: got 0; allowed: at least 1/)
})

test("ticket budget: cap by size in week points, counted from the last hand re-queue", () => {
  on({ ticketBudget: { S: 0.2, M: 0.5, L: 1, usdPerWeekPoint: 10 } })
  const db = open(":memory:")
  const s = ticket(db, "S"),
    m = ticket(db, "M")
  logRun(db, { project: "tally", kind: "build", ticket: s, ok: true, cost_usd: 1.5 })
  logRun(db, { project: "tally", kind: "build", ticket: m, ok: true, cost_usd: 1.5 })
  assert.equal(S.overBudget(db, { id: s, size: "S" }), "")
  logRun(db, { project: "tally", kind: "check", ticket: s, ok: true, cost_usd: 0.6 })
  assert.match(S.overBudget(db, { id: s, size: "S" }), /0\.21% of the week .* capped at 0\.2%/)
  assert.equal(S.overBudget(db, { id: m, size: "M" }), "", "the same spend is under an M cap")
  db.prepare("UPDATE tickets SET status='failed', note='x' WHERE id=?").run(s)
  assert.match(L.queueTicket(db, s), /queued/)
  assert.equal(S.overBudget(db, { id: s, size: "S" }), "", "a hand re-queue starts a fresh count")
  assert.deepEqual(
    S.costliest(db).map((r) => r.id),
    [m],
    "the board lists what each open ticket cost since its base",
  )
  assert.match(view.costLine(db)[0], /0\.15% of the week/)
})

test("a run's usage is summed from its transcript, once per API message", () => {
  const d = mkdtempSync(`${tmpdir()}/foreman-ru-`)
  const msg = (id: string, ts: string, u: object) => JSON.stringify({ type: "assistant", timestamp: ts, message: { id, model: "claude-sonnet-4-5", usage: u } })
  const since = Date.now() - 5000
  const at = (ms: number) => new Date(since + ms).toISOString()
  const full = { input_tokens: 10, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 100, output_tokens: 50 }
  writeFileSync(
    `${d}/cur.jsonl`,
    [
      msg("m0", at(-3_600_000), { input_tokens: 999, output_tokens: 999 }), // before this run (resumed session)
      msg("m1", at(1000), full),
      msg("m1", at(1000), full), // second content block of the same message
      "not json",
    ].join("\n") + "\n",
  )
  const run = S.runUsage(d, since)
  assert.deepEqual([run.input_tokens, run.output_tokens, run.cache_read, run.cache_write], [10, 50, 1_000_000, 100])
  assert.ok(run.cost_usd > 0.3 && run.cost_usd < 0.5, `${run.cost_usd}`) // 1M cache-read at $0.30 plus a few cents
  assert.equal(S.runUsage(`${d}/missing`, since).cost_usd, 0)
})

test("same cause: different wording and numbers, same words", () => {
  assert.ok(
    S.sameCause("bun.lock has no expo-speech entry, so bun install --frozen-lockfile fails", "The lockfile bun.lock still has no expo-speech entry; bun install --frozen-lockfile fails (line 12)"),
  )
  assert.ok(!S.sameCause("bun.lock has no expo-speech entry", "the settings screen never renders the new toggle"))
  assert.ok(!S.sameCause("", "anything"))
})

test("context ceiling reads the newest transcript of this run; recovery reads the last words", () => {
  const d = mkdtempSync(`${tmpdir()}/foreman-tr-`)
  const line = (o: unknown) => JSON.stringify(o)
  const old = `${d}/old.jsonl`,
    cur = `${d}/cur.jsonl`
  writeFileSync(old, line({ type: "assistant", message: { usage: { input_tokens: 2, cache_read_input_tokens: 399000 } } }) + "\n")
  const past = new Date(Date.now() - 3_600_000)
  utimesSync(old, past, past)
  const since = Date.now() - 5000
  assert.equal(S.contextTokens(d, since), 0, "a transcript older than the run is not this run")
  writeFileSync(
    cur,
    [
      line({ type: "assistant", message: { usage: { input_tokens: 2, cache_read_input_tokens: 100000, cache_creation_input_tokens: 900 }, content: [{ type: "text", text: "first" }] } }),
      "not json",
      line({
        type: "assistant",
        message: { usage: { input_tokens: 3, cache_read_input_tokens: 150000, cache_creation_input_tokens: 1000 }, content: [{ type: "text", text: "All done, committed." }] },
      }),
    ].join("\n") + "\n",
  )
  assert.equal(S.contextTokens(d, since), 151003)
  assert.deepEqual(S.lastAssistantText(d, since), { text: "All done, committed.", session: "cur" })
  assert.equal(S.contextTokens(`${d}/missing`, since), 0)
  assert.match(S.transcriptDir("/tmp/a.b/c"), /-tmp-a-b-c$/)
})

test("handoff commits work in progress and lists done and mid-change files", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-ho-`)
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" })
  g("init", "-q", "-b", "main")
  writeFileSync(`${root}/a.txt`, "a")
  g("add", ".")
  g("commit", "-qm", "base")
  g("update-ref", "refs/remotes/origin/main", "HEAD")
  writeFileSync(`${root}/b.txt`, "b")
  g("add", ".")
  g("commit", "-qm", "step one")
  writeFileSync(`${root}/c.txt`, "half")
  const h = await handoffText(root, "main")
  assert.match(h, /step one/)
  assert.match(h, /MID-CHANGE.*c\.txt/)
  assert.equal(g("status", "--porcelain").stdout, "?? PROGRESS.md\n", "mid-change files are committed; only the handoff file is left, untracked")
})

test("a two-window build: PROGRESS.md is written at the limit, read by the next attempt, never committed", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-pg-`)
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" })
  g("init", "-q", "-b", "main")
  writeFileSync(`${root}/a.txt`, "a")
  g("add", ".")
  g("commit", "-qm", "base")
  g("update-ref", "refs/remotes/origin/main", "HEAD")
  assert.equal(progressSection(root), "", "a first attempt has nothing to read")
  // window 1 hits the context limit with one commit and one half-written file
  writeFileSync(`${root}/b.txt`, "b")
  g("add", ".")
  g("commit", "-qm", "step one")
  writeFileSync(`${root}/c.txt`, "half")
  await handoffText(root, "main")
  const p1 = readFileSync(`${root}/PROGRESS.md`, "utf8")
  assert.match(p1, /step one/)
  assert.match(p1, /MID-CHANGE.*c\.txt/)
  assert.match(p1, /NEXT/)
  // window 2 (the next attempt) is told what window 1 left, then hits the limit too
  const prompt2 = progressSection(root)
  assert.match(prompt2, /step one/)
  assert.match(prompt2, /do not start over/)
  writeFileSync(`${root}/d.txt`, "more")
  await handoffText(root, "main")
  assert.match(readFileSync(`${root}/PROGRESS.md`, "utf8"), /MID-CHANGE.*d\.txt/)
  // the file stays out of the branch, also when Dobby stages leftovers
  await stageWork(root, "main", (cmd) => {
    const r = spawnSync("sh", ["-c", cmd], { cwd: root, encoding: "utf8" })
    return { ok: r.status === 0, out: r.stdout }
  })
  assert.equal(g("ls-files", "PROGRESS.md").stdout, "")
  assert.doesNotMatch(g("log", "--name-only").stdout, /PROGRESS\.md/)
})

test("ship pre-flight names the first thing shipping needs", async () => {
  const ok = async () => ({ ok: true, out: "ownerdev/x WRITE" })
  const o = { wt: "/w", branch: "foreman/1", verify: "true" }
  assert.equal(await S.shipPreflight(ok, o), "")
  const fail = (match: string, out: string) => async (c: string, a: string[]) => ({ ok: ![c, ...a].join(" ").includes(match), out: out || "ownerdev/x WRITE" })
  assert.match(await S.shipPreflight(fail("auth status", "not logged in"), o), /gh is not signed in/)
  assert.match(await S.shipPreflight(fail("remote get-url", ""), o), /no git remote/)
  assert.match(await S.shipPreflight(fail("repo view", "Could not resolve"), o), /does not know this repo/)
  assert.match(await S.shipPreflight(async (_c, a) => ({ ok: true, out: a[0] === "repo" ? "ownerdev/x READ" : "" }), o), /no write access/)
  assert.match(await S.shipPreflight(fail("push --dry-run", "denied"), o), /would be refused/)
  assert.equal(await S.shipPreflight(fail("push --dry-run", "denied"), { ...o, onto: "pr-branch" }), "", "a fix on an open PR is not pushed to a new branch")
  assert.match(
    await S.shipPreflight(fail("command -v", ""), { ...o, verify: "PY=x prek run", id: 7 }),
    /^verify needs prek, which is not installed: install it \(brew install prek \/ uv tool install prek\), then dobby retry 7$/,
  )
  assert.equal(await S.shipPreflight(fail("command -v", ""), { ...o, verify: "PY=x ./build.sh arg" }), "", "./ paths are the repo's own")
  const only = async (_c: string, a: string[]) => ({ ok: !/command -v -- zzz\b/.test(a.join(" ")), out: "ownerdev/x WRITE" })
  assert.match(await S.shipPreflight(only, { ...o, verify: "npm ci && zzz --fast | tee out", id: 3 }), /^verify needs zzz, which is not installed: install it, then dobby retry 3$/)
})

test("manifest changes are detected", () => {
  assert.ok(S.touchesManifest(["src/a.ts", "apps/mobile/package.json"]))
  assert.ok(!S.touchesManifest(["src/package.json.ts", "bun.lock"]))
})

test("builds that stopped at the context ceiling do not count as builds", () => {
  const db = open(":memory:")
  const id = ticket(db)
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: false, reason: `${S.CEILING}: 160000 tokens` })
  logRun(db, { project: "tally", kind: "build", ticket: id, ok: true })
  assert.equal(L.buildsUsed(db, id), 1)
})

test("auto_promote: off keeps the Lead away from a project", async () => {
  const home = process.env.HOME
  process.env.HOME = mkdtempSync(`${tmpdir()}/foreman-aphome-`)
  try {
    for (const [n, fm] of [
      ["hobby", "auto_promote: off\n"],
      ["real", ""],
    ]) {
      mkdirSync(`${process.env.HOME}/projects/${n}`, { recursive: true })
      writeFileSync(`${process.env.HOME}/projects/${n}/dobby.md`, `---\nbase: main\n${fm}---\n## Goals\n- Ship`)
    }
    setConfig(undefined)
    const ps = L.loadProjects()
    assert.equal(ps.hobby.autoPromote, false)
    assert.equal(ps.real.autoPromote, true)
    const db = open(":memory:")
    const t = L.addTicket(db, { project: "hobby", title: "Tidy the readme" }).id
    db.prepare("UPDATE tickets SET status='backlog' WHERE id=?").run(t)
    assert.deepEqual(
      lead
        .leadDue(db, ps, Date.now() + 1e9)
        .map((p) => p.name)
        .filter((n) => n === "real" || n === "hobby"),
      ["real"],
    )
    const a = lead.applyPlan(db, "hobby", { promote: [t], new: [], note: "" })
    assert.deepEqual(a.promoted, [])
    assert.match(a.skipped[0], /auto_promote: off/)
    assert.deepEqual(lead.fallbackPromote(db, "hobby").promoted, [])
    await assert.rejects(lead.runLead(db, "hobby"), /auto_promote: off/)
    assert.equal((db.prepare("SELECT status FROM tickets WHERE id=?").get(t) as { status: string }).status, "backlog")
  } finally {
    process.env.HOME = home
  }
})

import { repoSlug, repoArgs } from "../src/lib.ts"
test("repoSlug parses ssh and https origins", () => {
  assert.equal(repoSlug("git@github.com:ownerdev/sidequest.git\n"), "ownerdev/sidequest")
  assert.equal(repoSlug("https://github.com/ownerdev/sidequest"), "ownerdev/sidequest")
  assert.equal(repoSlug("https://github.com/a/b.c.git/"), "a/b.c")
  assert.equal(repoSlug("https://example.com/a/b"), null)
})
test("repoArgs is empty when origin is unknown", () => {
  assert.deepEqual(
    repoArgs("/x", () => ({ ok: false, out: "" })),
    [],
  )
  assert.deepEqual(
    repoArgs("/x", () => ({ ok: true, out: "git@github.com:o/r.git" })),
    ["--repo", "o/r"],
  )
})

// ceilingSplitAfter: the continuation loop and the hand-off to the Engineering Manager
const { continueAtCeiling, sendToSplit } = await import("../src/graphs/ticket.ts")
const capRun = { ok: false, reason: `${S.CEILING}: 160000 tokens` }
const doneRun = { ok: true, reason: undefined as string | undefined }
const loop = (runs: { ok: boolean; reason?: string }[], splitAfter?: number) => {
  let calls = 0
  return continueAtCeiling(async () => runs[Math.min(calls++, runs.length - 1)], { ceiling: 150000, splitAfter, handoff: async () => "handoff" }).then((x) => ({ ...x, calls }))
}

test("ceilingSplitAfter 2: the continuation also hitting the ceiling stops the build and splits", async () => {
  const x = await loop([capRun, capRun, doneRun], 2)
  assert.equal(x.calls, 2, "no third run")
  assert.equal(x.split, true)
})

test("ceilingSplitAfter 2: a continuation that finishes is not split", async () => {
  const x = await loop([capRun, doneRun], 2)
  assert.deepEqual([x.calls, x.split, x.r.ok], [2, false, true])
})

test("ceilingSplitAfter 0 or unset keeps today's behaviour: two continuations, never a split", async () => {
  for (const after of [0, undefined]) {
    const x = await loop([capRun, capRun, capRun, doneRun], after)
    assert.deepEqual([x.calls, x.split], [3, false])
  }
  assert.equal((await loop([capRun, doneRun], 0)).r.ok, true)
  assert.equal(defaults().ceilingSplitAfter, undefined)
})

test("sendToSplit puts the ticket back at a split size with the handoff first in its PRD", () => {
  on({})
  const db = open(":memory:")
  const id = ticket(db, "M", "running")
  assert.equal(sendToSplit(db, { id, project: "tally", prd: "the plan" }, "DONE: a.ts\nNEXT: b.ts", 2), true)
  const t = L.getTicket(db, id)!
  assert.deepEqual([t.status, t.size], ["backlog", "XL"])
  assert.match(t.prd!, /^CONTEXT CEILING: [\s\S]*DONE: a\.ts[\s\S]*PRD:\nthe plan$/)
  assert.match(t.note ?? "", /Engineering Manager/)
})

test("sendToSplit does nothing when no size is split by planning", () => {
  on({ sizes: defaults().sizes.map((s) => ({ ...s, action: "build" as const })) })
  const db = open(":memory:")
  const id = ticket(db, "M", "running")
  assert.equal(sendToSplit(db, { id, project: "tally" }, "x", 2), false)
  assert.equal(L.getTicket(db, id)!.status, "running")
  on({})
})

test("a ceiling-killed run records peak_context and the session id", () => {
  const d = mkdtempSync(`${tmpdir()}/foreman-cap-`)
  const since = Date.now() - 5000
  writeFileSync(`${d}/abc-123.jsonl`, "")
  const db = open(":memory:")
  const id = ticket(db)
  const reason = S.logCapped(db, { project: "tally", kind: "build", ticket: id, model: "sonnet" }, d, since, 160_000, 1000)
  assert.equal(reason, `${S.CEILING}: 160000 tokens`)
  const row = db.prepare("SELECT ok, reason, peak_context, session_id FROM runs WHERE ticket=?").get(id) as Record<string, unknown>
  assert.deepEqual({ ...row }, { ok: 0, reason, peak_context: 160_000, session_id: "abc-123" })
})

// handoffAtContext: hand off at a step boundary when the next step needs other files
test("shouldHandoff: only over the context, with next files named, and little overlap", () => {
  const base = { context: 130_000, at: 120_000, maxOverlap: 0.3, wt: "/w", progress: "NEXT: docs\nFILES: docs/a.md, docs/b.md", read: ["/w/src/x.ts"] }
  assert.equal(S.shouldHandoff(base), true)
  assert.equal(S.shouldHandoff({ ...base, context: 100_000 }), false, "small context: keep going")
  assert.equal(S.shouldHandoff({ ...base, read: ["/w/docs/a.md", "/w/docs/b.md"] }), false, "high overlap: keep going")
  assert.equal(S.shouldHandoff({ ...base, read: ["/w/docs/a.md"] }), false, "half read is over 0.3")
  assert.equal(S.shouldHandoff({ ...base, maxOverlap: 0.5, read: ["/w/docs/a.md"] }), true)
  assert.equal(S.shouldHandoff({ ...base, progress: "NEXT: done\nFILES:" }), false, "no next files: nothing to compare")
  assert.deepEqual(S.progressFiles("NEXT: x\nFILES: a.ts,  b/c.ts \n"), ["a.ts", "b/c.ts"])
})

test("overlap: relative FILES match real-path reads when wt is a symlink", () => {
  const real = mkdtempSync(`${tmpdir()}/foreman-ov-`)
  const link = `${real}-link`
  symlinkSync(real, link)
  assert.equal(S.overlap(["src/a.ts"], [`${realpathSync(real)}/src/a.ts`], link), 1)
})

test("filesRead lists the Read tool's files from the transcript, once each", () => {
  const d = mkdtempSync(`${tmpdir()}/foreman-fr-`)
  const use = (name: string, input: object) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } })
  writeFileSync(
    `${d}/s.jsonl`,
    [use("Read", { file_path: "/w/a.ts" }), use("Edit", { file_path: "/w/b.ts" }), use("Read", { file_path: "/w/a.ts" }), use("Read", { file_path: "/w/c.ts" }), "not json"].join("\n") + "\n",
  )
  assert.deepEqual(S.filesRead(d, Date.now() - 5000), ["/w/a.ts", "/w/c.ts"])
})

test("stepBoundary: PROGRESS.md written this run and nothing uncommitted", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-sb-`)
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" })
  g("init", "-q", "-b", "main")
  writeFileSync(`${root}/a.txt`, "a")
  g("add", ".")
  g("commit", "-qm", "base")
  assert.equal(await S.stepBoundary(root, Date.now() - 5000), null, "no PROGRESS.md yet")
  writeFileSync(`${root}/PROGRESS.md`, "NEXT: x\nFILES: y.ts\n")
  assert.match((await S.stepBoundary(root, Date.now() - 5000))!, /FILES: y\.ts/)
  assert.equal(await S.stepBoundary(root, Date.now() + 60_000), null, "an older run's file is not this run's boundary")
  writeFileSync(`${root}/a.txt`, "edited")
  assert.equal(await S.stepBoundary(root, Date.now() - 5000), null, "uncommitted work: not a boundary")
})

test("a handed-off run records its end reason, peak context and files read, and is not a build", () => {
  const d = mkdtempSync(`${tmpdir()}/foreman-ho2-`)
  const since = Date.now() - 5000
  writeFileSync(`${d}/abc-1.jsonl`, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/w/a.ts" } }] } }) + "\n")
  const db = open(":memory:")
  const id = ticket(db)
  const reason = S.logCapped(db, { project: "tally", kind: "build", ticket: id, model: "sonnet" }, d, since, 125_000, 1000, "handoff")
  assert.equal(reason, `${S.HANDOFF}: 125000 tokens`)
  const row = db.prepare("SELECT reason, peak_context, end_reason, files_read FROM runs WHERE ticket=?").get(id) as Record<string, unknown>
  assert.deepEqual({ ...row }, { reason, peak_context: 125_000, end_reason: "handoff", files_read: '["/w/a.ts"]' })
  assert.equal(L.buildsUsed(db, id), 0, "a handoff is not a build")
  assert.equal(S.isCarry(reason), true)
})

test("a ceiling-killed run records end reason ceiling; a run that finished records done through logRun", () => {
  const d = mkdtempSync(`${tmpdir()}/foreman-ho3-`)
  writeFileSync(`${d}/abc-2.jsonl`, "")
  const db = open(":memory:")
  const id = ticket(db)
  S.logCapped(db, { project: "tally", kind: "build", ticket: id, model: "sonnet" }, d, Date.now() - 5000, 160_000, 1000)
  logRun(db, { project: "tally", kind: "build", ticket: id, model: "sonnet", ok: true, end_reason: "done", files_read: "[]" })
  assert.deepEqual(
    (db.prepare("SELECT end_reason FROM runs WHERE ticket=? ORDER BY id").all(id) as { end_reason: string }[]).map((r) => r.end_reason),
    ["ceiling", "done"],
  )
})

test("continueAtCeiling: handoffs continue without counting as ceiling hits, up to maxHandoffs", async () => {
  const handRun = { ok: false, reason: `${S.HANDOFF}: 125000 tokens` }
  let calls = 0,
    planned: boolean[] = []
  const run = (runs: { ok: boolean; reason?: string }[], o: { maxHandoffs?: number } = {}) => {
    calls = 0
    planned = []
    return continueAtCeiling(async () => runs[Math.min(calls++, runs.length - 1)], {
      ceiling: 150000,
      splitAfter: 1,
      handoff: async (p) => {
        planned.push(p)
        return "h"
      },
      ...o,
    })
  }
  let x = await run([handRun, handRun, handRun, doneRun])
  assert.deepEqual([calls, x.split, x.r.ok, planned], [4, false, true, [true, true, true]], "three handoffs, then done; splitAfter 1 is not triggered")
  x = await run([handRun], { maxHandoffs: 2 })
  assert.equal(calls, 3, "first run plus two handoffs, then stop")
  x = await run([handRun, capRun, doneRun])
  assert.deepEqual([calls, x.split], [2, true], "a ceiling hit after a handoff still splits at splitAfter 1")
})

test("handoffText planned keeps the builder's own PROGRESS.md", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-hp-`)
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" })
  g("init", "-q", "-b", "main")
  writeFileSync(`${root}/a.txt`, "a")
  g("add", ".")
  g("commit", "-qm", "base")
  g("update-ref", "refs/remotes/origin/main", "HEAD")
  writeFileSync(`${root}/PROGRESS.md`, "NEXT: write docs\nFILES: docs/a.md\n")
  const h = await handoffText(root, "main", true)
  assert.match(h, /step boundary/)
  assert.match(h, /NEXT: write docs/)
  assert.equal(readFileSync(`${root}/PROGRESS.md`, "utf8"), "NEXT: write docs\nFILES: docs/a.md\n")
})

test("excludeProgress: PROGRESS.md cannot be staged, even by git add -A; running it twice adds one line", async () => {
  const { excludeProgress } = await import("../src/graphs/ticket.ts")
  const root = mkdtempSync(`${tmpdir()}/foreman-ex-`)
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" })
  g("init", "-q", "-b", "main")
  writeFileSync(`${root}/a.txt`, "a")
  g("add", ".")
  g("commit", "-qm", "base")
  await excludeProgress(root)
  await excludeProgress(root)
  writeFileSync(`${root}/PROGRESS.md`, "x")
  writeFileSync(`${root}/b.txt`, "b")
  g("add", "-A")
  assert.equal(g("diff", "--cached", "--name-only").stdout, "b.txt\n")
  assert.equal(
    readFileSync(`${root}/.git/info/exclude`, "utf8")
      .split("\n")
      .filter((l) => l === "/PROGRESS.md").length,
    1,
  )
})

test("excludeProgress in a linked worktree: git add -A does not stage PROGRESS.md, no stray dirs", async () => {
  const { excludeProgress } = await import("../src/graphs/ticket.ts")
  const root = mkdtempSync(`${tmpdir()}/foreman-exw-`)
  const wt = `${root}-wt`
  const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" })
  g(root, "init", "-q", "-b", "main")
  writeFileSync(`${root}/a.txt`, "a")
  g(root, "add", ".")
  g(root, "commit", "-qm", "base")
  g(root, "worktree", "add", "-q", "-b", "w", wt)
  await excludeProgress(wt)
  writeFileSync(`${wt}/PROGRESS.md`, "x")
  writeFileSync(`${wt}/b.txt`, "b")
  g(wt, "add", "-A")
  assert.equal(g(wt, "diff", "--cached", "--name-only").stdout, "b.txt\n")
  assert.equal(g(wt, "status", "--porcelain").stdout.includes("PROGRESS.md"), false)
})

test("handoff keys default off: today's behaviour", () => {
  const c = defaults()
  assert.deepEqual([c.handoffAtContext, c.handoffMaxOverlap, c.handoffMaxRuns, c.splitBeforeBuild], [undefined, undefined, undefined, undefined])
})

// splitBeforeBuild: L tickets go to the Engineering Manager before any build
test("splitBeforeBuild L sends a large ticket to the split size, once; off or a medium ticket builds", async () => {
  const { splitFirst } = await import("../src/graphs/ticket.ts")
  const db = open(":memory:")
  const l = ticket(db, "L", "running")
  const row = (id: number) => ({ id, project: "tally", size: L.getTicket(db, id)!.size, prd: null })
  on({})
  assert.equal(splitFirst(db, row(l)), false, "off by default")
  on({ splitBeforeBuild: "off" })
  assert.equal(splitFirst(db, row(l)), false)
  on({ splitBeforeBuild: "L" })
  const m = ticket(db, "M", "running")
  assert.equal(splitFirst(db, row(m)), false, "M builds")
  assert.equal(splitFirst(db, row(l)), true)
  const t = L.getTicket(db, l)!
  assert.deepEqual([t.status, t.size], ["backlog", "XL"])
  assert.match(t.prd!, /^SPLIT BEFORE BUILD: [\s\S]*medium tickets/)
  db.prepare("UPDATE tickets SET size='L', status='running' WHERE id=?").run(l)
  assert.equal(splitFirst(db, row(l)), false, "sent once: handed back as L, it builds")
  on({ splitBeforeBuild: "L", sizes: defaults().sizes.map((s) => ({ ...s, action: "build" as const })) })
  const l2 = ticket(db, "L", "running")
  assert.equal(splitFirst(db, row(l2)), false, "no split size: builds as usual")
  assert.equal(L.getTicket(db, l2)!.status, "running")
  on({})
})
