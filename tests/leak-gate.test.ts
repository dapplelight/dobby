import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { isPublic, pushRefusal, visibility } from "../src/privacy.ts"

// a made-up owner (client "Tally") and a made-up public repo acmeorg/widgets; acmeorg/vault is private
const home = mkdtempSync(join(tmpdir(), "leak-gate-"))
mkdirSync(`${home}/.config/dobby`, { recursive: true })
writeFileSync(`${home}/.config/dobby/config.json`, JSON.stringify({ github: { owner: "acmeorg" }, clientNames: ["Tally"] }))
process.env.HOME = home
visibility.set("acmeorg/widgets", true).set("acmeorg/vault", false)
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}` // a made-up token shape

function repo(origin: string, branch: string, file: string, text: string, msg = "change") {
  const dir = mkdtempSync(join(tmpdir(), "leak-gate-repo-"))
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", `https://github.com/${origin}.git`)
  writeFileSync(`${dir}/a.txt`, "one\ntwo\n")
  git("add", ".")
  git("commit", "-qm", "first")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", branch)
  writeFileSync(`${dir}/${file}`, text)
  git("add", ".")
  git("commit", "-qm", msg)
  return dir
}

test("public + hit: refused with file:line and the kind, never the matched value", () => {
  const dir = repo("acmeorg/widgets", "feat", "a.txt", `one\ntwo\nkey = "${TOKEN}"\n`)
  const why = pushRefusal(["push", "origin", "feat"], dir) ?? ""
  assert.match(why, /a\.txt:3: secret: GitHub token/)
  assert.ok(!why.includes(TOKEN))
  const named = repo("acmeorg/widgets", "tally-login", "b.txt", "clean\n", "fix the Tally login")
  const why2 = pushRefusal(["push", "origin", "tally-login"], named) ?? ""
  assert.match(why2, /commit message: private word/)
  assert.match(why2, /branch name: private word/)
  assert.ok(!/tally/i.test(why2), "the word is not repeated")
})

test("public + clean: the push goes", () => {
  assert.equal(pushRefusal(["push", "origin", "feat"], repo("acmeorg/widgets", "feat", "b.txt", "a clean line\n")), null)
})

test("private repo: never checked", () => {
  assert.equal(pushRefusal(["push", "origin", "feat"], repo("acmeorg/vault", "feat", "b.txt", `for Tally ${TOKEN}\n`, "Tally")), null)
})

test("visibility lookup error counts as public (fail closed), and is asked once", () => {
  let calls = 0
  const fail = () => (calls++, { status: 1, stdout: "" })
  assert.equal(isPublic("acmeorg/unknown", fail), true)
  assert.equal(isPublic("acmeorg/unknown", fail), true)
  assert.equal(calls, 1)
  assert.equal(
    isPublic("acmeorg/closed", () => ({ status: 0, stdout: "PRIVATE\n" })),
    false,
  )
})
