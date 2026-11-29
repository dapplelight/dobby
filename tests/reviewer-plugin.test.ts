// The reviewer plugin: `claude plugin marketplace add` + `claude plugin install dobby-reviewer@dobby` need these files to line up.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8")
const json = (p: string) => JSON.parse(read(p))

test("marketplace lists dobby-reviewer, and its source holds a plugin of that name with a review skill", () => {
  const m = json(".claude-plugin/marketplace.json")
  const entry = m.plugins.find((p: { name: string }) => p.name === "dobby-reviewer")
  assert.ok(entry, "dobby-reviewer missing from the marketplace")
  assert.ok(m.name && m.owner?.name)
  const dir = entry.source.replace("./", "")
  assert.equal(json(`${dir}/.claude-plugin/plugin.json`).name, "dobby-reviewer")
  assert.match(read(`${dir}/skills/review/SKILL.md`), /^---\nname: review\ndescription: .+\n---\n/)
})

test("the docs page shows both commands with the marketplace name the file declares", () => {
  const page = read("docs/manual/reviewer-plugin.md"),
    m = json(".claude-plugin/marketplace.json")
  assert.match(page, /claude plugin marketplace add \S+/)
  assert.ok(page.includes(`claude plugin install dobby-reviewer@${m.name}`))
  assert.ok(existsSync(new URL("../plugins/dobby-reviewer/.claude-plugin/plugin.json", import.meta.url)))
})
