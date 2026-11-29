import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { ghRepo, hits, outboundPrivate, ownerWords, patterns, pushRefusal, redactPrivate, repoOfUrl, visibility } from "../src/privacy.ts"

// a made-up owner: config words plus the private terms file, under a temp HOME
const home = mkdtempSync(join(tmpdir(), "privacy-"))
mkdirSync(`${home}/.config/dobby`, { recursive: true })
writeFileSync(
  `${home}/.config/dobby/config.json`,
  JSON.stringify({ github: { owner: "acmeorg", accounts: ["acmeorg", "jdoe9"] }, clientNames: ["Tally"], discord: { apps: { kit: {} } }, publicWords: ["Kit"] }),
)
writeFileSync(`${home}/.config/dobby/private-terms.txt`, "# comment\nshopfront\n")
process.env.HOME = home
visibility.set("acmeorg/dobby", true).set("acmeorg/secret", false)

test("owner words: config and terms file; the hosting account and the product's names are allowed", () => {
  assert.deepEqual(ownerWords(home, ["acmeorg"]).sort(), ["Tally", "jdoe9", "shopfront"])
})

test("hits and redaction: whole words, any case, plus home folders and personal emails", () => {
  const p = patterns(["shopfront"])
  assert.deepEqual(hits("ok\nShopfront ships\n/Users/jane/x\nmail a@gmail.com\nshopfronts", p), ["line 2: shopfront", "line 3: home folder", "line 4: personal email"])
  assert.equal(redactPrivate("shopfront and SHOPFRONT", p), "‹private› and ‹private›")
})

test("home folders are /Users/ and /home/ only; a /users/<id> REST path is not one", () => {
  const p = patterns([])
  assert.deepEqual(hits('req("/users/t1/comments")\n/home/jane/x\n/Users/Jane/x', p), ["line 2: home folder", "line 3: home folder"])
})

test("a push onto an existing PR branch checks only what origin/<branch> lacks, not the whole PR", () => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-onto-"))
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "https://github.com/acmeorg/dobby.git")
  writeFileSync(`${dir}/a.txt`, "hello\n")
  git("add", ".")
  git("commit", "-qm", "first")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", "pr")
  writeFileSync(`${dir}/b.txt`, "built for shopfront\n")
  git("add", ".")
  git("commit", "-qm", "add b")
  git("update-ref", "refs/remotes/origin/pr", "HEAD") // the PR head, already on the remote
  git("switch", "-qc", "fix")
  writeFileSync(`${dir}/c.txt`, "clean fix\n")
  git("add", ".")
  git("commit", "-qm", "fix")
  assert.equal(pushRefusal(["push", "origin", "fix:refs/heads/pr"], dir), null) // the old PR content is not re-checked
  assert.match(pushRefusal(["push", "origin", "fix"], dir) ?? "", /b\.txt:1: private word/) // a new branch is checked against main
  writeFileSync(`${dir}/d.txt`, "for Tally\n")
  git("add", ".")
  git("commit", "-qm", "d")
  assert.match(pushRefusal(["push", "origin", "fix:refs/heads/pr"], dir) ?? "", /d\.txt:1: private word/) // new lines still checked
})

test("main merged into the PR branch: what main gained is not counted as added by the push", () => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-merged-"))
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "https://github.com/acmeorg/dobby.git")
  writeFileSync(`${dir}/a.txt`, "hello\n")
  git("add", ".")
  git("commit", "-qm", "first")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", "pr")
  writeFileSync(`${dir}/b.txt`, "clean\n")
  git("add", ".")
  git("commit", "-qm", "add b")
  git("update-ref", "refs/remotes/origin/pr", "HEAD")
  git("switch", "-q", "main") // main moves on with a line and a message that are already public
  writeFileSync(`${dir}/README.md`, "see /home/ubuntu/app\n")
  git("add", ".")
  git("commit", "-qm", "docs for Tally")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-q", "pr")
  git("merge", "-q", "--no-edit", "main")
  assert.equal(pushRefusal(["push", "origin", "pr"], dir), null)
  assert.equal(pushRefusal(["push", "origin", "pr:refs/heads/pr"], dir), null)
  writeFileSync(`${dir}/e.txt`, "for Tally\n")
  git("add", ".")
  git("commit", "-qm", "e")
  assert.match(pushRefusal(["push", "origin", "pr:refs/heads/pr"], dir) ?? "", /e\.txt:1: private word/) // the push's own lines still checked
})

test("the repo a gh call targets", () => {
  assert.equal(ghRepo(["pr", "create", "--repo", "a/b"]), "a/b")
  assert.equal(ghRepo(["issue", "create", "-R", "a/b"]), "a/b")
  assert.equal(ghRepo(["api", "-X", "POST", "repos/a/b/issues/1/comments"]), "a/b")
  assert.equal(repoOfUrl("git@github.com:a/b.git"), "a/b")
  assert.equal(repoOfUrl("https://github.com/a/b\n"), "a/b")
})

test("text posted to a public repo loses private words; a private repo and read calls are untouched", () => {
  assert.deepEqual(outboundPrivate(["issue", "create", "--repo", "acmeorg/dobby", "--title", "Fix Tally login", "--body", "for shopfront"]), [
    "issue",
    "create",
    "--repo",
    "acmeorg/dobby",
    "--title",
    "Fix ‹private› login",
    "--body",
    "for ‹private›",
  ])
  assert.deepEqual(outboundPrivate(["issue", "create", "--repo", "acmeorg/secret", "--title", "Fix Tally"]), ["issue", "create", "--repo", "acmeorg/secret", "--title", "Fix Tally"])
  assert.deepEqual(outboundPrivate(["pr", "list", "--repo", "acmeorg/dobby", "--search", "Tally"]), ["pr", "list", "--repo", "acmeorg/dobby", "--search", "Tally"])
})

test("gh api to a public repo: reads keep their words (a login in the path must reach GitHub), writes lose them", () => {
  const perm = ["api", "repos/acmeorg/dobby/collaborators/jdoe9/permission", "--jq", ".permission"]
  assert.deepEqual(outboundPrivate(perm), perm, "a GET is a read")
  assert.deepEqual(
    outboundPrivate(["api", "-X", "GET", "repos/acmeorg/dobby/pulls", "-f", "q=Tally"]),
    ["api", "-X", "GET", "repos/acmeorg/dobby/pulls", "-f", "q=Tally"],
    "-X GET with fields is a read",
  )
  assert.deepEqual(outboundPrivate(["api", "repos/acmeorg/dobby/issues/1/comments", "-f", "body=for Tally"]).at(-1), "body=for ‹private›", "fields with no method: gh POSTs")
  assert.deepEqual(outboundPrivate(["api", "--method=PATCH", "repos/acmeorg/dobby/issues/1", "-f", "title=Tally"]).at(-1), "title=‹private›")
  assert.deepEqual(outboundPrivate(["api", "-X", "DELETE", "repos/acmeorg/dobby/issues/comments/9"]), ["api", "-X", "DELETE", "repos/acmeorg/dobby/issues/comments/9"], "nothing to scrub")
})

test("a file gh reads for a public repo: the path is kept as is (gh must open it), the contents are scrubbed", () => {
  const f = join(mkdtempSync(join(home, "body-")), "body.json")
  writeFileSync(f, '{"body":"for shopfront"}')
  const path = outboundPrivate(["api", "-X", "POST", "repos/acmeorg/dobby/rulesets", "--input", f]).at(-1)!
  assert.equal(path, `${f}.public`)
  assert.equal(readFileSync(path, "utf8"), '{"body":"for ‹private›"}')
  assert.equal(readFileSync(f, "utf8"), '{"body":"for shopfront"}', "original untouched")
  assert.deepEqual(outboundPrivate(["api", "-X", "POST", "repos/acmeorg/dobby/rulesets", "--input", "-"]).at(-1), "-", "stdin stays")
})

test("a push to a public origin is refused when the change or its message holds a private word", () => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-push-"))
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "https://github.com/acmeorg/dobby.git")
  writeFileSync(`${dir}/a.txt`, "hello\n")
  git("add", ".")
  git("commit", "-qm", "first")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", "feat")
  writeFileSync(`${dir}/a.txt`, "hello\nclean line\n")
  git("commit", "-qam", "clean")
  assert.equal(pushRefusal(["push", "origin", "feat"], dir), null)
  writeFileSync(`${dir}/b.txt`, "built for shopfront\n")
  git("add", ".")
  git("commit", "-qm", "add b")
  assert.match(pushRefusal(["push", "origin", "feat"], dir) ?? "", /not pushed to public acmeorg\/dobby.*b\.txt:1: private word/)
  assert.equal(pushRefusal(["push", "origin", ":feat"], dir), null) // a branch delete always goes
  git("remote", "set-url", "origin", "https://github.com/acmeorg/secret.git")
  assert.equal(pushRefusal(["push", "origin", "feat"], dir), null) // private repo
})

test("a public repo's own name is not private to that repo", () => {
  visibility.set("acmeorg/shopfront", true)
  const dir = mkdtempSync(join(tmpdir(), "privacy-own-"))
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "https://github.com/acmeorg/shopfront.git")
  writeFileSync(`${dir}/a.txt`, "hello\n")
  git("add", ".")
  git("commit", "-qm", "first")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", "feat")
  writeFileSync(`${dir}/a.txt`, "hello\nshopfront middleware\n")
  git("commit", "-qam", "shopfront: add middleware")
  assert.equal(pushRefusal(["push", "origin", "feat"], dir), null)
  writeFileSync(`${dir}/b.txt`, "for Tally\n")
  git("add", ".")
  git("commit", "-qm", "b")
  assert.match(pushRefusal(["push", "origin", "feat"], dir) ?? "", /b\.txt:1: private word/) // other private words still refused
})
