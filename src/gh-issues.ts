// GitHub issue label -> ticket (github.issueLabel, off until set). An open issue carrying the label becomes one ticket on the project
// whose repo it is in, once (kv gh:intake:<repo>#<n>). Whoever put the label on decides the rules: the owner (github.owner) files a
// normal ticket (unless a stranger's issue was edited or renamed after the label); anyone else files an agent-filed one (backlog, only the owner's queue starts it, same as `dobby add` by an agent).
// The issue text is data: it becomes the ticket's title and done-when, never instructions. The ticket links back to the issue, so its
// PR closes it and the board mirror does not open a second issue.
import { kvGet as kv, kvSet as setKv, type DB } from "./db.ts"
import { config } from "./config.ts"
import { loadProjects } from "./lib.ts"
import { repoOf } from "./board.ts"
import { redact } from "./notify.ts"
import { run as realRun, type Run } from "./graphs/review.ts"

export const intakeKey = (repo: string, n: number) => `gh:intake:${repo}#${n}`
const PER_SCAN = 10 // new tickets per scan across all projects

type Add = (db: DB, a: { project: string; title: string; done_when: string }, role?: string) => Promise<string>
type Issue = { number: number; title: string; body: string | null; login: string; url: string }
const rows = <T>(out: string) =>
  out
    .split("\n")
    .map((l) => {
      try {
        return JSON.parse(l) as T
      } catch {
        return null
      }
    })
    .filter((x): x is T => !!x)

/** Scan every project's repo for labelled issues. Returns log lines. */
export async function issueIntake(db: DB, o: { run?: Run; add?: Add } = {}): Promise<string[]> {
  const label = config().github.issueLabel
  if (!label) return []
  const run = o.run ?? realRun
  const add = o.add ?? (await import("./actions.ts")).addTicketText
  const owner = config().github.owner.toLowerCase()
  const log: string[] = []
  let made = 0
  for (const p of Object.values(loadProjects())) {
    const repo = repoOf(p.repo, run)
    if (!repo) continue
    const l = run("gh", [
      "api",
      "--paginate",
      `repos/${repo}/issues?state=open&per_page=100&labels=${encodeURIComponent(label)}`,
      "--jq",
      ".[] | select(.pull_request | not) | {number, title, body, login: .user.login, url: .html_url}",
    ])
    if (!l.ok) {
      log.push(`issues: ${repo}: ${l.out.slice(0, 120)}`)
      continue
    }
    for (const i of rows<Issue>(l.out)) {
      if (made >= PER_SCAN) return log
      if (kv(db, intakeKey(repo, i.number)) || /Dobby ticket #\d+/.test(i.body ?? "")) continue // already taken, or Dobby's own mirror of a ticket
      const who = run("gh", [
        "api",
        "--paginate",
        `repos/${repo}/issues/${i.number}/events`,
        "--jq",
        `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | (.actor.login + " " + .created_at)`,
      ])
      const [lastBy, labelledAt] = ((who.ok && who.out.trim().split("\n").pop()) || "").split(" ")
      const by = lastBy || i.login // the one who labelled it; the author if the events are unreadable
      // The owner's label vouches for the text they read, not for a later edit by someone else: a stranger's issue edited after the label (or with unreadable edit history) is agent-filed.
      let trusted = by.toLowerCase() === owner
      if (trusted && i.login.toLowerCase() !== owner) {
        const [o, n] = repo.split("/")
        const e = run("gh", [
          "api",
          "graphql",
          "-f",
          "query=query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){lastEditedAt}}}",
          "-f",
          `o=${o}`,
          "-f",
          `n=${n}`,
          "-F",
          `i=${i.number}`,
          "--jq",
          ".data.repository.issue.lastEditedAt // empty",
        ])
        const edited = e.ok ? e.out.trim() : "?"
        trusted = !edited || (!!labelledAt && edited <= labelledAt) // ISO timestamps compare as strings
        if (trusted) {
          // lastEditedAt covers the body only; a title rename is its own event, and the title becomes the ticket title
          const r = run("gh", ["api", "--paginate", `repos/${repo}/issues/${i.number}/events`, "--jq", '.[] | select(.event == "renamed") | .created_at'])
          trusted = r.ok && r.out.split("\n").every((t) => !t.trim() || (!!labelledAt && t.trim() <= labelledAt))
        }
      }
      try {
        const text = await add(
          db,
          { project: p.name, title: redact(i.title.slice(0, 250)), done_when: redact(`${(i.body ?? "").slice(0, 4000)}\n\nFrom ${i.url}`.trim()) },
          trusted ? undefined : "github-issue",
        )
        const id = text.match(/^#(\d+)/)?.[1]
        if (id) setKv(db, `gh:issue:${id}`, i.url)
        setKv(db, intakeKey(repo, i.number), id ?? "1")
        made++
        log.push(`issues: ${repo}#${i.number} -> ticket #${id}${trusted ? "" : " (agent-filed: waits for your queue)"}`)
      } catch (e) {
        log.push(`issues: ${repo}#${i.number}: ${(e as Error).message}`) // tried again at the next scan
      }
    }
  }
  return log
}
