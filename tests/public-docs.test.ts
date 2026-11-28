// The public cut has no dashboard (#2489): the manual is reworded, dashboard.md and the README screenshots stay out, llms files match, no dead links.
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pages } from "../src/docs.ts"

const root = new URL("../", import.meta.url).pathname
const script: string = "../bin/public-cut.mjs" // plain .mjs scripts: no types to resolve
const docsScript: string = "../bin/public-docs.mjs"
const { kept } = await import(script)
const { publicDocs, edit, EDITS } = await import(docsScript)

// the manual as the public cut ships it: dashboard.md left out, then the rewrite
const tree = mkdtempSync(join(tmpdir(), "dobby-public-docs-"))
cpSync(`${root}docs`, `${tree}/docs`, { recursive: true, filter: (src: string) => kept([src.slice(root.length)]).length > 0 })
publicDocs(tree)
const manual = `${tree}/docs/manual/`
const files = readdirSync(manual).filter((f) => f.endsWith(".md"))
const read = (f: string) => readFileSync(`${tree}/${f}`, "utf8")

test("public manual: dashboard.md is left out and no page talks about the dashboard", () => {
  assert.ok(!files.includes("dashboard.md"))
  for (const f of files) {
    const hits = read(`docs/manual/${f}`).split("\n").filter((l) => /dashboard/i.test(l))
    // stats.md keeps the field names and meanings of what is really sent
    for (const l of hits) assert.ok(f === "stats.md" && l.startsWith("| `props."), `${f}: ${l.slice(0, 100)}`)
  }
  for (const f of ["docs/llms.txt", "docs/llms-full.txt"]) assert.doesNotMatch(read(f), /dashboard\.md|\/docs\/dashboard|dashboard (does|Home|Settings)/i, f)
})

test("public manual: approve lists say terminal, Discord or MCP", () => {
  assert.match(read("docs/manual/answer-what-waits.md"), /from the terminal, Discord or Claude\./)
  assert.match(read("docs/manual/answer-what-waits.md"), /Everything that waits is in `dobby inbox`\./)
  assert.match(read("docs/manual/what-waits.md"), /`dobby inbox`, and `#needs-you` in Discord/)
  assert.doesNotMatch(read("docs/manual/cli.md"), /^\| `dashboard/m)
  assert.doesNotMatch(read("docs/manual/mcp.md"), /\/mcp|DASHBOARD_TOKEN|--http/)
})

test("public manual: llms files list exactly the public pages and every link between pages is alive", () => {
  const ps = pages(manual)
  assert.equal(ps.length, files.length)
  assert.deepEqual([...read("docs/llms.txt").matchAll(/^- \[.*\]\(manual\/([\w-]+)\.md\): .+$/gm)].map((m) => m[1]), ps.map((p) => p.name))
  assert.equal([...read("docs/llms-full.txt").matchAll(/^<!-- manual\/([\w-]+)\.md -->$/gm)].length, ps.length)
  const slug = (h: string) => h.toLowerCase().replace(/`/g, "").replace(/[^\p{L}\p{N} _-]/gu, "").trim().replace(/ /g, "-")
  const heads = new Map(files.map((f) => [f, new Set(read(`docs/manual/${f}`).replace(/```[\s\S]*?```/g, "").split("\n").filter((l) => /^#{1,6} /.test(l)).map((l) => slug(l.replace(/^#+ /, ""))))]))
  for (const f of files) for (const [, target] of read(`docs/manual/${f}`).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|mailto:)/.test(target)) continue
    const [file, anchor] = target.split("#")
    assert.ok(heads.has(file || f), `${f}: dead link ${target}`)
    if (anchor) assert.ok(heads.get(file || f)!.has(anchor), `${f}: no heading #${anchor} in ${file || f}`)
  }
})

test("public manual: an edit whose text is gone fails loudly", () => {
  assert.throws(() => edit("pacing", "The cap covers every role."), /no longer has/)
  assert.throws(() => edit("install-linux", "no such section"), /no ## Open the dashboard/)
  assert.ok(Object.keys(EDITS).length >= 20)
  rmSync(tree, { recursive: true })
})

test("README and landing page have no dashboard", () => {
  const readme = readFileSync(`${root}README.md`, "utf8")
  assert.doesNotMatch(readme, /dashboard/i)
  assert.match(readme, /```text\n\$ dobby limits\nRunning · 5-hour 22% \(cap 60%\) · week 31% of 50%\n5-hour ▕██░░░░░░░░▏ 22%\nweek {3}▕███░░░░░░░▏ 31% \(cap 50%\)\n```/)
  for (const f of ["site/src/pages/index.astro", "site/src/components/landing/Approvals.tsx", "site/src/components/Mark.astro", "site/src/styles/dobby.css", "site/facts.ts"]) assert.doesNotMatch(readFileSync(`${root}${f}`, "utf8"), /dashboard/i, f)
  assert.deepEqual(kept(["docs/readme/dashboard-dark.jpg", "docs/readme/mark-dark.svg", "docs/manual/dashboard.md"]), ["docs/readme/mark-dark.svg"])
})
