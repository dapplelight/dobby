// A git fetch/push with no network gets a plain "looks offline, queue again" note, not git's text about access rights. Real local git, no network needed.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-offline-note-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
const { netRun, offlineNote } = await import("../src/lib.ts")

const GIT =
  "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists."

test("offlineNote: no-network git text becomes the plain note; other failures pass through", () => {
  assert.match(offlineNote(GIT), /^this machine looks offline.*Queue the ticket again once it is back online$/)
  assert.doesNotMatch(offlineNote(GIT), /access rights/)
  assert.match(offlineNote("fatal: unable to access 'https://x/r.git/': Could not resolve host: x"), /looks offline/)
  const denied = "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights"
  assert.equal(offlineNote(denied), denied)
})

test("netRun: a fetch and a push to an unresolvable host fail with the offline note", async () => {
  // a proxy (some sandboxes set one) answers for the host, so git would not fail on DNS: go direct
  for (const k of Object.keys(process.env)) if (/proxy/i.test(k) || /^GIT_CONFIG_(KEY|VALUE|COUNT|PARAMETERS)/.test(k)) delete process.env[k]
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"])
  spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://no-such-host.invalid/r.git"])
  for (const args of [
    ["fetch", "-q", "origin", "main"],
    ["push", "origin", "main"],
  ]) {
    const r = await netRun("git", args, dir)
    assert.equal(r.ok, false)
    assert.match(r.out, /looks offline.*Queue the ticket again/, `${args[0]}: ${r.out}`)
  }
})
