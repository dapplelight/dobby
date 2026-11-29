// Per-project role skills: `skills_<role>:` in a project's dobby.md names repo skills (.claude/skills) for that role's runs.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-skills-`)
process.env.DOBBY_PROJECTS = `${dir}/drafts`
process.env.DOBBY_CONFIG = `${dir}/config.json`
mkdirSync(`${dir}/drafts`, { recursive: true })
const repo = `${dir}/app`
for (const s of ["animate", "a11y"]) {
  mkdirSync(`${repo}/.claude/skills/${s}`, { recursive: true })
  writeFileSync(`${repo}/.claude/skills/${s}/SKILL.md`, `---\nname: ${s}\n---\nbody`)
}
writeFileSync(`${dir}/drafts/app.md`, `---\nrepo: ${repo}\nskills_builder: animate, missing\nskills_checker: a11y\n---\n## Goal\nx\n`)
const { loadProjects, withProjectSkills } = await import("../src/lib.ts")

test("skills_<role> lines load per role", () => {
  assert.deepEqual(loadProjects().app.skills, { builder: ["animate", "missing"], checker: ["a11y"] })
})

test("builder run: names the skills that exist and adds Skill to its tool lists", () => {
  const o = withProjectSkills({ project: "app", kind: "build", prompt: "P", cwd: repo, args: ["--allowedTools", "Read,Edit"] })
  assert.match(o.prompt, /PROJECT SKILLS[^\n]*: animate\./)
  assert.doesNotMatch(o.prompt, /missing/)
  assert.deepEqual(o.args, ["--allowedTools", "Read,Edit,Skill"])
})

test("checker with a narrowed --tools set gets Skill in it", () => {
  const o = withProjectSkills({ project: "app", kind: "check", prompt: "P", cwd: repo, args: ["--tools", "Read,Grep,Glob"] })
  assert.deepEqual(o.args, ["--tools", "Read,Grep,Glob,Skill"])
})

test("no skills for the role, another project, or a kind without a role: run unchanged", () => {
  for (const o of [
    { project: "app", kind: "review", prompt: "P", cwd: repo, args: ["--tools", "Read"] },
    { project: "other", kind: "build", prompt: "P", cwd: repo, args: ["--tools", "Read"] },
    { project: "app", kind: "scout", prompt: "P", cwd: repo, args: ["--tools", "Read"] },
  ])
    assert.equal(withProjectSkills(o), o)
})
