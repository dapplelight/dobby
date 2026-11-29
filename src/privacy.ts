// Private words never reach a public repo. The owner's words: the private config's GitHub accounts, client names and Discord app
// names, plus ~/.config/dobby/private-terms.txt (one word or phrase per line; that file never leaves the machine), plus home folders
// and personal email addresses. Used by the public cut (bin/public-cut.mjs), by every gh call that posts text (redacted on public
// repos), and by every git push (refused to a public repo when the pushed diff or commit messages hold a private word).
import { repoSlug } from "./savings.ts"
import { config } from "./config.ts"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"

export type Pattern = { name: string; re: RegExp }
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Built-in patterns plus the owner's words (whole words, any case). Words under 3 letters are skipped: they match everywhere. */
export function patterns(words: string[]): Pattern[] {
  const own = [...new Set(words.map((w) => String(w).trim()).filter((w) => w.length >= 3))]
  return [
    { name: "home folder", re: /\/(Users|home)\/(?!runner\b|user\b|me\b|you\b)[A-Za-z][\w.-]*/ }, // case-sensitive: a REST path like "/users/t1/comments" is not a home folder
    { name: "personal email", re: /[\w.+-]+@(gmail|googlemail|yahoo|outlook|hotmail|icloud|proton(mail)?)\.[a-z]+/i },
    ...own.map((w) => ({ name: w, re: new RegExp(`(?<![A-Za-z0-9])${esc(w)}(?![A-Za-z0-9])`, "i") })),
  ]
}

/** Secrets that must never reach a public repo (token shapes and key blocks). Hits name the kind, never the value. Also used by bin/public-cut.mjs. */
export const secretPatterns: Pattern[] = [
  { name: "secret: private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "secret: GitHub token", re: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { name: "secret: Anthropic/OpenAI key", re: /\bsk-(ant-[a-z0-9]+-[\w-]{60,}|proj-[\w-]{40,}|[A-Za-z0-9]{40,})/ }, // real lengths: test fixtures like "sk-ant-api03-abc…" are shorter
  { name: "secret: Slack token", re: /\b(xox[abprs]-\d{8,}-\d{8,}[\w-]*|xapp-\d-[A-Z0-9]+-\d+-[a-f0-9]{30,})/ },
  { name: "secret: AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "secret: Discord bot token", re: /\b[MNO][A-Za-z\d_-]{23,25}\.[\w-]{6}\.[\w-]{27,}\b/ },
]
// A hit's kind: a built-in pattern's own name; an owner word is reported as "private word" so the word itself is never repeated.
const KINDS = new Set([...patterns([]), ...secretPatterns].map((p) => p.name))
const kindOf = (name: string) => (KINDS.has(name) ? name : "private word")

/** The owner's words. `allow` = words that are public anyway (the account hosting a public repo), plus config publicWords. dobby and foreman are the product's own names. */
export function ownerWords(home = homedir(), allow: string[] = []): string[] {
  const words: unknown[] = [],
    pub: unknown[] = []
  try {
    const c = JSON.parse(readFileSync(`${home}/.config/dobby/config.json`, "utf8"))
    words.push(c.github?.owner, ...(c.github?.accounts ?? []), ...(c.clientNames ?? []), ...Object.keys(c.discord?.apps ?? {}))
    pub.push(...(c.publicWords ?? []))
  } catch {}
  try {
    words.push(
      ...readFileSync(`${home}/.config/dobby/private-terms.txt`, "utf8")
        .split("\n")
        .filter((l) => l.trim() && !l.startsWith("#")),
    )
  } catch {}
  const ok = new Set(["dobby", "foreman", ...[...allow, ...pub].filter((a): a is string => typeof a === "string").map((a) => a.toLowerCase())])
  return words.filter((w): w is string => typeof w === "string" && !!w.trim() && !ok.has(w.trim().toLowerCase()))
}

/** Every pattern name that matches, line by line, as "line N: name". */
export function hits(text: string, pats: Pattern[]): string[] {
  const out: string[] = []
  text.split("\n").forEach((line, i) => {
    for (const p of pats) if (p.re.test(line)) out.push(`line ${i + 1}: ${p.name}`)
  })
  return out
}

export const redactPrivate = (text: string, pats: Pattern[]) => pats.reduce((t, p) => t.replace(new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g"), "‹private›"), text)

/** owner/name → public? Asked once per repo per process. Tests fill it; outside a test an unknown answer counts as public (fail closed). */
export const visibility = new Map<string, boolean>()
const ghVisibility = (repo: string) => spawnSync("gh", ["repo", "view", repo, "--json", "visibility", "--jq", ".visibility"], { encoding: "utf8" })
export function isPublic(repo: string, view: (repo: string) => { status: number | null; stdout: string } = ghVisibility): boolean {
  const key = repo.toLowerCase()
  if (!visibility.has(key)) {
    if (process.env.NODE_TEST_CONTEXT && view === ghVisibility) return false
    const r = view(repo)
    visibility.set(key, r.status === 0 ? r.stdout.trim() === "PUBLIC" : true)
  }
  return visibility.get(key)!
}

/** owner/name from a GitHub remote URL (https or ssh), else "". */
export const repoOfUrl = (url: string) => url.trim().match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/)?.[1] ?? repoSlug(url) ?? ""
const originRepo = (cwd?: string) => repoOfUrl(spawnSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" }).stdout ?? "")

/** The repo a gh call targets: --repo/-R, a repos/<owner>/<name> api path, else the cwd's origin. */
export function ghRepo(args: string[], cwd?: string): string {
  const i = args.findIndex((a) => a === "--repo" || a === "-R")
  if (i >= 0) return args[i + 1] ?? ""
  const flag = args.find((a) => a.startsWith("--repo="))
  if (flag) return flag.slice(7)
  const path = args.find((a) => /^\/?repos\/[^/]+\/[^/]+/.test(a))
  if (path) return path.replace(/^\//, "").split("/").slice(1, 3).join("/")
  return originRepo(cwd)
}

/**
 * gh subcommands that put text on GitHub. gh api counts only with a repos/<owner>/<name> path (graphql reads name their repo
 * inside the query), and only when it writes: a method other than GET, or fields / --input with no method (gh then sends a
 * POST). A read is never scrubbed: its path can name the owner (collaborators/<login>/permission), and scrubbing that made
 * GitHub answer 404, so every command from the owner on a public repo read as "no write access".
 */
const POSTS = /^(pr (create|edit|comment|review)|issue (create|edit|comment)|release (create|edit))$/
function apiWrites(args: string[]): boolean {
  const i = args.findIndex((a) => a === "-X" || a === "--method")
  const method = i >= 0 ? args[i + 1] : args.find((a) => a.startsWith("--method="))?.slice(9)
  if (method) return method.toUpperCase() !== "GET"
  return args.some((a) => /^(-f|-F|--field|--raw-field|--input)$/.test(a) || /^(--field|--raw-field|--input)=/.test(a))
}
const posts = (args: string[]) => POSTS.test(args.slice(0, 2).join(" ")) || (args[0] === "api" && args.some((a) => /^\/?repos\/[^/]+\/[^/]+/.test(a)) && apiWrites(args))
// A public repo's own owner and name are public: "signet" can be a Discord app name and still be pushed to dapplelight/signet.
const pats = (repo: string) => patterns(ownerWords(homedir(), repo.split("/").slice(0, 2)))

/** gh args with private words replaced, when the call posts text to a public repo. */
export function outboundPrivate(args: string[], cwd?: string): string[] {
  if (!posts(args)) return args
  const repo = ghRepo(args, cwd)
  if (!repo || !isPublic(repo)) return args
  const p = pats(repo)
  // a file path gh reads (--input, --body-file, -F k=@file) is local, never published: scrubbing the home folder out of it made gh fail to open it
  const isPath = (a: string, prev: string) => /^(--input|--body-file)$/.test(prev) || /^(--input|--body-file)=/.test(a) || ((prev === "-F" || prev === "--field") && /^[^=]+=@/.test(a))
  // its contents are published, so they go through a scrubbed copy beside it
  const scrubbed = (f: string) => {
    try {
      const out = `${f}.public`
      writeFileSync(out, redactPrivate(readFileSync(f, "utf8"), p), { mode: 0o600 })
      return out
    } catch {
      return f
    }
  }
  const swap = (a: string) => {
    const m = a.match(/^((?:--input|--body-file)=|[^=]+=@)?(.*)$/s)!
    return m[2] === "-" ? a : `${m[1] ?? ""}${scrubbed(m[2])}`
  }
  return args.map((a, i) => (isPath(a, args[i - 1] ?? "") ? swap(a) : redactPrivate(a, p)))
}

/** A JSON body for gh api to a public repo, with private words replaced. */
export function bodyPrivate(path: string, body: string): string {
  const repo = ghRepo([path])
  return repo && isPublic(repo) ? redactPrivate(body, pats(repo)) : body
}

/** Added lines of a unified diff with their place: file and line number in the new file. */
function addedLines(diff: string): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = []
  let file = "",
    n = 0
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      file = l.slice(4).replace(/^b\//, "")
      continue
    }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/)
    if (h) {
      n = Number(h[1])
      continue
    }
    if (l.startsWith("+")) out.push({ file, line: n++, text: l.slice(1) })
    else if (l.startsWith(" ")) n++
  }
  return out
}

/**
 * Why a `git push` to a public origin must not go (null = it may). Checks, for private words and secret shapes: the added lines
 * and the commit messages of what is pushed that the remote's default branch does not have, and the branch name. The reason names
 * file:line and the kind of hit, never the matched text. A branch delete (`:branch`), a push to a private repo, or
 * privacy.pushGate false always goes.
 */
export function pushRefusal(args: string[], cwd?: string): string | null {
  const refs = args.slice(1).filter((a) => !a.startsWith("-"))
  const spec = refs.length > 1 ? refs[refs.length - 1] : "HEAD"
  const src = spec.split(":")[0].replace(/^\+/, "")
  if (!src || config().privacy?.pushGate === false) return null
  const repo = originRepo(cwd)
  if (!repo || !isPublic(repo)) return null
  const git = (...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? ""
  // A push onto a branch the remote already has (a fix round onto an open PR) adds only what origin/<branch> lacks.
  const dst = (spec.includes(":") ? spec.split(":")[1] : src).replace(/^refs\/heads\//, "")
  const ref = (r: string) => git("rev-parse", "--verify", "-q", r).trim()
  // Leave out both what origin/<branch> has and what the default branch has (a merge or rebase of the default branch into the head
  // brings main's own public content, which this push did not add).
  const bases = [...new Set([dst && dst !== "HEAD" && ref(`refs/remotes/origin/${dst}`), ref("origin/HEAD") || ref("origin/main")].filter(Boolean) as string[])]
  const diffs = bases.length ? bases.map((b) => git("diff", "--merge-base", b, src)) : [git("diff", `${src}~1`, src)]
  // Keep only lines every diff adds: a line already on either base is not new.
  const others = diffs.slice(1).map((d) => new Set(addedLines(d).map((a) => a.text)))
  const p = [...pats(repo), ...secretPatterns]
  const found: string[] = []
  const check = (where: string, text: string) => {
    for (const x of p) if (x.re.test(text)) found.push(`${where}: ${kindOf(x.name)}`)
  }
  for (const a of addedLines(diffs[0])) if (others.every((s) => s.has(a.text))) check(`${a.file}:${a.line}`, a.text)
  for (const l of git("log", "--format=%B", src, ...(bases.length ? ["--not", ...bases] : [])).split("\n")) check("commit message", l)
  if (dst !== "HEAD") check("branch name", dst)
  const uniq = [...new Set(found)]
  return uniq.length ? `privacy: not pushed to public ${repo}: the change holds private words or secrets (${uniq.join(", ")}). Remove them and push again.` : null
}

// node src/privacy.ts < text: exit 1 and list the hits (a pre-push hook pipes `git log -p` here).
if (import.meta.url === `file://${process.argv[1]}`) {
  const found = hits(readFileSync(0, "utf8"), patterns(ownerWords(homedir(), process.argv.slice(2))))
  if (found.length) {
    console.error(`private words found:\n${found.join("\n")}`)
    process.exit(1)
  }
}
