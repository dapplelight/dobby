#!/usr/bin/env node
// Public repo sync (#2024): build the public tree from a ref of this checkout (default main) with the public cut's exclude list, scan it
// for secrets and the owner's private words, and show the diff against the public repo's default branch (package.json repository).
// Dry run by default. Only --push commits the tree and pushes it, and only when the scan is clean.
//   npm run sync:public [-- [--ref main] [--remote <url>] [--keep] [--push]]
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { extract, ownerWords, patterns, scan, secretPatterns } from "./public-cut.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const git = (cwd, ...a) => spawnSync("git", a, { cwd, encoding: "utf8", maxBuffer: 1 << 30 })

// Neutral example names in docs and test fixtures ("/Users/jane/x", "a@gmail.com") are not the owner's. Only this sync skips them; the runtime guard stays strict.
const EXAMPLES = "me|you|user|runner|ubuntu|a|n|u|x|dev|jane|Jane|bob|alice"
export const publicPatterns = (words) =>
  patterns(words).map((p) =>
    p.name === "home folder"
      ? { ...p, re: new RegExp(`/(Users|home)/(?!(?:${EXAMPLES})\\b)[A-Za-z][\\w.-]*`) }
      : p.name === "personal email"
        ? { ...p, re: new RegExp(`(?<![\\w.+-])(?!(?:${EXAMPLES})@)${p.re.source}`, p.re.flags) }
        : p,
  )

/** Dry run, or push when opts.push. Returns { ok, hits, changed, pushed, dir } and prints the report through opts.log. */
export function sync({ root = ROOT, ref = "main", remote, push = false, keep = false, words = ownerWords(), log = console.log } = {}) {
  remote ??= JSON.parse(readFileSync(join(root, "package.json"), "utf8")).repository?.url
  if (!remote) throw new Error("no public repo: pass --remote <url> or set repository.url in package.json")
  const sha = git(root, "rev-parse", "--short", ref).stdout.trim()
  if (!sha) throw new Error(`no such ref in ${root}: ${ref}`)
  const dir = mkdtempSync(join(tmpdir(), "dobby-sync-"))
  try {
    const clone = git(dir, "clone", "-q", "--", remote, "public")
    if (clone.status !== 0) throw new Error(`could not clone ${remote}: ${clone.stderr.trim()}`)
    const pub = join(dir, "public")
    for (const f of readdirSync(pub)) if (f !== ".git") rmSync(join(pub, f), { recursive: true, force: true })
    const { tracked, files } = extract(pub, ref, root)
    const pats = [...publicPatterns(words), ...secretPatterns]
    const hits = [...files.flatMap((f) => pats.filter((p) => p.re.test(f)).map((p) => `${f}: path: ${p.name}`)), ...scan(pub, files, pats)]
    git(pub, "rm", "-r", "-q", "--cached", "--ignore-unmatch", ".") // rebuild the index from disk: a case-only rename (palette.tsx to Palette.tsx) is lost on a case-insensitive disk otherwise
    git(pub, "add", "-A")
    const changed = git(pub, "diff", "--cached", "--name-only").stdout.split("\n").filter(Boolean).length
    log(`${ref} (${sha}): ${files.length} of ${tracked.length} files go public (${tracked.length - files.length} left out); ${changed} differ from ${remote}`)
    log(git(pub, "diff", "--cached", "--stat=120").stdout.trimEnd() || "no difference")
    if (hits.length) log(`BLOCKED: ${hits.length} secret or private-word hits (nothing is pushed until they are gone):\n${hits.join("\n")}`)
    else log(`scan clean (${words.length} private words, home folders, emails, secret shapes)`)
    let pushed = false
    if (push && !hits.length && changed) {
      const c = git(pub, "-c", "commit.gpgsign=false", "commit", "-q", "-m", `Sync from main (${sha})`)
      const p = c.status === 0 ? git(pub, "push", "origin", "HEAD") : c
      if (p.status !== 0) throw new Error(`push failed: ${(p.stderr || p.stdout).trim()}`)
      pushed = true
      log(`pushed ${sha} to ${remote}`)
    } else if (!push) log("dry run: nothing pushed. Add --push to commit and push this tree.")
    else if (!changed) log("public repo is already up to date")
    return { ok: !hits.length, hits, changed, pushed, dir: keep ? dir : "" }
  } finally {
    if (keep) log(`kept ${dir}/public (git diff --cached shows the change)`)
    else rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2)
  const val = (flag) => {
    const i = a.indexOf(flag)
    return i >= 0 ? a[i + 1] : undefined
  }
  const known = new Set(["--push", "--keep", "--ref", "--remote"])
  const bad = a.filter((x, _i) => x.startsWith("--") && !known.has(x))
  if (bad.length) {
    console.error(`unknown option ${bad[0]}. usage: npm run sync:public [-- --ref main --remote <url> --keep --push]`)
    process.exit(2)
  }
  try {
    process.exit(sync({ ref: val("--ref"), remote: val("--remote"), push: a.includes("--push"), keep: a.includes("--keep") }).ok ? 0 : 1)
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
