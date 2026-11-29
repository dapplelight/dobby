// review.coverage: total % before -> after and the changed lines left untested, from the repo's own coverage tool. Offline: git, gh, claude and the test run are mocked; reports are real files.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-cov-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
const { open } = await import("../src/db.ts")
const rv = await import("../src/graphs/review.ts")
const cfg = await import("../src/config.ts")
const cv = await import("../src/reviewer/coverage.ts")
const { DEFAULTS, resolve } = await import("../src/reviewer/settings.ts")

const lcov = (file: string, hits: number[]) => `TN:\nSF:${file}\n${hits.map((h, i) => `DA:${i + 1},${h}`).join("\n")}\nend_of_record\n`
const put = (root: string, rel: string, text: string) => {
  mkdirSync(`${root}/${rel}`.replace(/\/[^/]*$/, ""), { recursive: true })
  writeFileSync(`${root}/${rel}`, text)
}
const proj = (files: Record<string, string>) => {
  const d = mkdtempSync(`${dir}/p-`)
  for (const [f, t] of Object.entries(files)) put(d, f, t)
  return d
}

test("settings: coverage is auto, drop 1 point, no custom command by default; the per-repo override wins", () => {
  assert.deepEqual([DEFAULTS.coverage, DEFAULTS.coverageDrop, DEFAULTS.coverageCommand], ["auto", 1, ""])
  const s = resolve({ coverage: "off", coverageDrop: 5, repos: { "a/b": { coverage: "auto", coverageCommand: "make cov" } } }, "a/b")
  assert.deepEqual([s.coverage, s.coverageDrop, s.coverageCommand, resolve({ coverage: "off" }, "x/y").coverage], ["auto", 5, "make cov", "off"])
})

test("detectCoverage: finds the tool from the repo's own files, any language; nothing found = null", () => {
  const pkg = (o: object) => ({ "package.json": JSON.stringify(o) })
  const cmd = (files: Record<string, string>) => cv.detectCoverage(proj(files))
  assert.match(cmd(pkg({ devDependencies: { c8: "10" } }))!, /npx c8 .*lcovonly.* npm test$/)
  assert.match(cmd(pkg({ devDependencies: { nyc: "15" } }))!, /npx nyc .*lcovonly/)
  assert.match(cmd(pkg({ devDependencies: { vitest: "2", "@vitest/coverage-v8": "2" } }))!, /vitest run --coverage .*lcov/)
  assert.match(cmd(pkg({ scripts: { test: "vitest --coverage" }, devDependencies: { vitest: "2" } }))!, /vitest run --coverage/)
  assert.equal(cmd(pkg({ devDependencies: { vitest: "2" } })), null) // vitest without a coverage provider cannot report
  assert.match(cmd(pkg({ devDependencies: { jest: "29" } }))!, /npx jest --coverage .*lcov/)
  assert.match(cmd(pkg({ scripts: { test: "bun test" } }))!, /bun test --coverage --coverage-reporter=lcov/)
  assert.match(cmd({ "pyproject.toml": '[project.optional-dependencies]\ndev = ["pytest", "pytest-cov"]' })!, /pytest --cov --cov-report=lcov:/)
  assert.match(cmd({ "go.mod": "module x\n" })!, /go test -coverprofile=.*cover\.out \.\/\.\.\./)
  assert.equal(cmd(pkg({ scripts: { test: "node --test" } })), null)
  assert.equal(cmd({ "README.md": "hi" }), null)
})

test("parsers: lcov and Go cover profile give the total and per-line hits; ranges group lines", () => {
  const l = cv.parseLcov(lcov("src/a.ts", [1, 0, 0, 3]))!
  assert.equal(l.pct, 50)
  assert.deepEqual(
    [...l.files.get("src/a.ts")!],
    [
      [1, 1],
      [2, 0],
      [3, 0],
      [4, 3],
    ],
  )
  const g = cv.parseGoCover("mode: set\nexample.com/m/a.go:3.10,5.2 3 1\nexample.com/m/a.go:7.2,9.3 1 0\n")!
  assert.equal(g.pct, 75) // 3 of 4 statements
  assert.deepEqual(cv.untested(g, new Map([["a.go", new Set([4, 8, 9, 20])]])), new Map([["a.go", [8, 9]]])) // module prefix matched by suffix; line 20 is not code
  assert.equal(cv.parseLcov("nothing"), null)
  assert.equal(cv.ranges([3, 4, 5, 9, 11, 12]), "3-5, 9, 11-12")
})

// the fixture PR: the base covers src/math.ts fully; the head adds a function (lines 5-8) that no test calls
const BASE = lcov("src/math.ts", [1, 1, 1, 1]),
  HEAD = lcov("src/math.ts", [1, 1, 1, 1, 0, 0, 0, 0])
const changed = new Map([["src/math.ts", new Set([5, 6, 7, 8])]])
const io = (reports: { base: string; head: string } | "fail" | "none", o: { install?: string } = {}) => {
  const ran: string[] = []
  const e = {
    ran,
    open: async (which: "base" | "head") => mkdtempSync(`${dir}/${which}-`),
    close: () => {},
    install: o.install ?? "true",
    exec: async (cmd: string, cwd: string, step: string) => {
      ran.push(`${step}: ${cmd}`)
      if (step === "install") return { ok: true, out: "" }
      if (reports === "fail") return { ok: false, out: "boom\nTests failed" }
      if (reports !== "none") put(cwd, ".dobby-cov/lcov.info", cwd.includes("/base-") ? reports.base : reports.head)
      return { ok: true, out: "" }
    },
  }
  return e
}
const set = { ...DEFAULTS, coverageCommand: "make cov" }

test("coverageCheck: a PR that adds an untested function shows the drop and names the untested lines", async () => {
  const r = (await cv.coverageCheck(io({ base: BASE, head: HEAD }), set, changed))!
  assert.equal(r.line, "Coverage: 100.0% -> 50.0% (-50.0 points). Changed lines left untested: `src/math.ts` 5-8.")
  assert.equal(r.findings.length, 1)
  assert.deepEqual([r.findings[0].path, r.findings[0].line, r.findings[0].severity], ["src/math.ts", 5, "low"])
  assert.match(r.findings[0].problem, /drops 50\.0 points, from 100\.0% to 50\.0% \(allowed: 1\)/)
  assert.match(r.findings[0].fix, /`src\/math\.ts` 5-8/)
})

test("coverageCheck: runs the install step and the same command on the base and the head; a custom command wins over detection", async () => {
  const e = io({ base: BASE, head: HEAD }, { install: "npm ci" })
  await cv.coverageCheck(e, { ...set, coverageCommand: "  make cov " }, changed)
  assert.deepEqual(e.ran, ["install: npm ci", "verify: make cov", "install: npm ci", "verify: make cov"])
})

test("coverageCheck: a drop within review.coverageDrop is no finding; a rise or no change either", async () => {
  const small = lcov("src/math.ts", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0]) // 10/11 = 90.9%
  const r = (await cv.coverageCheck(io({ base: lcov("src/math.ts", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]), head: small }), { ...set, coverageDrop: 10 }, new Map([["src/math.ts", new Set([11])]])))!
  assert.deepEqual(r.findings, [])
  assert.match(r.line, /100\.0% -> 90\.9% \(-9\.1 points\)\. Changed lines left untested: `src\/math\.ts` 11\./)
  const up = (await cv.coverageCheck(io({ base: HEAD, head: BASE }), set, new Map()))!
  assert.deepEqual(up.findings, [])
  assert.equal(up.line, "Coverage: 50.0% -> 100.0% (+50.0 points). No changed line is left untested.")
})

test("coverageCheck: a deletions-only file never anchors the drop finding; the next file with added lines does, or the summary alone", async () => {
  const gone = new Map<string, Set<number>>([["tests/old.test.ts", new Set()]])
  const only = (await cv.coverageCheck(io({ base: BASE, head: HEAD }), set, gone))!
  assert.deepEqual(only.findings, [])
  assert.match(only.line, /^Coverage: 100\.0% -> 50\.0%/)
  const r = (await cv.coverageCheck(io({ base: BASE, head: HEAD }), set, new Map([...gone, ["src/new.ts", new Set([4])]])))!
  assert.deepEqual(
    r.findings.map((f) => [f.path, f.line]),
    [["src/new.ts", 4]],
  )
})

test("coverageCheck: untested changed lines in a risky path are a medium finding even when the total does not drop", async () => {
  const base = lcov("src/auth/login.ts", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
    head = lcov("src/auth/login.ts", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0])
  const r = (await cv.coverageCheck(io({ base, head }), { ...set, coverageDrop: 20 }, new Map([["src/auth/login.ts", new Set([11])]])))! // 9 points down, under the allowed 20
  assert.deepEqual(
    r.findings.map((f) => [f.path, f.line, f.severity]),
    [["src/auth/login.ts", 11, "medium"]],
  )
  const plain = (await cv.coverageCheck(
    io({ base: base.replace("auth/login", "util/format"), head: head.replace("auth/login", "util/format") }),
    { ...set, coverageDrop: 20 },
    new Map([["src/util/format.ts", new Set([11])]]),
  ))!
  assert.deepEqual(plain.findings, []) // the same untested line in an ordinary path is only named in the summary
  assert.match(plain.line, /`src\/util\/format\.ts` 11\./)
})

test("coverageCheck: no tool, a failing run, no report or review.coverage off: one quiet line (or none), never a finding", async () => {
  const none = (await cv.coverageCheck(io("none"), { ...set, coverageCommand: "" }, changed))! // nothing to detect in an empty worktree
  assert.deepEqual(none, { line: "Coverage: no coverage tool found.", findings: [] })
  const fail = (await cv.coverageCheck(io("fail"), set, changed))!
  assert.deepEqual(fail, { line: "Coverage: could not run (the coverage command failed on the head: Tests failed).", findings: [] })
  const nothing = (await cv.coverageCheck(io("none"), set, changed))!
  assert.deepEqual(nothing, { line: "Coverage: could not run (the head run left no lcov or Go cover report).", findings: [] })
  const bad = await cv.coverageCheck(
    {
      ...io("none"),
      open: async () => {
        throw new Error("checkout failed: no such ref")
      },
    },
    set,
    changed,
  )
  assert.deepEqual(bad, { line: "Coverage: could not run (checkout failed: no such ref).", findings: [] })
  assert.equal(await cv.coverageCheck(io({ base: BASE, head: HEAD }), { ...set, coverage: "off" }, changed), null)
})

test("coverageCheck: every throwaway worktree is closed, also when the run fails", async () => {
  for (const reports of [{ base: BASE, head: HEAD }, "fail" as const]) {
    const closed: string[] = [],
      opened: string[] = []
    const e = io(reports)
    await cv.coverageCheck(
      {
        ...e,
        open: async (w) => {
          const d = await e.open(w)
          opened.push(d)
          return d
        },
        close: (d) => {
          closed.push(d)
        },
      },
      set,
      changed,
    )
    assert.deepEqual(closed.sort(), opened.sort())
  }
})

// the whole review: the fixture PR through runReview. gh, git and claude mocked; the coverage run writes real lcov files into the throwaway worktrees.
const DIFF = "diff --git a/src/footer.tsx b/src/footer.tsx\n--- a/src/footer.tsx\n+++ b/src/footer.tsx\n@@ -1,3 +1,4 @@\n line1\n-old2\n+new2\n+new3\n line4\n"
async function review(o: { coverage?: "auto" | "off"; command?: string; fail?: boolean } = {}) {
  const prev = cfg.config()
  cfg.setConfig({ ...prev, review: { auto: "drafts", coverage: o.coverage ?? "auto", coverageCommand: o.command ?? "make cov" } })
  const calls: { cmd: string; args: string[]; body?: any }[] = [],
    ran: [string, string, string][] = []
  const report = "```json\n" + JSON.stringify({ summary: "S", changes: [], risk: "low", owner: [], findings: [] }) + "\n```"
  const run = (cmd: string, args: string[]) => {
    const i = args.indexOf("--input")
    calls.push({ cmd, args, ...(i >= 0 ? { body: JSON.parse(readFileSync(args[i + 1], "utf8")) } : {}) })
    const path = args.find((a) => a.startsWith("repos/")) ?? ""
    if (args[0] === "remote") return { ok: true, out: "https://github.com/ownerdev/tally.git\n" }
    if (args[0] === "merge-base") return { ok: true, out: "" }
    if (args[0] === "pr" && args[1] === "view")
      return {
        ok: true,
        out: JSON.stringify({
          title: "Fix the footer",
          headRefName: "fix/footer",
          body: "",
          headRefOid: "abccov12345",
          isDraft: false,
          author: { login: "outsider" },
          baseRefName: "main",
          state: "MERGED",
        }),
      }
    if (args[0] === "pr" && args[1] === "diff") return { ok: true, out: DIFF }
    if (args[0] === "api" && args[1] === "user") return { ok: true, out: "ownerdev\n" }
    if (args[0] === "api" && args[1] === "graphql") return { ok: true, out: args[3]?.startsWith("query=query") ? "[]" : "{}" }
    if (args[0] === "api" && path.endsWith("/files")) return { ok: true, out: "src/footer.tsx\t12\n" }
    if (args.includes("--paginate") && /issues\/\d+\/comments$/.test(path)) return { ok: true, out: "" }
    if (path.endsWith("/reviews")) return { ok: true, out: "{}" }
    if (i >= 0) return { ok: true, out: "https://github.com/ownerdev/tally/pull/7#issuecomment-1\n" }
    return { ok: true, out: "" }
  }
  const claude = (async () => ({ ok: true, text: report, cost: 0.4 })) as any
  const exec = async (cmd: string, cwd: string, step: string) => {
    ran.push([cmd, cwd, step])
    if (step === "install" || o.fail) return { ok: step === "install", out: "" }
    put(cwd, ".dobby-cov/lcov.info", cwd.includes("review-cov-base-") ? lcov("src/footer.tsx", [1, 1, 1, 1]) : lcov("src/footer.tsx", [1, 0, 0, 1]))
    return { ok: true, out: "" }
  }
  const project = { name: "tally", repo: `${dir}/projects/tally`, base: "main", install: "npm ci", verify: "node --test", priority: 5, jev: false, paused: false, rules: "" }
  try {
    const r = await rv.runReview(open(":memory:"), "ownerdev/tally", 7, { deps: { run, claude, notify: (async () => true) as any, exec, projects: { tally: project } } as any, useJev: false })
    return {
      r,
      ran,
      inline: calls.find((c) => c.args.join(" ").includes("pulls/7/reviews") && c.body)?.body,
      walk: calls.find((c) => c.args.join(" ").includes("issues/7/comments --input"))?.body.body as string,
      removed: calls.filter((c) => c.args[0] === "worktree" && c.args[1] === "remove").map((c) => c.args[3]),
    }
  } finally {
    cfg.setConfig(prev)
  }
}

test("a fixture PR that adds an untested function: the walkthrough shows the drop and names the lines, an inline comment sits on the first one", async () => {
  const x = await review()
  assert.equal(x.r.state, "success") // a coverage drop is a low finding: it never blocks a merge
  assert.match(x.walk, /\*\*Summary\*\*\nS\n\nCoverage: 100\.0% -> 50\.0% \(-50\.0 points\)\. Changed lines left untested: `src\/footer\.tsx` 2-3\./)
  assert.match(x.inline.comments[0].body, /^\*\*\[low\]\*\* Total test coverage drops 50\.0 points, from 100\.0% to 50\.0%/)
  assert.equal(x.inline.comments[0].line, 2)
  // base and head each ran install, then the coverage command, in their own review-cov-* worktree
  assert.deepEqual(
    x.ran.map(([c, w, s]) => [c, /review-cov-(base|head)-/.exec(w)?.[1], s]),
    [
      ["npm ci", "head", "install"],
      ["make cov", "head", "verify"],
      ["npm ci", "base", "install"],
      ["make cov", "base", "verify"],
    ],
  )
  assert.ok(x.removed.filter((p) => /review-cov-/.test(p)).length >= 2)
})

test("review.coverage off: no coverage run, no coverage text", async () => {
  const x = await review({ coverage: "off" })
  assert.deepEqual(x.ran, [])
  assert.doesNotMatch(x.walk, /Coverage/)
  assert.equal(x.inline, undefined)
})

test("a failing coverage run is one quiet line: the verdict stays a pass", async () => {
  const x = await review({ fail: true })
  assert.equal(x.r.state, "success")
  assert.match(x.walk, /Coverage: could not run \(the coverage command failed on the head/)
  assert.equal(x.inline, undefined)
})
