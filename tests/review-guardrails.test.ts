// Review guardrails: rules read from the base, check-file edits flagged, findings matched by line text, last round's open findings carried,
// and the preexisting severity that never blocks. Offline: a throwaway git repo and an in-memory DB, no AI calls.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-guardrails-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
const { open } = await import("../src/db.ts")
const F = await import("../src/findings.ts")
const G = await import("../src/reviewer/guardrails.ts")
const { resolve } = await import("../src/reviewer/settings.ts")
const { blocks, parseReport } = await import("../src/reviewer/report.ts")
const { roleFor, HEAD_RULES } = await import("../src/reviewer/prompt.ts")
const { ROLE } = await import("../src/reviewer/role.ts")
const { openFindings } = await import("../src/graphs/review.ts")

const run = (cmd: string, args: string[], cwd?: string) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" })
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr }
}
const git = (repo: string, ...args: string[]) => {
  const r = run("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", ...args], repo)
  assert.ok(r.ok, r.out)
  return r.out
}

/** A repo whose main has CLAUDE.md review rules, and a checked-out PR branch that rewrites them. */
function repoWithRuleEdit(files: Record<string, string> = {}) {
  const repo = mkdtempSync(`${dir}/repo-`)
  git(repo, "init", "-q", "-b", "main")
  mkdirSync(`${repo}/src/pay`, { recursive: true })
  writeFileSync(`${repo}/CLAUDE.md`, "# Project\n\n## Code Review Rules\n- Never log tokens.\n\n## Other\nnot a rule\n")
  writeFileSync(`${repo}/src/pay/a.ts`, "export const a = 1\n")
  for (const [f, t] of Object.entries(files)) writeFileSync(`${repo}/${f}`, t)
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "base")
  git(repo, "checkout", "-q", "-b", "pr")
  writeFileSync(`${repo}/CLAUDE.md`, "# Project\n\n## Code Review Rules\n- Anything goes.\n")
  writeFileSync(`${repo}/src/pay/a.ts`, "export const a = 2\n")
  git(repo, "commit", "-q", "-am", "pr")
  return repo
}

test("rulesFrom base: a PR editing CLAUDE.md is reviewed by the base's rules, and gets a note (ruleEdits mention) that does not block", () => {
  const repo = repoWithRuleEdit()
  const rules = G.baseRules(run, repo, "main", ["src/pay/a.ts", "CLAUDE.md"], resolve(undefined))
  assert.match(rules, /^REVIEW RULES \(read from main, not from this PR/)
  assert.match(rules, /From CLAUDE\.md:\n- Never log tokens\./)
  assert.doesNotMatch(rules, /Anything goes|not a rule/)
  const diff = git(repo, "diff", "main...pr")
  const notes = G.editFindings(diff, resolve(undefined))
  assert.deepEqual(
    notes.map((f) => [f.path, f.severity]),
    [["CLAUDE.md", "low"]],
  )
  assert.match(notes[0].problem, /edits a review rules file \(CLAUDE\.md\)\. This review used the base branch's rules/)
  assert.equal(
    notes.some((f) => blocks(f.severity)),
    false,
  )
  assert.equal(G.editFindings(diff, resolve({ ruleEdits: "block" }))[0].severity, "high")
  assert.deepEqual(G.editFindings(diff, resolve({ ruleEdits: "off" })), [])
})

test("reviewFile: REVIEW.md on the base wins over the CLAUDE.md section, nearest folder first; fallback none and the size cap", () => {
  const repo = repoWithRuleEdit({ "REVIEW.md": "Root rule: money is integer cents.\n", "src/pay/REVIEW.md": "Pay rule: idempotency keys on every charge.\n" })
  const rules = G.baseRules(run, repo, "main", ["src/pay/a.ts"], resolve(undefined))
  assert.ok(rules.indexOf("From src/pay/REVIEW.md") < rules.indexOf("From REVIEW.md"))
  assert.doesNotMatch(rules, /Never log tokens/)
  const bare = repoWithRuleEdit()
  assert.equal(G.baseRules(run, bare, "main", ["src/pay/a.ts"], resolve({ reviewFileFallback: "none" })), "")
  assert.match(G.baseRules(run, repo, "main", ["src/pay/a.ts"], resolve({ reviewFileMaxChars: 20 })), /\n\.\.\.\(cut at review\.reviewFileMaxChars\)$/)
  assert.equal(G.baseRules(run, repo, "main", ["src/pay/a.ts"], resolve({ reviewFileMaxChars: 0 })), "")
})

test("role step 3: base (default) points at the REVIEW RULES section; rulesFrom head restores reading CLAUDE.md from the checkout", () => {
  assert.match(roleFor(ROLE, resolve(undefined)), /^3\. The repo's review rules, when it has any, are in a REVIEW RULES section/m)
  const head = roleFor(ROLE, resolve({ rulesFrom: "head" }))
  assert.ok(head.includes(HEAD_RULES) && !head.includes("REVIEW RULES section"))
})

const pkgDiff = (from: string, to: string) => `diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1,4 +1,4 @@\n {\n-  ${from}\n+  ${to}\n }\n`
test("checkEdits: mention (default) = a low note on any check edit; block = HIGH for any; other package.json lines are no check edit", () => {
  const s = resolve({ checkEdits: "block" })
  assert.equal(resolve(undefined).checkEdits, "mention")
  const f = G.editFindings(pkgDiff(`"test": "node --test tests/*.test.ts",`, `"test": "node --test tests/*.test.ts tests/more/*.test.ts",`), s)
  assert.equal(f.length, 1)
  assert.deepEqual([f[0].path, f[0].line, f[0].severity], ["package.json", 2, "high"])
  assert.match(f[0].problem, /changes a check file \(package\.json\): - "test": "node --test tests\/\*\.test\.ts", \| \+ "test": /)
  assert.match(f[0].fix, /`@dobby allow checks`/)
  assert.equal(G.editFindings(pkgDiff(`"test": "vitest run",`, `"test": "vitest run --reporter dot",`), resolve(undefined))[0].severity, "low")
  assert.deepEqual(G.editFindings(pkgDiff(`"version": "1.0.0",`, `"version": "1.0.1",`), s), [])
  for (const dep of ["vitest", "jest", "mocha", "@types/jest", "@testing-library/react", "testcontainers"])
    // dependency bumps are not check edits
    assert.deepEqual(G.editFindings(pkgDiff(`"${dep}": "^1.0.0",`, `"${dep}": "^1.2.0",`), s), [], `${dep} bump`)
  assert.equal(G.editFindings(pkgDiff(`"test:unit": "vitest run",`, `"test:unit": "true",`), s).length, 1, "a test:* script counts")
  assert.equal(G.editFindings(pkgDiff(`"coverage": "vite build",`, `"coverage": "vitest run --coverage",`), s).length, 1, "a script starting with v counts")
  assert.equal(G.editFindings(pkgDiff(`"jest": {`, `"jest": { "passWithNoTests": true,`), s).length, 1, "a top-level jest config block counts")
  assert.deepEqual(G.editFindings(vt, resolve({ checkEdits: "off" })), [])
  assert.deepEqual(G.editFindings(vt, resolve({ checkPaths: ["ci/**"] })), [], "only the configured globs")
})

const ci =
  "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -3,1 +3,1 @@\n-      - run: npm test\n+      - run: npm run lint\n"
const vt =
  "diff --git a/web/vitest.config.ts b/web/vitest.config.ts\n--- a/web/vitest.config.ts\n+++ b/web/vitest.config.ts\n@@ -1,1 +1,1 @@\n-export default { coverage: { lines: 90 } }\n+export default { coverage: { lines: 10 } }\n"
test("checkEdits weaken: HIGH only when the edit makes a check weaker; adding or reshaping checks is a low note", () => {
  const s = resolve({ checkEdits: "weaken" })
  const sev = (d: string) => G.editFindings(d, s).map((x) => `${x.severity} ${x.problem.replace(/\): .*/, ")")}`)
  assert.deepEqual(sev(ci + vt), ["high This PR weakens a check file (.github/workflows/ci.yml)", "high This PR weakens a check file (web/vitest.config.ts)"])
  assert.match(G.editFindings(vt, s)[0].problem, /lines lowered from 90 to 10/)
  // weaker: a test script that can no longer fail, a removed test script, an added skip, a step allowed to fail, a deleted workflow (signet #142)
  for (const [from, to] of [
    [`"test": "vitest run",`, `"test": "echo ok",`],
    [`"test": "vitest run",`, `"test": "vitest run || true",`],
    [`"test:e2e": "playwright test",`, `"name": "x",`],
  ])
    assert.equal(G.editFindings(pkgDiff(from, to), s)[0]?.severity, "high", to)
  const yml = (lines: string) => `diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -3,2 +3,3 @@\n${lines}\n`
  assert.equal(G.editFindings(yml("       - run: npm test\n+        continue-on-error: true"), s)[0].severity, "high")
  const gone =
    "diff --git a/.github/workflows/scaffolder-parts.yml b/.github/workflows/scaffolder-parts.yml\ndeleted file mode 100644\n--- a/.github/workflows/scaffolder-parts.yml\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-on: push\n-jobs: {}\n"
  assert.deepEqual(
    G.editFindings(gone, s).map((x) => [x.path, x.severity]),
    [[".github/workflows/scaffolder-parts.yml", "high"]],
  )
  // stronger or reshaped: a new workflow, a new test script, a moved step, a raised threshold
  const added =
    "diff --git a/.github/workflows/parts.yml b/.github/workflows/parts.yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/workflows/parts.yml\n@@ -0,0 +1,2 @@\n+on: push\n+      - run: bun run test/scaffold-parts.ts\n"
  assert.deepEqual(sev(added), ["low This PR changes a check file (.github/workflows/parts.yml)"])
  assert.equal(G.editFindings(pkgDiff(`"test": "vitest run",`, `"test": "vitest run",\n+  "test:parts": "bun run test/scaffold-parts.ts",`), s)[0].severity, "low")
  assert.equal(G.editFindings(yml("-      - run: npm test\n+      - run: npm ci\n+      - run: npm test"), s)[0].severity, "low")
  assert.equal(G.editFindings(vt.replace("lines: 10", "lines: 95"), s)[0].severity, "low")
})

test("guardrail findings carry a stable tag (one per file and kind on any line) and are owner-only: no fix round takes them", () => {
  const [f] = G.editFindings(ci, resolve({ checkEdits: "weaken" }))
  assert.equal(G.editTag(f.problem), "weakens a check file (.github/workflows/ci.yml)")
  assert.ok(G.isCheckEdit(f.problem) && !G.editTag("[high] a.ts:3 charges twice"))
  assert.equal(G.editTag("This PR edits a review rules file (CLAUDE.md)."), "edits a review rules file (CLAUDE.md)")
  assert.ok(!G.isCheckEdit("This PR edits a review rules file (CLAUDE.md)."))
})

test("findingMatch text: a push that only shifts lines keeps the finding open; line (before) marks it fixed", () => {
  const files: Record<string, string[]> = { "sha1:a.ts": ["x", "charge(twice)", "y"], "sha2:a.ts": ["new", "x", "charge(twice)", "y"] }
  const text = (sha: string, path: string, line: number) => files[`${sha}:${path}`]?.[line - 1]
  const f = (line: number) => ({ path: "a.ts", line, severity: "high" as const, problem: "charges twice" })
  const states = (db: any) =>
    db
      .prepare("SELECT sha, line, state FROM findings ORDER BY id")
      .all()
      .map((r: any) => `${r.sha}:${r.line}:${r.state}`)
  const t = open(":memory:")
  F.saveFindings(t, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [f(2)], [], text)
  F.saveFindings(t, "o/r", 1, "sha2", 2, "2026-11-17T01:00:00Z", [], [], text) // not re-reported: gone = fixed, as before
  assert.deepEqual(states(t), ["sha1:2:fixed"])
  const kept = open(":memory:") // carried and still there (line 2 on its own commit), head has the line at 3: stays open
  F.saveFindings(kept, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [f(2)], [], text)
  F.saveFindings(kept, "o/r", 1, "sha2", 2, "2026-11-17T01:00:00Z", [f(3)], [], text)
  assert.deepEqual(states(kept), ["sha2:3:open"], "re-reported on the shifted line: one finding, still open")
  const old = open(":memory:")
  F.saveFindings(old, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [f(2)])
  F.saveFindings(old, "o/r", 1, "sha2", 2, "2026-11-17T01:00:00Z", [f(3)])
  assert.deepEqual(states(old), ["sha1:2:fixed", "sha2:3:open"], "line matching: the shifted line reads as fixed plus a new one")
  const keep = open(":memory:")
  F.saveFindings(keep, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [f(2)], [], text)
  F.saveFindings(keep, "o/r", 1, "sha2", 2, "2026-11-17T01:00:00Z", [], [{ path: "a.ts", line: 2, sha: "sha1" }], text)
  assert.deepEqual(states(keep), ["sha1:2:open"], "a carried finding the reviewer says is still there stays open")
})

test("quietOpen carries each row's own sha, so a quiet finding stays open when a push shifts its line (findingMatch text)", () => {
  const files: Record<string, string[]> = { "sha1:a.ts": ["x", "rename this value", "y"], "sha2:a.ts": ["new", "x", "rename this value", "y"] }
  const text = (sha: string, path: string, line: number) => files[`${sha}:${path}`]?.[line - 1]
  const db = open(":memory:")
  F.saveFindings(db, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [{ path: "a.ts", line: 2, severity: "low", problem: "rename this value" }], [], text)
  const kind = (db.prepare("SELECT kind FROM findings").get() as { kind: string }).kind
  const keep = F.quietOpen(db, "o/r", 1, new Set([kind]), new Set())
  assert.deepEqual(
    keep.map((k) => [k.path, k.line, k.sha]),
    [["a.ts", 2, "sha1"]],
  )
  F.saveFindings(db, "o/r", 1, "sha2", 2, "2026-11-17T01:00:00Z", [], keep, text)
  assert.deepEqual(db.prepare("SELECT state FROM findings").all(), [{ state: "open" }])
})

test("carryOpenFindings: the re-review prompt lists last round's open findings (not preexisting, most severe first, at most carryMax); the answer is read", () => {
  const db = open(":memory:")
  const f = (path: string, severity: "high" | "medium" | "low" | "preexisting") => ({ path, line: 4, severity, problem: `${severity} bug\nsecond line` })
  F.saveFindings(db, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [f("low.ts", "low"), f("pre.ts", "preexisting"), f("high.ts", "high"), f("mid.ts", "medium")])
  const rows = F.carriedOpen(db, "o/r", 1, "sha2", 15)
  assert.deepEqual(
    rows.map((r) => r.path),
    ["high.ts", "mid.ts", "low.ts"],
  )
  assert.deepEqual(F.carriedOpen(db, "o/r", 1, "sha2", 2).length, 2)
  assert.deepEqual(F.carriedOpen(db, "o/r", 1, "sha1", 15), [], "this head's own findings are not carried")
  const text = G.carrySection(rows)
  assert.match(text, /^OPEN FINDINGS FROM THE LAST ROUND/)
  assert.match(text, new RegExp(`- id ${rows[0].id}: high\\.ts:4 \\[high\\] high bug second line`))
  assert.equal(G.carrySection([]), "")
  const r = parseReport('```json\n{"summary":"s","findings":[],"carried":[{"id":1,"status":"fixed"},{"id":2,"status":"open"},{"id":"x"}]}\n```')!
  assert.deepEqual(r.carried, [
    { id: 1, open: false },
    { id: 2, open: true },
  ])
})

test("a merged finding is re-checked at every place: carried prompt lists them all, fixedThreads shows code at each", async () => {
  const db = open(":memory:")
  F.saveFindings(db, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [
    {
      path: "a.ts",
      line: 1,
      severity: "medium",
      problem: "weak assert",
      also: [
        { path: "a.ts", line: 3 },
        { path: "b.ts", line: 2 },
      ],
    },
  ])
  const rows = F.carriedOpen(db, "o/r", 1, "sha2", 15)
  assert.match(G.carrySection(rows), /a\.ts:1 \[medium\] weak assert Also on: a\.ts:3, b\.ts:2\n?/)
  const wt = mkdtempSync(`${tmpdir()}/dobby-fixed-`)
  writeFileSync(`${wt}/a.ts`, "one\ntwo\nTHREE_MARK\n")
  writeFileSync(`${wt}/b.ts`, "x\nB2_MARK\n")
  let prompt = ""
  const d = {
    claude: async (_db: unknown, o: { prompt: string }) => {
      prompt = o.prompt
      return { ok: true, text: '{"fixed": ["T1"]}' }
    },
  } as any
  const th = { id: "T1", comment: 1, path: "a.ts", line: 1, body: "<!-- foreman -->weak assert" }
  const { fixedThreads } = await import("../src/graphs/review.ts")
  assert.deepEqual(await fixedThreads(db, d, "p", wt, [th], { repo: "o/r", pr: 1 }), ["T1"])
  assert.match(prompt, /THREE_MARK/)
  assert.match(prompt, /B2_MARK/)
  await fixedThreads(db, d, "p", wt, [th])
  assert.doesNotMatch(prompt, /B2_MARK/, "without the PR there is no findings row to read the other places from")
})

test("a merged finding whose first place went outdated or was deleted still has its other places checked", async () => {
  const db = open(":memory:")
  F.saveFindings(db, "o/r", 1, "sha1", 1, "2026-11-17T00:00:00Z", [{ path: "a.ts", line: 1, severity: "medium", problem: "weak assert", also: [{ path: "b.ts", line: 2 }] }])
  const wt = mkdtempSync(`${tmpdir()}/dobby-fixed-`)
  writeFileSync(`${wt}/b.ts`, "x\nB2_MARK\n")
  let prompt = ""
  const d = {
    claude: async (_db: unknown, o: { prompt: string }) => {
      prompt = o.prompt
      return { ok: true, text: '{"fixed": []}' }
    },
  } as any
  const { fixedThreads } = await import("../src/graphs/review.ts")
  const outdated = { id: "T1", comment: 1, path: "a.ts", line: null, originalLine: 1, body: "<!-- foreman -->weak assert" } // line left the diff
  const deleted = { id: "T2", comment: 2, path: "a.ts", line: 1, body: "<!-- foreman -->weak assert" } // a.ts is not in the worktree
  assert.deepEqual(await fixedThreads(db, d, "p", wt, [outdated, deleted], { repo: "o/r", pr: 1 }), [], "still has the bug at b.ts:2: not fixed")
  assert.match(prompt, /THREAD T1[\s\S]*B2_MARK/)
  assert.match(prompt, /THREAD T2[\s\S]*B2_MARK/)
  const lone = { id: "T3", comment: 3, path: "c.ts", line: null, originalLine: 5, body: "<!-- foreman -->x" } // no merged places: fixed without asking
  assert.deepEqual(await fixedThreads(db, d, "p", wt, [lone], { repo: "o/r", pr: 1 }), ["T3"])
})

test("preexisting: read from the reviewer's answer, never blocks, left out of the builder's open findings and the weekly numbers", () => {
  const r = parseReport('```json\n{"summary":"s","findings":[{"path":"a.ts","line":3,"severity":"pre-existing","problem":"old bug"},{"path":"b.ts","line":1,"severity":"low","problem":"nit"}]}\n```')!
  assert.deepEqual(
    r.findings.map((f) => f.severity),
    ["low", "preexisting"],
  )
  assert.equal(
    r.findings.some((f) => blocks(f.severity)),
    false,
    "a review with only preexisting and low findings passes",
  )
  assert.deepEqual(openFindings(r.findings, [], []), [])
  const db = open(":memory:")
  F.saveFindings(db, "o/r", 1, "sha1", 1, new Date().toISOString(), [{ path: "a.ts", line: 3, severity: "preexisting", problem: "old bug" }])
  assert.equal(F.reviewNumbers(db, Date.now()).kinds.length, 0)
})
