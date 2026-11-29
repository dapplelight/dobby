// Verify and merge misfires Dobby fixes itself (#2552): a verify script the project lacks, a verify timeout, a leftover worktree that blocks the merge.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-misfires-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
const { missingScript } = await import("../src/savings.ts")
const { landPr } = await import("../src/merge.ts")
const { VERIFY_TIMEOUT } = await import("../src/graphs/ticket.ts")
const { defaults, Schema } = await import("../src/config.ts")

test("a verify script package.json does not have is named once, with the fix", () => {
  const wt = mkdtempSync(`${dir}/proj-`)
  assert.equal(missingScript("bun run verify:affected", wt), "", "no package.json: nothing to say")
  writeFileSync(`${wt}/package.json`, JSON.stringify({ scripts: { test: "x", "verify:all": "y" } }))
  assert.match(missingScript("bun run verify:affected", wt, 7), /verify runs "bun run verify:affected", but package.json has no "verify:affected" script.*dobby retry 7$/)
  assert.equal(missingScript("bun run verify:all && npm run test", wt), "")
  assert.equal(missingScript("bun test", wt), "", "built-in subcommands are not scripts")
  for (const v of ["cd web && npm run lint", "npm run lint --workspaces", "npm run lint -w app", "npm run lint --prefix web", "pnpm --filter app run lint", "yarn --cwd web run lint"])
    assert.equal(missingScript(v, wt), "", `${v}: runs outside the root package.json`)
  writeFileSync(`${wt}/check.ts`, "")
  assert.equal(missingScript("bun run check.ts", wt), "", "a file bun can run")
})

test("the timeout note is the harness's own, and the retry count is a config key defaulting to one", () => {
  assert.match("tests\n(timed out after 1800 s: stopped)", VERIFY_TIMEOUT)
  assert.doesNotMatch("(pass) timed out after 5 s is reported", VERIFY_TIMEOUT)
  assert.equal(Schema.parse({ ...defaults(), verify: { timeoutRetries: 2 } }).verify?.timeoutRetries, 2)
  assert.equal(defaults().verify?.timeoutRetries, undefined)
})

// merge: gh says a worktree holds the branch; git is stubbed
const mergeRun = (wtPath: string, state: { dirty?: boolean; pushed?: boolean }, log: string[]) => (cmd: string, args: string[]) => {
  const a = `${cmd} ${args.join(" ")}`
  log.push(a)
  if (a.startsWith("gh pr checks")) return { ok: true, out: "[]" }
  if (a.startsWith("gh pr merge"))
    return log.filter((x) => x.startsWith("git worktree remove")).length ? { ok: true, out: "" } : { ok: false, out: `failed to run git: fatal: 'main' is already used by worktree at '${wtPath}'` }
  if (a.startsWith("gh pr view")) return { ok: true, out: log.some((x) => x.startsWith("git worktree remove")) ? "MERGED" : "OPEN" }
  if (a === "git status --porcelain") return { ok: true, out: state.dirty ? " M f.ts" : "" }
  if (a.startsWith("git branch -r --contains")) return { ok: true, out: state.pushed === false ? "" : "  origin/dobby/9" }
  return { ok: true, out: "" }
}
const land = (r: ReturnType<typeof mergeRun>) => landPr(r, { repo: "o/r", pr: 9, sha: "abc", merge: ["pr", "merge", "9"], rebase: () => ({ ok: false, out: "" }), sleep: () => {} })

test("a clean, pushed Dobby worktree that blocks the merge is removed and the merge retried", async () => {
  const wt = `${dir}/wt/proj-9`
  mkdirSync(wt, { recursive: true })
  const log: string[] = []
  const out = await land(mergeRun(wt, {}, log))
  assert.equal(out.ok, true)
  assert.ok(log.includes(`git worktree remove ${wt}`), "removed without --force")
  assert.equal(log.filter((x) => x.startsWith("gh pr merge")).length, 2)
})

test("a dirty, unpushed or foreign worktree is left alone", async () => {
  const wt = `${dir}/wt/proj-9`
  for (const [path, st] of [
    [wt, { dirty: true }],
    [wt, { pushed: false }],
    ["/home/dev/checkout", {}],
  ] as const) {
    const log: string[] = []
    const out = await land(mergeRun(path, st, log))
    assert.equal(out.ok, false)
    assert.ok(!log.some((x) => x.startsWith("git worktree remove")), `${path} ${JSON.stringify(st)} stays`)
  }
})
