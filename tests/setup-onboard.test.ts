// dobby setup runs the onboarder for each chosen repo: the goal lands in the project file, the owner still confirms, a failure never leaves a built project.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"
import type { DB } from "../src/db.ts"
import type { Detected } from "../src/detect.ts"
import { onboardRepos } from "../src/setup.ts"
import { draftFor } from "../src/detect.ts"

const dir = mkdtempSync(`${tmpdir()}/dobby-setup-onb-`)
process.env.DOBBY_DIR = dir
const projs = (root: string) => {
  process.env.DOBBY_PROJECTS = `${root}projects`
  return `${root}projects`
}
const d: Detected = { dir: "/x/tally", pm: "npm", install: "true", test: "npm test", deploy: null, base: "main", remote: "acme/tally" }
const rules = { goal: "Track shared bills.", deadline: "none", scope: "Fix totals.", may_do: "Edit code.", always_ask: "Releases.", specialists: "none" }
const draft = (root: string) => {
  const p = projs(root)
  mkdirSync(p, { recursive: true })
  const f = `${p}/tally.md`
  writeFileSync(f, draftFor("tally", d, "~/x/tally"))
  return f
}

test("onboarder rules fill the Goal; the project is held for the owner to confirm", async () => {
  const root = `${dir}/a/`,
    f = draft(root)
  await onboardRepos([d], { root, onboard: async (name) => (assert.equal(name, "tally"), rules) })
  const s = readFileSync(f, "utf8")
  assert.match(s, /## Goal \(from the docs, you confirm\)\nTrack shared bills\./)
  assert.match(s, /^confirmed: false$/m)
  assert.ok(!s.includes("(set by onboarding)"))
  assert.match(s, /^verify: npm test$/m, "the verified commands are kept")
})

test("--yes: not held", async () => {
  const root = `${dir}/b/`,
    f = draft(root)
  await onboardRepos([d], { root, yes: true, onboard: async () => rules })
  assert.doesNotMatch(readFileSync(f, "utf8"), /confirmed:/)
})

test("a failed or empty onboarder holds the draft, even with --yes", async () => {
  for (const onboard of [
    async () => undefined,
    async (): Promise<never> => {
      throw new Error("boom")
    },
  ]) {
    const root = `${dir}/c${String(onboard).length}/`,
      f = draft(root)
    await onboardRepos([d], { root, yes: true, onboard })
    assert.match(readFileSync(f, "utf8"), /^confirmed: false$/m)
  }
})

test("already onboarded or no draft: the onboarder is not called again", async () => {
  const root = `${dir}/e/`,
    f = draft(root)
  await onboardRepos([d], { root, onboard: async () => rules })
  let calls = 0
  await onboardRepos([d], { root, onboard: async () => (calls++, rules) })
  projs(`${dir}/none/`)
  await onboardRepos([d], { root: `${dir}/none/`, onboard: async () => (calls++, rules) })
  assert.equal(calls, 0)
  assert.ok(existsSync(f))
})

test("a live project (kv onboarded:<name>) with the old placeholder is not onboarded or held again", async () => {
  const root = `${dir}/f/`,
    f = draft(root),
    before = readFileSync(f, "utf8")
  const db = { prepare: () => ({ get: (k: string) => (k === "onboarded:tally" ? { 1: 1 } : undefined) }) } as unknown as DB
  let calls = 0
  await onboardRepos([d], { root, onboard: async () => (calls++, rules) }, db)
  assert.equal(calls, 0)
  assert.equal(readFileSync(f, "utf8"), before)
})

test("the setup skill ships as the dobby plugin, identical to skills/dobby-setup", () => {
  const m = JSON.parse(readFileSync(".claude-plugin/marketplace.json", "utf8")),
    e = m.plugins.find((x: { name: string }) => x.name === "dobby")
  assert.ok(e)
  assert.equal(JSON.parse(readFileSync(`${e.source}/.claude-plugin/plugin.json`, "utf8")).name, "dobby")
  for (const f of ["SKILL.md", "reference/troubleshooting.md"]) assert.equal(readFileSync(`${e.source}/skills/dobby-setup/${f}`, "utf8"), readFileSync(`skills/dobby-setup/${f}`, "utf8"))
})
