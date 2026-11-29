// Sort a builder's BLOCKED answer before it reaches the owner (config blockedRouting, default true). Jev picks one kind from the text; each kind then
// needs the facts to act on (the package name, the right project, the open ticket, the file paths), read from the text by plain rules here.
// Anything unsure (Jev low confidence or unreachable, a fact that cannot be read, a repeat) is null: the owner card as before. Nothing here throws.
import type { DB } from "./db.ts"
import { config } from "./config.ts"
import { ask } from "./jev.ts"
import { depsOf, setDeps, setTicket } from "./lib.ts"
import { chatTitle } from "./chat/messages.ts"
import { clip } from "./notify.ts"
import { ticketRef } from "./plain-words.ts"

const BLOCKED_KINDS = ["needs_owner", "missing_package", "wrong_project", "needs_other_work", "file_outside_repo"] as const
type BlockedKind = (typeof BLOCKED_KINDS)[number]
export type BlockedRoute =
  | { kind: "missing_package"; pkg: string }
  | { kind: "wrong_project"; project: string }
  | { kind: "needs_other_work"; match?: { id: number; title: string }; reason: string }
  | { kind: "file_outside_repo"; paths: string[] }

const body = (text: string) =>
  text
    .replace(/^\W*BLOCKED:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()

/** Jev sorts the BLOCKED text (title and the text only). Fallback needs_owner. Send nothing when the project opted out of Jev. */
async function sortBlocked(title: string, blocked: string, useJev = true, fetcher?: typeof fetch): Promise<BlockedKind> {
  if (!useJev) return "needs_owner"
  const a = await ask(
    `Ticket: ${clip(title, 160)}\nThe engineer's BLOCKED answer: ${clip(body(blocked), 800)}`,
    {
      kind: {
        type: "choice",
        fallback: "needs_owner",
        options: [...BLOCKED_KINDS],
        question:
          "Why is the engineer blocked? missing_package = a package or dependency is not installed and can be added to package.json. wrong_project = the ticket belongs in a different project or repository. needs_other_work = it needs another ticket or piece of work to be finished first. file_outside_repo = it needs files that sit outside the repository. needs_owner = anything else: a decision, access, a secret, an unclear ticket.",
      },
    },
    fetcher,
  )
  return a.kind.value as BlockedKind
}

const STOP = new Set([
  "is",
  "to",
  "that",
  "from",
  "manager",
  "json",
  "lock",
  "the",
  "a",
  "an",
  "for",
  "which",
  "it",
  "in",
  "not",
  "missing",
  "install",
  "installed",
  "and",
  "or",
  "of",
  "on",
  "because",
  "fails",
  "failed",
  "failing",
  "fail",
  "error",
  "errors",
  "was",
  "were",
  "cannot",
  "can't",
  "cant",
  "won't",
  "wont",
  "inside",
  "here",
  "there",
  "again",
  "first",
  "now",
  "but",
  "so",
  "with",
  "when",
  "as",
  "since",
  "if",
  "this",
  "then",
  "until",
  "without",
  "no",
  "needs",
  "need",
  "needed",
  "requires",
  "required",
  "has",
  "have",
  "had",
  "did",
  "does",
  "do",
  "just",
  "also",
  "still",
  "is",
  "are",
  "be",
  "by",
  "at",
  "my",
  "your",
  "our",
  "its",
  "their",
  "these",
  "those",
  "command",
  "commands",
  "step",
  "sandbox",
  "network",
  "offline",
  "access",
  "run",
  "running",
  "script",
  "scripts",
  "dependencies",
  "packages",
  "modules",
  "libraries",
])
const NPM = /^(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/
/** The npm package a BLOCKED text asks for: `npm install x`, a quoted name beside "package/module/dependency", or the word after them. undefined when it cannot tell. */
export function packageOf(text: string): string | undefined {
  const t = body(text)
  const ok = (s?: string) => {
    const n = s?.replace(/[.,;:)]+$/, "").replace(/@(?:latest|\d[\w.-]*)$/, "")
    return n && NPM.test(n) && !STOP.has(n.toLowerCase()) && !/\.(?:json|ts|js|md)$/.test(n) ? n.toLowerCase() : undefined
  }
  return (
    ok(t.match(/\bnpm\s+(?:install|i|add)\s+(?:-\S+\s+)*([^\s`",;]+)/i)?.[1]) ??
    ok(t.match(/[`'"“]([^`'"”\s]+)[`'"”]\s+(?:package|module|dependency|library)\b/i)?.[1]) ??
    ok(t.match(/\b(?:package|module|dependency|library)\s+[`'"“]([^`'"”\s]+)[`'"”]/i)?.[1]) ??
    ok(t.match(/\b(?:package|dependency|library)\s+([a-z0-9@~][\w.~/-]*)/i)?.[1])
  )
}

/** The one other project named in the text, or undefined (none or several: not sure enough to move the ticket). */
function otherProject(text: string, projects: string[], self: string): string | undefined {
  const hit = projects.filter((n) => n !== self && new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(text))
  return hit.length === 1 ? hit[0] : undefined
}

/** Paths in the text that start outside the repo: `/abs/path`, `~/x`, `../x`. URLs and bare slashes are not paths. Each once, in order. */
function outsidePaths(text: string): string[] {
  const found = body(text)
    .split(/[\s`'"“”(),;]+/)
    .map((w) => w.replace(/[.:!?]+$/, ""))
    .filter((w) => /^(?:~|\.\.)\/[\w.@+~-]/.test(w) || /^\/(?!\/)[\w.@+~-]+(?:\/[\w.@+~-]+|\.\w+)/.test(w))
  return [...new Set(found)]
}

/** Open tickets of the project this one could wait for: ready, backlog or running, not itself, and not already waiting on it. */
function openWork(db: DB, t: { id: number; project: string }) {
  return (
    db.prepare("SELECT id, title FROM tickets WHERE project=? AND id!=? AND dup_of IS NULL AND status IN ('ready','backlog','running') ORDER BY id DESC LIMIT 12").all(t.project, t.id) as {
      id: number
      title: string
    }[]
  ).filter((o) => !db.prepare("SELECT 1 FROM ticket_edges WHERE ticket=? AND parent=?").get(o.id, t.id))
}

/** The open ticket in the same project that the blocked work waits for: a #id in the text, else Jev picks one by title. undefined = none. */
export async function matchOpenWork(db: DB, t: { id: number; project: string }, blocked: string, fetcher?: typeof fetch): Promise<{ id: number; title: string } | undefined> {
  const open = openWork(db, t)
  if (!open.length) return undefined
  const ref = [...body(blocked).matchAll(/#(\d+)/g)]
    .map((m) => Number(m[1]))
    .map((id) => open.find((o) => o.id === id))
    .find(Boolean)
  if (ref) return ref
  const opts = open.map((o) => `#${o.id} ${clip(o.title, 100)}`)
  const a = await ask(
    `The engineer's BLOCKED answer: ${clip(body(blocked), 600)}`,
    {
      work: {
        type: "choice",
        fallback: "none",
        options: [...opts, "none"],
        question: "The engineer needs other work finished first. Is that work one of these open tickets? Pick that one, or none when it is not clearly one of them.",
      },
    },
    fetcher,
  )
  return open[opts.indexOf(String(a.work.value))]
}

const pkgKey = (id: number) => `blocked-pkg:${id}`
/** The packages this ticket was already sent back to add (empty = none). */
export const packagesSent = (db: DB, id: number): string[] => {
  try {
    return JSON.parse((db.prepare("SELECT v FROM kv WHERE k=?").get(pkgKey(id)) as { v: string } | undefined)?.v ?? "[]")
  } catch {
    return []
  }
}

/**
 * Where a BLOCKED answer goes, or null for the owner card (needs_owner, low confidence, a fact that cannot be read, a fix-round ticket, a second ask for the same package,
 * or `canSendBack` false: no build left for a package round trip). A missing_package route is recorded here so the second one for the same package is not routed.
 */
export async function routeBlocked(
  db: DB,
  t: { id: number; project: string; title: string; onto?: string | null },
  blocked: string,
  o: { useJev?: boolean; projects: string[]; canSendBack?: boolean; fetcher?: typeof fetch },
): Promise<BlockedRoute | null> {
  if (t.onto || config().blockedRouting === false) return null // blockedRouting off, or a fix round (it belongs to its PR): the owner decides
  const kind = await sortBlocked(t.title, blocked, o.useJev, o.fetcher)
  if (kind === "missing_package") {
    const pkg = packageOf(blocked),
      sent = packagesSent(db, t.id)
    if (!pkg || sent.includes(pkg) || o.canSendBack === false) return null
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(pkgKey(t.id), JSON.stringify([...sent, pkg]))
    return { kind, pkg }
  }
  if (kind === "wrong_project") {
    const project = otherProject(blocked, o.projects, t.project)
    return project ? { kind, project } : null
  }
  if (kind === "needs_other_work") return { kind, match: await matchOpenWork(db, t, blocked, o.fetcher), reason: clip(body(blocked), 160) }
  if (kind === "file_outside_repo") {
    const paths = outsidePaths(blocked)
    return paths.length ? { kind, paths } : null
  }
  return null
}

/** The note for the builder sent back to add a package (roles/builder.md rule 8). */
export const packageBack = (pkg: string) =>
  `You stopped because ${pkg} is missing. Add ${pkg} to package.json with an exact version and commit; Dobby installs it on the host before the tests. Then carry on with the ticket.`

/**
 * Act on a route that needs no build: the thread post and status line (via `say`) and the ticket's state. missing_package only posts (the graph sends the builder back);
 * file_outside_repo is not handled here (the owner card, messages.outsideFilesCard). A note never starts with "BLOCKED:" or "needs you:" (the dashboard reads those as questions).
 */
export async function applyRoute(
  db: DB,
  t: { id: number; project: string },
  route: Exclude<BlockedRoute, { kind: "file_outside_repo" }>,
  say: (text: string, status: string) => Promise<unknown>,
): Promise<void> {
  if (route.kind === "missing_package")
    return void (await say(`📦 The Engineer needs the package ${route.pkg}. It is adding it to package.json and Dobby installs it. Nothing for you to do.`, `Building: adding ${route.pkg}`))
  if (route.kind === "wrong_project") {
    const text = `Back in the backlog: this belongs in ${route.project}, not here.`
    setTicket(db, t.id, { status: "backlog", note: text })
    return void (await say(`↩️ ${text}`, "In backlog"))
  }
  if (route.match) {
    const m = route.match
    setDeps(db, t.id, [...depsOf(db, t.id), m.id])
    setTicket(db, t.id, { status: "ready", note: `Waits for #${m.id} ${clip(m.title, 60)}; it starts when that ships.` })
    return void (await say(`Waiting for ${ticketRef(chatTitle(t.project, m.title), t.project, m.id)} to ship first. It starts on its own after that.`, `Waiting on #${m.id}`))
  }
  const text = `Back in the backlog: it needs other work done first (${route.reason.replace(/[.\s]+$/, "")}). Queue it again once that is done.`
  setTicket(db, t.id, { status: "backlog", note: text.slice(0, 1000) })
  await say(`↩️ ${text}`, "In backlog")
}
