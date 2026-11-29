// privacy.pushGate: on (default) a push of a secret to a public repo is refused; off, it goes. Private repos are never checked.
// Real git in a temp repo; the repo's visibility is pre-set so gh is never called.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { config, setConfig } from "../src/config.ts"
import { pushRefusal, visibility } from "../src/privacy.ts"

visibility.set("gatecorp/open", true).set("gatecorp/closed", false)
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}` // GitHub token shape: 40 chars after the prefix

function repoWithSecret(remote: string) {
  const dir = mkdtempSync(join(tmpdir(), "push-gate-"))
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", `https://github.com/${remote}.git`)
  writeFileSync(join(dir, "a.txt"), "hello\n")
  git("add", ".")
  git("commit", "-qm", "first")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", "feat")
  writeFileSync(join(dir, "k.txt"), `${TOKEN}\n`)
  git("add", ".")
  git("commit", "-qm", "add key")
  return dir
}
const withGate = <T>(pushGate: boolean | undefined, fn: () => T): T => {
  const before = config()
  setConfig({ ...before, privacy: pushGate === undefined ? {} : { pushGate } } as typeof before)
  try {
    return fn()
  } finally {
    setConfig(before)
  }
}

test("pushGate default (unset): a GitHub token in a push to a public repo is refused, naming file:line and the kind, not the value", () => {
  const dir = repoWithSecret("gatecorp/open")
  const why = withGate(undefined, () => pushRefusal(["push", "origin", "feat"], dir))
  assert.match(why ?? "", /^privacy: not pushed to public gatecorp\/open: the change holds private words or secrets \(k\.txt:1: secret: GitHub token\)/)
  assert.ok(!why!.includes(TOKEN), "the secret itself is never repeated")
})

test("pushGate true: same refusal as the default", () => {
  assert.match(withGate(true, () => pushRefusal(["push", "origin", "feat"], repoWithSecret("gatecorp/open"))) ?? "", /secret: GitHub token/)
})

test("pushGate false: the same push goes unchecked", () => {
  assert.equal(
    withGate(false, () => pushRefusal(["push", "origin", "feat"], repoWithSecret("gatecorp/open"))),
    null,
  )
})

test("pushGate true: a push to a private repo is still never checked", () => {
  assert.equal(
    withGate(true, () => pushRefusal(["push", "origin", "feat"], repoWithSecret("gatecorp/closed"))),
    null,
  )
})
