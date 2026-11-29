// Public repo sync (bin/sync-public.mjs): dry run changes nothing, secrets block the push, a clean push lands on the public remote.
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
const script: string = "../bin/sync-public.mjs" // a plain .mjs script: no types to resolve
const { sync } = await import(script)

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}
const write = (root: string, f: string, text: string) => {
  mkdirSync(join(root, f, ".."), { recursive: true })
  writeFileSync(join(root, f), text)
}

/** A private source repo on main, and an empty bare "public" repo with one old commit. */
function fixture(files: Record<string, string>) {
  const base = mkdtempSync(join(tmpdir(), "dobby-sync-test-"))
  const src = join(base, "src"),
    pub = join(base, "public.git"),
    seed = join(base, "seed")
  git(base, "init", "-q", "-b", "main", src)
  git(base, "init", "-q", "--bare", "-b", "main", pub)
  git(base, "init", "-q", "-b", "main", seed)
  write(seed, "README.md", "old\n")
  git(seed, "add", "-A")
  git(seed, "commit", "-q", "-m", "old")
  git(seed, "push", "-q", pub, "main")
  for (const [f, t] of Object.entries(files)) write(src, f, t)
  git(src, "add", "-A")
  git(src, "commit", "-q", "-m", "work")
  return { src, pub }
}
const run = (src: string, pub: string, extra: object = {}) => {
  const out: string[] = []
  const r = sync({ root: src, remote: pub, words: ["acme"], log: (m: string) => out.push(m), ...extra })
  return { ...r, out: out.join("\n") }
}

test("sync: dry run shows the diff and leaves the public repo alone; private paths never go", () => {
  const { src, pub } = fixture({ "README.md": "new\n", "src/a.ts": "export {}\n", ".claude/settings.json": "{}", "docs/handoffs/x.md": "x", "projects/p.md": "p", "package.json": "{}" })
  const r = run(src, pub)
  assert.equal(r.ok, true)
  assert.equal(r.pushed, false)
  assert.match(r.out, /dry run/)
  assert.match(r.out, /src\/a\.ts/)
  assert.doesNotMatch(r.out, /\.claude|handoffs|projects\//)
  assert.equal(git(pub, "log", "--format=%s", "main"), "old")
})

test("sync: a secret or private word blocks --push", () => {
  const { src, pub } = fixture({
    "a.ts": `const k = "ghp_${"a".repeat(36)}"\n// acme client\n// /Users/jane/x and a@gmail.com are examples\n// /Users/${"sam"}/x and ${"sam"}@gmail.com are not\n`,
    "package.json": "{}",
  })
  const r = run(src, pub, { push: true })
  assert.equal(r.ok, false)
  assert.equal(r.pushed, false)
  assert.match(r.out, /a\.ts:1: secret: GitHub token/)
  assert.match(r.out, /a\.ts:2: acme/)
  assert.doesNotMatch(r.out, /a\.ts:3:/)
  assert.match(r.out, /a\.ts:4: home folder/)
  assert.match(r.out, /a\.ts:4: personal email/)
  assert.doesNotMatch(r.out, /ghp_a{10}/)
  assert.equal(git(pub, "log", "--format=%s", "main"), "old")
})

test("sync: a private word in a file path blocks --push even when the contents are clean", () => {
  const { src, pub } = fixture({ "docs/acme-notes.md": "nothing private\n", "package.json": "{}" })
  const r = run(src, pub, { push: true })
  assert.equal(r.ok, false)
  assert.equal(r.pushed, false)
  assert.match(r.out, /docs\/acme-notes\.md: path: acme/)
  assert.equal(git(pub, "log", "--format=%s", "main"), "old")
})

test("sync: --push on a clean tree commits and pushes, and a second run finds nothing to do", () => {
  const { src, pub } = fixture({ "README.md": "new\n", "package.json": "{}" })
  const r = run(src, pub, { push: true })
  assert.equal(r.pushed, true)
  assert.match(git(pub, "log", "--format=%s", "-1", "main"), /^Sync from main \(/)
  const again = run(src, pub, { push: true })
  assert.equal(again.changed, 0)
  assert.equal(again.pushed, false)
})
