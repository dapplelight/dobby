// Verify coverage (src/verifycov.ts): CI workflow steps and the deploy command that a project's verify line does not run.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { repoWarnings, type Detected } from "../src/detect.ts"
import { coverageCheck, coverageNote, normalize, verifyCoverage, workflowRuns } from "../src/verifycov.ts"

// a neutral fixture: any project name, any script names
const fixture = (files: Record<string, string>) => {
  const d = mkdtempSync(`${tmpdir()}/dobby-cov-`)
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(`${d}/${f}`.replace(/\/[^/]*$/, ""), { recursive: true })
    writeFileSync(`${d}/${f}`, t)
  }
  return d
}
const WF = `name: ci
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bun install --frozen-lockfile
      - name: Unit
        run: bun run test
      - name: Contract
        run: |
          echo "checking"
          bun run check:contract
          # a comment
      - run: >
          npx tsc --noEmit
`
const pkg = JSON.stringify({ scripts: { test: "bun test", "check:contract": "node scripts/contract.js --check", deploy: "./scripts/deploy.sh" } })

test("workflowRuns: inline, block and folded run steps; uses and names are skipped", () => {
  assert.deepEqual(
    workflowRuns(WF).map((b) => b.trim().split("\n")[0].trim()),
    ["bun install --frozen-lockfile", "bun run test", 'echo "checking"', "npx tsc --noEmit"],
  )
})

test("normalize: drops env prefixes and runners", () => {
  assert.deepEqual(normalize("CI=1 FOO=$(mktemp -d) npx tsc --noEmit"), ["tsc", "--noEmit"])
  assert.deepEqual(normalize("./node_modules/.bin/tsc --noEmit"), ["tsc", "--noEmit"])
})

test("verifyCoverage: lists CI and deploy steps verify skips, with a suggested verify line", () => {
  const dir = fixture({ "package.json": pkg, ".github/workflows/ci.yml": WF, "scripts/deploy.sh": "#!/bin/sh\nset -e\nbun run check:contract\nwrangler deploy\n" })
  const c = verifyCoverage(dir, { verify: "bun run test && ./node_modules/.bin/tsc --noEmit", install: "bun install", deploy: "./scripts/deploy.sh" })
  assert.deepEqual(c.gaps, [
    { step: "bun install --frozen-lockfile", file: ".github/workflows/ci.yml" },
    { step: "node scripts/contract.js --check", file: ".github/workflows/ci.yml" },
  ])
  assert.equal(c.suggested, "bun run test && ./node_modules/.bin/tsc --noEmit && node scripts/contract.js --check")
  // verify that runs the contract check (directly or through the script): no gap for it
  assert.deepEqual(verifyCoverage(dir, { verify: "bun run test && bun run check:contract && tsc --noEmit", install: "bun install --frozen-lockfile", deploy: "./scripts/deploy.sh" }).gaps, [])
})

test("verifyCoverage: deploy script step is listed under the script's path; no CI and no deploy = nothing to compare", () => {
  const dir = fixture({ "package.json": "{}", "scripts/ship.sh": "npm run lint\nrsync -a dist host:\n" })
  const c = verifyCoverage(dir, { verify: "npm test", deploy: "bash scripts/ship.sh" })
  assert.deepEqual(c.gaps, [{ step: "npm run lint", file: "scripts/ship.sh" }])
  const none = verifyCoverage(fixture({ "package.json": "{}" }), { verify: "npm test" })
  assert.deepEqual([none.gaps, none.sources], [[], 0])
  assert.match(coverageCheck("tally", none).detail, /^no CI workflow or deploy script for tally, nothing to compare$/)
})

test("coverageNote and coverageCheck: wording, first 3 steps then 'and N more', optional row", () => {
  const gaps = ["a", "b", "c", "d", "e"].map((s) => ({ step: `npm run check:${s}`, file: "ci.yml" }))
  const c = { gaps, suggested: "npm test && npm run check:a", unread: [], sources: 1 }
  assert.equal(
    coverageNote(c),
    "CI or deploy runs steps that verify does not: npm run check:a (ci.yml), npm run check:b (ci.yml), npm run check:c (ci.yml) and 2 more. Suggested verify: npm test && npm run check:a",
  )
  assert.equal(coverageNote({ ...c, gaps: [] }), null)
  const row = coverageCheck("tally", c)
  assert.deepEqual([row.ok, row.required, row.name], [false, false, "verify coverage"])
  assert.match(row.detail, /^tally verify skips 5 steps: npm run check:a \(ci\.yml\)/)
  assert.equal(row.fix, "set verify: npm test && npm run check:a in projects/tally.md")
  assert.deepEqual(coverageCheck("tally", { gaps: [], suggested: "", unread: [], sources: 2 }).detail, "tally verify runs every CI and deploy step")
  assert.equal(coverageCheck("tally", { ...c, unread: [".github/workflows/x.yml: EACCES"] }).ok, true) // never red
})

test("repoWarnings: the coverage note comes last; a project with no CI gets none", () => {
  const dir = fixture({ "package.json": pkg, ".github/workflows/ci.yml": WF })
  const d = { dir, pm: "bun", install: "bun install", test: "bun run test", deploy: null, base: "main", remote: null } as Detected
  const w = repoWarnings(d, { npmrc: "", extraDomains: [] })
  assert.match(w.at(-1)!, /^CI or deploy runs steps that verify does not: bun install --frozen-lockfile \(\.github\/workflows\/ci\.yml\), node scripts\/contract\.js --check/)
  assert.equal(repoWarnings({ ...d, dir: fixture({ "package.json": pkg }) }, { npmrc: "", extraDomains: [] }).length, 0)
})
