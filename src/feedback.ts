// `dobby feedback`: the user's bug report or idea becomes a scrubbed draft, shown whole, and is posted to GitHub only on a yes.
// The draft is built here with no AI call: the user's words, Dobby's version, OS and Node, and for a bug the doctor summary and the last error.
// Nothing is sent to Jev or any model. Every outside call is a `gh` argument array (never a shell line), with a timeout.
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir, platform, release } from "node:os"
import { basename } from "node:path"
import { config } from "./config.ts"
import { DATA, type DB } from "./db.ts"
import { apiKeyMode, loadProjects, ROOT, runAsync } from "./lib.ts"
import { clip, redact } from "./notify.ts"
import { paused } from "./pause.ts"
import { secretPatterns } from "./privacy.ts"

export type Kind = "bug" | "idea"
export type Draft = { kind: Kind; title: string; labels: string[]; repo: string; body: string; discussion: boolean }
export type Similar = { number: number; title: string; url: string }
/** What the module reaches outside itself. Tests replace these; `real` is the live one. */
export type Deps = {
  gh: (args: string[]) => Promise<{ ok: boolean; out: string }>
  doctor: (db: DB) => Promise<string>
}

/** The three settings, with their defaults (docs/manual/config.md). */
export const settings = () => {
  const f = config().feedback ?? {}
  return { repo: f.repo || "dapplelight/dobby", ideas: f.ideas ?? "issues", enabled: f.enabled !== false }
}

// ---- scrubbing ---------------------------------------------------------------------------------------------------------------

const NOT_NAMES = new Set(["dobby", "foreman"]) // the product's own names are not private
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** Project names, their repo folder names and the GitHub owner and accounts: whatever would say whose work this is. */
function privateNames(): string[] {
  const c = config()
  const names = [...Object.values(loadProjects()).flatMap((p) => [p.name, basename(p.repo)]), c.github.owner, ...c.github.accounts]
  return names
}

/** Words that leave this machine with the home path as `~`, emails as `<email>`, tokens and keys as `<token>`, repo and project names as `<repo>`. */
export function scrub(text: string, names = privateNames(), home = homedir()): string {
  let t = redact(text).replaceAll("[redacted]", "<token>")
  for (const p of secretPatterns) t = t.replace(new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : `${p.re.flags}g`), "<token>")
  t = t.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
  if (home.length > 1) t = t.split(home).join("~")
  t = t.replace(/(?:\/Users|\/home)\/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+/g, "~") // another account's home folder, or this one when it was spelled differently
  for (const n of [...new Set(names.filter((n) => n.length >= 3 && !NOT_NAMES.has(n.toLowerCase())))].sort((a, b) => b.length - a.length))
    t = t.replace(new RegExp(`(?<![A-Za-z0-9])${esc(n)}(?![A-Za-z0-9])`, "gi"), "<repo>")
  return t
}

// ---- the draft ---------------------------------------------------------------------------------------------------------------

const version = () => (JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as { version: string }).version
const lastError = (db: DB) => {
  const r = db.prepare("SELECT at, kind, reason FROM runs WHERE ok=0 AND reason IS NOT NULL AND reason!='' ORDER BY id DESC LIMIT 1").get() as { at: string; kind: string; reason: string } | undefined
  return r ? clip(`${r.at} ${r.kind}: ${r.reason}`, 300) : "none"
}

/** The dobby doctor summary line, from the same checks `dobby doctor` starts with (no model call, so no pipeline rows). */
async function doctorLine(db: DB): Promise<string> {
  const { basics } = await import("./checks.ts")
  const { doctorSummary } = await import("./doctor-summary.ts")
  return doctorSummary({
    base: await basics({ jobs: true, apiKeyMode: apiKeyMode() }),
    rows: [],
    projects: Object.values(loadProjects()),
    paused: { builders: !!paused(db, { kind: "builders" }), merges: !!paused(db, { kind: "merges" }) },
  })
}

export const real: Deps = { gh: (args) => runAsync("gh", args, { timeoutMs: 30_000 }).then((r) => ({ ok: r.ok, out: r.out })), doctor: doctorLine }

export async function buildDraft(db: DB, kind: Kind, text: string, d: Deps = real): Promise<Draft> {
  const s = settings(),
    words = scrub(text.trim())
  const facts = [`Dobby ${version()}`, `OS: ${platform()} ${release()}`, `Node: ${process.version}`]
  if (kind === "bug")
    facts.push(
      `Doctor: ${scrub(await Promise.race([d.doctor(db), new Promise<string>((_, no) => setTimeout(no, 20_000).unref())]).catch(() => "could not run"))}`,
      `Last error: ${scrub(lastError(db))}`,
    )
  const discussion = kind === "idea" && s.ideas === "discussions"
  return { kind, repo: s.repo, discussion, labels: discussion ? [] : [kind === "bug" ? "bug" : "enhancement"], title: clip(words.split("\n")[0], 80), body: `${words}\n\n${facts.join("\n")}` }
}

export const draftText = (x: Draft) => `Draft (scrubbed, nothing sent yet):\nTitle: ${x.title}\nLabels: ${x.labels.join(", ") || "none"}\nRepo: ${x.repo}\n\n${x.body}`

// ---- posting -----------------------------------------------------------------------------------------------------------------

const wordsOf = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]+/g) ?? [])
/** Titles that share at least half their words (Jaccard) count as the same report. */
const alike = (a: string, b: string) => {
  const x = wordsOf(a),
    y = wordsOf(b),
    both = [...x].filter((w) => y.has(w)).length
  return both > 0 && both / (x.size + y.size - both) >= 0.5
}
/** An open issue on the repo whose title is like the draft's, if there is one. Ideas that go to Discussions are not checked. */
export async function similar(x: Draft, d: Deps = real): Promise<Similar | null> {
  if (x.discussion) return null
  const r = await d.gh(["issue", "list", "--repo", x.repo, "--state", "open", "--search", `${x.title} in:title`, "--json", "number,title,url", "--limit", "10"])
  if (!r.ok) return null
  try {
    return (JSON.parse(r.out) as Similar[]).find((i) => alike(i.title, x.title)) ?? null
  } catch {
    return null
  }
}

const NO_GH = "gh is not signed in (or cannot post here). Open this link to post it yourself:"
const urlIn = (out: string) => out.match(/https:\/\/\S+/)?.[0]
/** Opens GitHub's own form with the draft filled in. ponytail: the body is cut to keep the link under ~7000 characters (browsers and GitHub refuse longer ones). */
export function prefilledLink(x: Draft): string {
  const q = (body: string) => `title=${encodeURIComponent(x.title)}&body=${encodeURIComponent(body)}`
  let body = x.body
  while (q(body).length > 6500 && body.length > 100) body = `${body.slice(0, Math.floor(body.length * 0.8))}…`
  return x.discussion ? `https://github.com/${x.repo}/discussions/new?category=ideas&${q(body)}` : `https://github.com/${x.repo}/issues/new?labels=${x.labels.join(",")}&${q(body)}`
}

type Sent = { url: string | null; link?: string; text: string }
/** Best effort: a log that cannot be written must not hide a post that already went out (the user would post it again). Returns a note to add to the answer. */
function log(x: Draft, url: string | null, plus = false): string {
  try {
    mkdirSync(DATA, { recursive: true })
    appendFileSync(`${DATA}/feedback.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), kind: x.kind, title: x.title, repo: x.repo, url, ...(plus ? { plusOne: true } : {}) })}\n`)
    return ""
  } catch {
    return "\n(Dobby could not write its feedback log, so dobby feedback --list will not show this one.)"
  }
}
const gql = async (d: Deps, query: string, vars: Record<string, string>) => {
  const r = await d.gh(["api", "graphql", "-f", `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => ["-f", `${k}=${v}`])])
  if (!r.ok) throw new Error(r.out)
  return JSON.parse(r.out).data
}
async function createDiscussion(x: Draft, d: Deps): Promise<string | undefined> {
  const [o, n] = x.repo.split("/")
  const repo = (await gql(d, "query($o:String!,$n:String!){repository(owner:$o,name:$n){id discussionCategories(first:25){nodes{id name}}}}", { o, n })).repository
  const cats = repo.discussionCategories.nodes as { id: string; name: string }[]
  const cat = cats.find((c) => /idea/i.test(c.name)) ?? cats[0]
  if (!cat) return undefined
  const made = await gql(d, "mutation($r:ID!,$c:ID!,$t:String!,$b:String!){createDiscussion(input:{repositoryId:$r,categoryId:$c,title:$t,body:$b}){discussion{url}}}", {
    r: repo.id,
    c: cat.id,
    t: x.title,
    b: x.body,
  })
  return made.createDiscussion.discussion.url
}

/** Post the draft (issue, or Discussion for ideas when feedback.ideas is discussions). Any failure is the prefilled link instead, never an error. */
export async function post(x: Draft, d: Deps = real): Promise<Sent> {
  let url: string | undefined
  try {
    if (x.discussion) url = await createDiscussion(x, d)
    else {
      const r = await d.gh(["issue", "create", "--repo", x.repo, "--title", x.title, "--body", x.body, ...x.labels.flatMap((l) => ["--label", l])])
      if (r.ok && !urlIn(r.out)) return { url: null, text: `Posted, but gh printed no link. Check ${x.repo} before sending it again.${log(x, null)}` } // it went out: never offer the link, that would post it twice
      url = r.ok ? urlIn(r.out) : undefined
    }
  } catch {
    url = undefined
  }
  if (url) return { url, text: `Posted: ${url}${log(x, url)}` }
  const link = prefilledLink(x)
  return { url: null, link, text: `${NO_GH}\n${link}${log(x, null)}` }
}

/** A +1 comment on an issue that is already open. Failing, it shows the issue's link so the user can comment themselves. */
export async function plusOne(x: Draft, i: Similar, d: Deps = real): Promise<Sent> {
  const r = await d.gh(["issue", "comment", String(i.number), "--repo", x.repo, "--body", "+1"])
  const url = r.ok ? urlIn(r.out) : undefined
  if (r.ok && !url) return { url: null, text: `Added +1, but gh printed no link. Check #${i.number} on ${x.repo}.${log({ ...x, title: i.title }, null, true)}` }
  if (url) return { url, text: `Added +1: ${url}${log({ ...x, title: i.title }, url, true)}` }
  return { url: null, link: i.url, text: `${NO_GH}\n${i.url}${log({ ...x, title: i.title }, null, true)}` }
}

// ---- the list ----------------------------------------------------------------------------------------------------------------

/** One line per item sent, newest first. */
export function listText(): string {
  const f = `${DATA}/feedback.jsonl`
  const rows = existsSync(f)
    ? readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as { at: string; kind: Kind; title: string; url: string | null }]
          } catch {
            return []
          }
        })
    : []
  return rows.length
    ? rows
        .reverse()
        .map((r) => `${r.at.slice(0, 10)}  ${r.kind}  ${clip(r.title, 60)}  ${r.url ?? "link shown"}`)
        .join("\n")
    : "No feedback sent yet."
}

// ---- the terminal command ----------------------------------------------------------------------------------------------------

export type Io = { tty: boolean; ask: (question: string) => Promise<string>; out: (line: string) => void }
export const USAGE = 'Usage: dobby feedback "what happened or what you want" [--bug|--idea]'

/** `dobby feedback [text] [--bug|--idea] [--yes] [--list]`. Returns the exit code. Nothing is posted unless the user answers y (or passes --yes). */
export async function feedbackCli(db: DB, a: string[], io: Io, d: Deps = real): Promise<number> {
  if (a.includes("--list")) return (io.out(listText()), 0)
  if (!settings().enabled) return (io.out("Feedback is off (feedback.enabled). Nothing sent."), 0)
  const text = a
    .filter((w) => !["--bug", "--idea", "--yes"].includes(w))
    .join(" ")
    .trim()
  if (!text) return (io.out(USAGE), 1)
  const draft = await buildDraft(db, a.includes("--bug") ? "bug" : "idea", text, d)
  io.out(draftText(draft))
  const yes = a.includes("--yes")
  if (!yes && !io.tty) return (io.out("\nNothing sent. Run again with --yes to post."), 0)
  io.out("\nChecking open issues…")
  const dup = await similar(draft, d)
  if (dup && (yes || !/^n/i.test(await io.ask(`Similar open issue: #${dup.number} "${dup.title}". Add a +1 comment there instead? [Y/n] `)))) return (io.out((await plusOne(draft, dup, d)).text), 0)
  if (!yes && !/^y/i.test(await io.ask(`Post this to ${draft.repo}? [y/N] `))) return (io.out("Nothing sent."), 0)
  return (io.out((await post(draft, d)).text), 0)
}

// ---- the owner's tap on an inbox card ----------------------------------------------------------------------------------------

/** Keep the draft the owner is shown under a key the inbox button carries: what they read is what a tap posts. */
export const draftKey = (x: Draft) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 12)
export const stashDraft = (db: DB, x: Draft) => void db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`feedback:${draftKey(x)}`, JSON.stringify(x))
/** The owner's tap on 📮 Post: the stored draft, posted once. */
export async function applyFeedbackTap(db: DB, key: string, d: Deps = real): Promise<string> {
  const row = db.prepare("SELECT v FROM kv WHERE k=?").get(`feedback:${key}`) as { v: string } | undefined
  if (!row) return "That feedback was already posted or is gone."
  db.prepare("DELETE FROM kv WHERE k=?").run(`feedback:${key}`)
  return (await post(JSON.parse(row.v) as Draft, d)).text
}
