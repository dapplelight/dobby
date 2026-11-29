// buildSkipHooks: a build does not run the project hooks it names; empty (the default) changes nothing.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { test } from "node:test"

const { withoutHooks, hideHooks, skipHooksFor } = await import("../src/lib.ts")
const cfg = await import("../src/config.ts")

const hook = (command: string) => ({ type: "command", command })
const settings = JSON.stringify(
  {
    permissions: { allow: ["Bash(ls)"] },
    hooks: {
      PreToolUse: [
        { matcher: "Read|Glob", hooks: [hook("graphify hook-guard read")] },
        { matcher: "Bash", hooks: [hook("graphify hook-guard search"), hook("./lint.sh")] },
      ],
      Stop: [{ hooks: [hook("graphify hook-guard stop")] }],
    },
  },
  null,
  2,
)
const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim()
const repo = () => {
  const dir = mkdtempSync(`${tmpdir()}/skip-hooks-`)
  mkdirSync(`${dir}/.claude`)
  writeFileSync(`${dir}/.claude/settings.json`, settings)
  git(dir, "init", "-q")
  git(dir, "add", ".")
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
  return dir
}

test("withoutHooks: nothing named or nothing matching = null (the file is left as it is)", () => {
  assert.equal(withoutHooks(settings, []), null)
  assert.equal(withoutHooks(settings, ["no-such-hook"]), null)
  assert.equal(withoutHooks("not json", ["graphify hook-guard"]), null)
})

test("withoutHooks: named hooks are dropped, everything else in the file stays", () => {
  const out = JSON.parse(withoutHooks(settings, ["graphify hook-guard"])!)
  assert.deepEqual(
    out.hooks.PreToolUse.map((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command)),
    [["./lint.sh"]],
  )
  assert.equal(out.hooks.Stop, undefined) // a group left empty goes too
  assert.deepEqual(out.permissions, { allow: ["Bash(ls)"] })
})

test("hideHooks: the run sees the copy, git sees the original, and the file is put back after", () => {
  const dir = repo(),
    file = `${dir}/.claude/settings.json`
  const undo = hideHooks(dir, ["hook-guard search"])!
  assert.ok(undo)
  assert.ok(!readFileSync(file, "utf8").includes("hook-guard search"))
  assert.ok(readFileSync(file, "utf8").includes("hook-guard read")) // only the named hook went
  assert.equal(git(dir, "status", "--porcelain"), "") // a builder's `git add -A` or commit -a never picks the copy up
  assert.equal(undo(), undefined) // untouched copy: nothing to report
  assert.equal(readFileSync(file, "utf8"), settings)
  assert.equal(git(dir, "status", "--porcelain"), "")
})

test("hideHooks: a builder edit to the copy is applied to the original on restore, not lost", () => {
  const dir = repo(),
    file = `${dir}/.claude/settings.json`
  const undo = hideHooks(dir, ["hook-guard search"])!
  writeFileSync(file, readFileSync(file, "utf8").replace('"Bash(ls)"', '"Bash(ls)", "Bash(pwd)"'))
  assert.equal(git(dir, "status", "--porcelain"), "") // git never saw it
  assert.equal(undo(), "merged")
  const out = readFileSync(file, "utf8")
  assert.ok(out.includes("Bash(pwd)")) // the builder's change is there
  assert.ok(out.includes("hook-guard search")) // the original hooks are back
  assert.match(git(dir, "status", "--porcelain"), /M .claude\/settings.json/) // a normal change now, so the commit picks it up
})

test("hideHooks: a builder edit that conflicts with the original keeps the builder's edit and the hidden hooks", () => {
  const dir = repo(),
    file = `${dir}/.claude/settings.json`
  const undo = hideHooks(dir, ["hook-guard"])!
  // the builder edits the hook next to the hidden one: base and ours differ there too, so the 3-way merge conflicts
  writeFileSync(file, readFileSync(file, "utf8").replace('"./lint.sh"', '"./lint.sh --fix"'))
  assert.equal(undo(), "kept")
  const out = JSON.parse(readFileSync(file, "utf8"))
  const cmds = (e: string, matcher?: string) => out.hooks[e].filter((g: { matcher?: string }) => g.matcher === matcher).flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command))
  assert.deepEqual(cmds("PreToolUse", "Bash"), ["./lint.sh --fix", "graphify hook-guard search"]) // the builder's hook, then the hidden one
  assert.deepEqual(cmds("PreToolUse", "Read|Glob"), ["graphify hook-guard read"]) // a hidden group the builder never had comes back whole
  assert.deepEqual(cmds("Stop"), ["graphify hook-guard stop"]) // so does a hidden event
  assert.deepEqual(out.permissions, { allow: ["Bash(ls)"] })
  assert.match(git(dir, "status", "--porcelain"), /M .claude\/settings.json/)
})

test("hideHooks: a builder file that is not JSON and does not merge restores the original", () => {
  const dir = repo(),
    file = `${dir}/.claude/settings.json`
  const undo = hideHooks(dir, ["hook-guard"])!
  writeFileSync(file, "{ not json")
  assert.equal(undo(), "reverted")
  assert.equal(readFileSync(file, "utf8"), settings)
  assert.equal(git(dir, "status", "--porcelain"), "")
})

test("hideHooks: no names, no settings file, or an untracked file = nothing hidden", () => {
  const dir = repo()
  assert.equal(hideHooks(dir, []), null)
  assert.equal(hideHooks(mkdtempSync(`${tmpdir()}/skip-hooks-`), ["x"]), null)
  const loose = mkdtempSync(`${tmpdir()}/skip-hooks-`)
  mkdirSync(`${loose}/.claude`)
  writeFileSync(`${loose}/.claude/settings.json`, settings)
  assert.equal(hideHooks(loose, ["hook-guard"]), null)
  assert.equal(readFileSync(`${loose}/.claude/settings.json`, "utf8"), settings)
})

test("skipHooksFor: empty by default, the config list when set", () => {
  assert.deepEqual(skipHooksFor("no-such-project"), [])
  const prev = cfg.config()
  cfg.setConfig({ ...prev, buildSkipHooks: ["graphify hook-guard"] })
  try {
    assert.deepEqual(skipHooksFor("no-such-project"), ["graphify hook-guard"])
  } finally {
    cfg.setConfig(prev)
  }
})
