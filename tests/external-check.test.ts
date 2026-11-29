// #2580: the project's own check command: pass, fail, timeout, cannot start, and its JSON report (findings and images) for the reviewer.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-ext-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { externalFailText, externalLine, externalReport, externalSection, readReport, runExternal, saveExternal } = await import("../src/external-check.ts")
const { GATE_DEFAULTS, gate, verifiedLine, restamp, stampTicket } = await import("../src/gates.ts")
const { open } = await import("../src/db.ts")
const { appCfgFor, projectApp } = await import("../src/appcheck.ts")
const { metaIssues } = await import("../src/project-keys.ts")

const REPORT = ".visual/report.json"
const worktree = () => {
  const wt = mkdtempSync(`${dir}/wt-`)
  mkdirSync(`${wt}/.visual`)
  return wt
}
const png = (wt: string, name: string) => {
  writeFileSync(join(wt, ".visual", name), "png")
  return `.visual/${name}`
}
/** a fake step runner: runs `act` (the command's side effects in the worktree), then answers like stepSh */
const run =
  (out: { ok: boolean; out: string; timedOut?: boolean; code?: number; spawnError?: boolean }, act = () => {}) =>
  async () => {
    act()
    return out
  }
const go = (wt: string, r: ReturnType<typeof run>) => runExternal({ cmd: "check", wt, report: REPORT, timeoutS: 120, run: r })
const OPTS = { timeoutS: 120, report: REPORT }

test("unset is off: the setting has no default command and the default report path is .visual/report.json", () => {
  assert.equal(appCfgFor().external, "")
  assert.equal(appCfgFor().externalReport, REPORT)
  assert.equal(appCfgFor({ external: "npm run vis" }).external, "npm run vis")
  assert.equal(GATE_DEFAULTS.externalCheck, "observe")
})

test("pass: exit 0, no report", async () => {
  const x = await go(worktree(), run({ ok: true, out: "all good", code: 0 }))
  assert.equal(x.status, "pass")
  assert.deepEqual([x.findings, x.images, x.unreadable], [[], [], false])
  assert.match(externalLine(x, OPTS), /^🔍 External check passed in \d+\.\ds$/)
  assert.equal(externalReport(x, "observe", 120), "", "no PR block on a pass")
  assert.equal(saveExternal(x, "/nowhere", "/nowhere"), "", "nothing for the reviewer")
})

test("fail: non-zero exit, the output is quoted in chat and the PR block, a timeout and a missing command read differently", async () => {
  const out = `${"x".repeat(500)}\nboom`
  const x = await go(worktree(), run({ ok: false, out, code: 2 }))
  assert.equal(x.status, "fail")
  const line = externalLine(x, OPTS)
  assert.match(line, /^🔍 External check failed \(exit 2\):\n/)
  assert.ok(line.endsWith("boom") && line.length < 450)
  assert.match(externalReport(x, "observe", 120), /^<details><summary>External check failed \(exit 2\) \(observe: did not block\)<\/summary>[\s\S]*boom[\s\S]*<\/details>$/)
  assert.match(externalReport(x, "excused", 120), /\(excused: did not block\)/)
  assert.match(externalFailText(x, 120, 100), /^The external check failed \(exit 2\)\. Its output ended:\n/)

  const slow = await go(worktree(), run({ ok: false, out: "", timedOut: true }))
  assert.equal(slow.status, "fail")
  assert.equal(externalLine(slow, OPTS), "🔍 External check failed: it did not finish in 120s")

  const gone = await go(worktree(), run({ ok: false, out: "\nsh: check: command not found\n", code: 127 }))
  assert.equal(gone.status, "unavailable")
  assert.equal(externalLine(gone, OPTS), "🔍 External check could not run: sh: check: command not found")

  const noStart = await go(worktree(), run({ ok: false, out: "spawn ENOENT", spawnError: true }))
  assert.equal(noStart.status, "unavailable")
  const killed = await go(worktree(), run({ ok: false, out: "" })) // started, no exit code: a signal killed it
  assert.equal(killed.status, "fail")
})

test("missing report: no extra words; an unreadable one or one without a findings list is skipped with a note", async () => {
  const wt = worktree()
  assert.equal(readReport(wt, REPORT, 0), null)
  for (const body of ["{not json", JSON.stringify({ findings: "none" }), "[]"]) {
    const x = await go(
      wt,
      run({ ok: true, out: "", code: 0 }, () => writeFileSync(join(wt, REPORT), body)),
    )
    assert.equal(x.status, "pass")
    assert.equal(x.unreadable, true, body)
    assert.equal(externalLine(x, OPTS), `🔍 External check passed in ${(x.ms / 1000).toFixed(1)}s · report at ${REPORT} could not be read, skipped`)
  }
})

test("a report left from an earlier run is not this run's", () => {
  const wt = worktree()
  writeFileSync(join(wt, REPORT), JSON.stringify({ findings: [{ text: "old" }] }))
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(join(wt, REPORT), old, old)
  assert.equal(readReport(wt, REPORT, Date.now()), null)
})

test("report with images: findings and up to 5 images reach the reviewer; outside paths are dropped quietly", async () => {
  const wt = worktree()
  const outside = join(dir, "secret.png")
  writeFileSync(outside, "png")
  symlinkSync(outside, join(wt, ".visual", "link.png"))
  const imgs = ["a", "b", "c", "d", "e", "f", "g"].map((n) => png(wt, `${n}.png`))
  const findings = [
    { text: "x".repeat(300), image: imgs[0] },
    "a plain string finding",
    { text: "outside the repo", image: outside },
    { text: "through a symlink", image: ".visual/link.png" },
    { text: "not an image", image: ".visual/report.json" },
    ...imgs.slice(1).map((image, i) => ({ text: `shot ${i + 2}`, image })),
  ]
  const x = await go(
    wt,
    run({ ok: true, out: "", code: 0 }, () => writeFileSync(join(wt, REPORT), JSON.stringify({ findings }))),
  )
  assert.equal(x.status, "pass")
  assert.equal(x.findings.length, findings.length)
  assert.ok(x.findings[0].text.length <= 200, "each finding is cut to 200 characters")
  assert.deepEqual(
    x.findings.slice(2, 5).map((f) => f.image),
    [undefined, undefined, undefined],
    "paths outside the worktree, a symlink out of it, a non-image",
  )
  assert.equal(x.images.length, 5)
  assert.equal(x.moreImages, 2)
  assert.match(externalLine(x, OPTS), /passed in \d+\.\ds · 11 findings and 5 images \(\+2 more\) sent to the reviewer$/)
  assert.doesNotMatch(externalReport(x, "observe", 120), /findings/, "findings never go in the PR body")

  const saved = saveExternal(x, wt, join(dir, "saved"))
  assert.ok(existsSync(join(dir, "saved", "1-a.png")), "copied out of the worktree")
  const review = mkdtempSync(`${dir}/review-`)
  const text = externalSection(saved, review)
  assert.match(text, /^EXTERNAL CHECK \(/)
  assert.match(text, /- a plain string finding\n/)
  assert.match(text, /\(image: \.dobby-external\/1-a\.png\)/)
  assert.match(text, /\+2 more images not shown$/)
  assert.equal(readFileSync(join(review, ".dobby-external", "1-a.png"), "utf8"), "png", "inside the reviewer's worktree, where it can read")
  assert.doesNotMatch(text, new RegExp(dir), "no path outside the review worktree")
  assert.equal(externalSection(undefined, review), "")
})

test("the gate: observe records a fail and does not block, enforce blocks, unavailable never does; the stamp field only exists when set", () => {
  const db = open(":memory:")
  const c = { gate: "externalCheck", subject: "ticket:5", reason: "exit 2" }
  assert.equal(gate(db, { ...c, mode: "observe", blocked: true }, GATE_DEFAULTS), false)
  assert.equal(gate(db, { ...c, mode: "enforce", blocked: true, unavailable: true }, GATE_DEFAULTS), false)
  assert.equal(gate(db, { ...c, mode: "enforce", blocked: true }, GATE_DEFAULTS), true)
  assert.deepEqual(
    db
      .prepare("SELECT outcome FROM gate_events ORDER BY id")
      .all()
      .map((r) => (r as { outcome: string }).outcome),
    ["would-block", "unavailable", "block"],
  )
  const base = "Verified-by: tests=pass tester=pass review=none device=none app=none flows=none verify=none"
  assert.equal(verifiedLine(db, "ticket:9", { tests: "pass", tester: "pass" }), base, "projects without externalCheck keep today's line")
  assert.equal(verifiedLine(db, "ticket:9", { tests: "pass", tester: "pass", external: "fail" }), `${base} external=fail`)
  // restamp reads it back
  db.prepare("INSERT INTO tickets (id, project, title, status, created_at, updated_at) VALUES (9, 'p', 't', 'queued', '2026-01-01', '2026-01-01')").run()
  stampTicket(db, 9, { tests: "pass", tester: "pass", external: "unavailable" })
  assert.match(restamp(db, 9, 2), / external=unavailable$/)
})

test("a dobby.md line sets the command and the report path", () => {
  const meta = { externalCheck: "npm run vis", externalCheckReport: "out/r.json", externalCheckTimeoutSeconds: "30", gates_externalCheck: "enforce" }
  assert.deepEqual(projectApp(meta), { external: "npm run vis", externalReport: "out/r.json", externalSeconds: 30 })
  assert.deepEqual(metaIssues({ repo: "~/x", base: "main", install: "npm ci", verify: "npm test", ...meta }), [])
})

test("through the real step runner: a non-zero exit is a fail with its code, a missing command is unavailable", async () => {
  process.env.DOBBY_BUILDER_SANDBOX = "off"
  const { stepSh } = await import("../src/lib.ts")
  const real = (cmd: string) => runExternal({ cmd, wt: worktree(), report: REPORT, timeoutS: 30, run: (c, ms) => stepSh(c, dir, "verify", Infinity, { timeoutMs: ms, code: true }) })
  const bad = await real("exit 2")
  assert.deepEqual([bad.status, bad.code], ["fail", 2])
  assert.equal((await real("exit 0")).status, "pass")
  assert.equal((await real("dobby-no-such-command-2580")).status, "unavailable")
  const { runAsync } = await import("../src/lib.ts")
  const sig = await runExternal({ cmd: "x", wt: worktree(), report: REPORT, timeoutS: 30, run: () => runAsync("sh", ["-c", "kill -9 $$"], { code: true }) })
  assert.deepEqual([sig.status, sig.code], ["fail", undefined], "killed by a signal: fail, not unavailable")
  const nospawn = await runExternal({ cmd: "x", wt: worktree(), report: REPORT, timeoutS: 30, run: () => runAsync("/dobby-no-such-binary-2596", [], { code: true }) })
  assert.equal(nospawn.status, "unavailable")
})
