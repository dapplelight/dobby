// @dobby-ai/reviewer (src/reviewer): runs alone, no Foreman database, same rubric as the role file, verdict from a fake claude.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { main } from "../src/reviewer/cli.ts"
import { NO_SECRETS } from "../src/lib.ts"
import { CLAUDE_ARGS, reviewLocal, type Claude } from "../src/reviewer/local.ts"
import { ROLE } from "../src/reviewer/role.ts"

const DIR = new URL("../src/reviewer/", import.meta.url).pathname
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" })
function repo() {
  const d = mkdtempSync(join(tmpdir(), "rev-pkg-"))
  git(d, "init", "-q", "-b", "main")
  writeFileSync(join(d, "a.ts"), "export const a = 1\n")
  git(d, "add", ".")
  git(d, "commit", "-qm", "base")
  git(d, "checkout", "-qb", "work")
  writeFileSync(join(d, "a.ts"), "export const a = 2\n")
  git(d, "commit", "-qam", "change")
  return d
}
const answer = (findings: object[]) => "```json\n" + JSON.stringify({ summary: "Changes a.", changes: [], risk: "low", findings, owner: [] }) + "\n```"
const high = { path: "a.ts", line: 1, side: "RIGHT", severity: "high", problem: "wrong value", trigger: "always", fix: "use 1" }

test("the package files need nothing outside their folder, and Dobby's database code is not shipped", () => {
  const shipped = readdirSync(DIR).filter((f) => f.endsWith(".ts") && f !== "commands.ts")
  assert.ok(shipped.includes("cli.ts") && shipped.includes("local.ts"))
  for (const f of shipped) for (const m of readFileSync(DIR + f, "utf8").matchAll(/from "(\.[^"]*)"/g)) assert.match(m[1], /^\.\/[\w-]+\.ts$/, `${f} imports ${m[1]}`)
  const pkg = JSON.parse(readFileSync(DIR + "package.json", "utf8"))
  assert.equal(pkg.name, "@dobby-ai/reviewer")
  assert.deepEqual(Object.keys(pkg.dependencies), ["zod"])
})

test("the standalone rubric is the body of roles/reviewer.md", () => {
  const body = readFileSync(new URL("../roles/reviewer.md", import.meta.url), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "")
  assert.equal(ROLE, body)
})

test("a high finding fails the review and the prompt carries the range, the model and the rubric", () => {
  let prompt = "",
    model = ""
  const claude: Claude = (p, m) => {
    prompt = p
    model = m
    return { ok: true, out: answer([high]) }
  }
  const r = reviewLocal({ cwd: repo(), claude })
  assert.equal(r.verdict, "fail")
  assert.match(r.markdown, /^\*\*Verdict: fail\.\*\*/)
  assert.match(r.markdown, /\[high\] a\.ts:1: wrong value/)
  assert.equal(model, "sonnet")
  assert.match(prompt, /RANGE: main\.\.\.HEAD/)
  assert.ok(prompt.startsWith("You are the Reviewer."))
})

test("the model gets no shell and no secret reads; the diff and log come in the prompt", () => {
  const arg = (n: string) => CLAUDE_ARGS[CLAUDE_ARGS.indexOf(n) + 1].split(",")
  assert.deepEqual(arg("--tools"), ["Read", "Grep", "Glob"])
  assert.deepEqual(arg("--allowedTools"), ["Read", "Grep", "Glob"])
  for (const d of ["Bash", "Edit", "Write", ...NO_SECRETS]) assert.ok(arg("--disallowedTools").includes(d), d)
  let prompt = ""
  reviewLocal({
    cwd: repo(),
    claude: (p) => {
      prompt = p
      return { ok: true, out: answer([]) }
    },
  })
  assert.match(prompt, /\+export const a = 2/)
  assert.match(prompt, /git log main\.\.HEAD ===\ncommit [0-9a-f]{40}[\s\S]*change/)
})

test("only a low finding passes; an unreadable answer or a failed claude is an error; --model wins", () => {
  const cwd = repo()
  assert.equal(reviewLocal({ cwd, claude: () => ({ ok: true, out: answer([{ ...high, severity: "low" }]) }) }).verdict, "pass")
  assert.equal(reviewLocal({ cwd, claude: () => ({ ok: true, out: "no json here" }) }).verdict, "error")
  assert.equal(reviewLocal({ cwd, claude: () => ({ ok: false, out: "not logged in" }) }).verdict, "error")
  let model = ""
  reviewLocal({
    cwd,
    model: "opus",
    claude: (_p, m) => {
      model = m
      return { ok: true, out: answer([]) }
    },
  })
  assert.equal(model, "opus")
})

test("excluded files, an empty diff and a bad settings file never reach claude or fall back to defaults", () => {
  const cwd = repo(),
    never: Claude = () => {
      throw new Error("claude must not run")
    }
  assert.equal(reviewLocal({ cwd, config: { excludePaths: ["*.ts"] }, claude: never }).markdown, "Nothing to review.")
  git(cwd, "checkout", "-q", "main")
  assert.equal(reviewLocal({ cwd, claude: never }).markdown, "Nothing to review.")
  git(cwd, "checkout", "-q", "work")
  const r = reviewLocal({ cwd, config: { strictness: "loud" }, claude: () => ({ ok: true, out: answer([]) }) })
  assert.equal(r.verdict, "pass")
  assert.match(r.markdown, /^Settings ignored/)
})

test("the prompt diff leaves out excluded files and is capped with a note", () => {
  const cwd = repo()
  writeFileSync(join(cwd, "lock.json"), "LOCKLINE\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "lock")
  let prompt = ""
  const claude: Claude = (p) => {
    prompt = p
    return { ok: true, out: answer([]) }
  }
  reviewLocal({ cwd, config: { excludePaths: ["lock.json"] }, claude })
  assert.match(prompt, /\+export const a = 2/)
  assert.doesNotMatch(prompt, /LOCKLINE/)
  writeFileSync(join(cwd, "a.ts"), "export const big = '" + "x".repeat(250_000) + "'\n")
  git(cwd, "commit", "-qam", "big")
  reviewLocal({ cwd, claude })
  assert.match(prompt, /\[diff truncated at 200000 characters: Read the remaining/)
  assert.ok(prompt.length < 260_000)
})

test("a pull request number needs HEAD to be its head", () => {
  const run = (cmd: string, _args: string[]) => (cmd === "gh" ? { ok: true, out: JSON.stringify({ title: "T", baseRefName: "main", headRefOid: "0".repeat(40) }) } : { ok: true, out: "abc\n" })
  const r = reviewLocal({
    cwd: "/nowhere",
    pr: 7,
    run,
    claude: () => {
      throw new Error("claude must not run")
    },
  })
  assert.equal(r.verdict, "error")
  assert.match(r.markdown, /gh pr checkout 7/)
})

test("the CLI: help exits 0, a bad number exits 2", () => {
  const log = console.log,
    err = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    assert.equal(main(["--help"]), 0)
    assert.equal(main(["abc"]), 2)
    assert.equal(main(["--nope"]), 2)
  } finally {
    console.log = log
    console.error = err
  }
})
