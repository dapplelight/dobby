// Plain words for what the owner reads in the status board, the inbox and the ticket view: cut at a word, and name a raw failure by its cause.
// No AI, no I/O. One place, so every view says the same thing about the same failure.

/** `t` cut to about `max` characters at a word boundary, "…" when cut. Never mid-word: a first word longer than `max` stays whole. */
export function wordClip(t: string, max: number): string {
  const s = t.replace(/\s+/g, " ").trim()
  if (s.length <= max) return s
  const at = s.lastIndexOf(" ", max)
  const next = s.indexOf(" ", max)
  const end = at > 0 ? at : next === -1 ? s.length : next
  if (end >= s.length) return s
  return `${s.slice(0, end).replace(/[\s,;:.\-–(]+$/, "")}…`
}

/**
 * A known cause of a stuck ticket, in plain words. `what` is line 2 of an item card; `btn` and `cli` are line 3 (a card with buttons, or a terminal;
 * {id} is the ticket id); `many(n)` is line 2 for a group of n tickets that share the cause; `all` is line 3 for the group.
 */
export type Cause = { key: string; text: string; built: boolean; what: string; btn: string; cli: string; many: (n: number) => string; all: string }

/** A raw failure note named by its cause, with what to do; null when no known cause matches (the caller keeps the note's own first words). Same cause, same `key`. */
export function humanCause(note: string): Cause | null {
  const noVerify = note.match(/no test command for ([\w.-]+)/i)
  if (noVerify) {
    const p = noVerify[1],
      file = `Add a test command in projects/${p}.md`
    return {
      key: `verify:${p}`,
      text: `${p} has no test command`,
      built: false,
      what: `Not started: ${p} has no test command, so Dobby can't check the work.`,
      btn: `${file}, then tap Retry.`,
      cli: `${file}, then run: dobby retry {id}`,
      many: (n) => `${n} ${p} tasks can't start: the project has no test command.`,
      all: `${file}. Then retry each ticket below.`,
    }
  }
  if (
    /could not resolve host|connection reset|ECONNRESET|ETIMEDOUT|i\/o timeout|TLS handshake|tls:|network is unreachable|no route to host|connection refused|\bread tcp\b|\bdial tcp\b|unexpected EOF|name resolution/i.test(
      note,
    )
  )
    return {
      key: "network",
      text: "GitHub couldn't be reached",
      built: true,
      what: "Not published: GitHub dropped the connection.",
      btn: "Tap Retry to publish it.",
      cli: "To publish it, run: dobby retry {id}",
      many: (n) => `${n} finished tickets are not published: GitHub dropped the connection.`,
      all: "Once you're online, retry each ticket below to publish it.",
    }
  if (/checks? (?:are |is )?still running after \d+ ?(?:min|m)\b/i.test(note))
    return {
      key: "checks-hang",
      text: "checks never finished",
      built: true,
      what: "Not merged: the checks on its PR never finished (is the self-hosted runner up?).",
      btn: "Make sure the runner is up, then tap Retry to run the checks again.",
      cli: "Make sure the runner is up, then run: dobby retry {id}",
      many: (n) => `${n} PRs are not merged: their checks never finished (is the self-hosted runner up?).`,
      all: "Make sure the runner is up, then retry each ticket below.",
    }
  if (/check failed: test\b/i.test(note))
    return {
      key: "tests-failed",
      text: "tests failed on the PR",
      built: true,
      what: "Not merged: its tests failed.",
      btn: "Tap Retry and Dobby will fix the tests and try again.",
      cli: "To have Dobby fix the tests and try again, run: dobby retry {id}",
      many: (n) => `${n} PRs are not merged: their tests failed.`,
      all: "Retry each ticket below and Dobby will fix the tests and try again.",
    }
  return null
}

export type Mode = "button" | "cli"
/** Line 3 for a known cause: the button form, or the terminal command. */
const fixLine = (c: Cause, mode: Mode, id?: number | null) => (mode === "cli" ? c.cli : c.btn).replace("{id}", String(id ?? "<id>"))

/** What the work is, for line 1: the ticket's title cut at a word, then a small tag "(Dobby, ticket 2623)". The id never stands alone. */
/** First letter small, so a sentence reads on after "Next:". */
export const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

export const workTag = (title: string, project: string, id: number | null | undefined, max = 80) =>
  `${wordClip(title, max) || "Untitled ticket"}${id ? ` (${project}, ticket ${id})` : ` (${project})`}`

/**
 * One item that needs the owner: the work, then indented what happened and the one action.
 *   Retry shipping on network error (Dobby, ticket 2623)
 *     Done: the work is built and tested.
 *     Not published: GitHub dropped the connection.
 *     Next: run dobby retry 2623 to publish it.
 */
export function itemCard(o: { title: string; project: string; id: number | null; built?: boolean; what: string; next: string }): string[] {
  return [workTag(o.title, o.project, o.id), ...(o.built ? ["  Done: the work is built and tested."] : []), `  ${o.what}`, `  Next: ${lower(o.next)}`]
}

/** A stuck or failed ticket as a three-line item: a known cause in plain words, else the note's first words. */
export function stuckItem(t: { title: string; project: string; id: number | null }, note: string, mode: Mode): string[] {
  const c = humanCause(note),
    id = t.id
  if (c) return itemCard({ ...t, built: c.built, what: c.what, next: fixLine(c, mode, id) })
  if (/needs (an )?answer|asks? the owner/i.test(note)) {
    // a question for the owner, not a failure
    const q = wordClip(
      note
        .replace(/^BLOCKED:\s*/i, "")
        .replace(/^needs (an )?answer( from the owner)?:?\s*/i, "")
        .replace(/^needs you:\s*/i, ""),
      110,
    )
    return itemCard({
      ...t,
      what: `Dobby is waiting for your answer: ${q || "it has a question for you"}`,
      next: mode === "cli" ? `Reply with: dobby answer ${id ?? "<id>"} <your answer>` : "Tap Answer and type your reply.",
    })
  }
  const why =
    wordClip(
      note
        .replace(/^BLOCKED:\s*/i, "")
        .replace(/^needs you:\s*/i, "")
        .replace(/https?:\/\/\S+/g, "")
        .replace(/\*\*|`/g, ""),
      110,
    ) || "no reason was recorded"
  return itemCard({
    ...t,
    what: `Not finished: ${why}`,
    next: mode === "cli" ? `Run dobby retry ${id ?? "<id>"} to try again, or dobby decline ${id ?? "<id>"} to drop it.` : "Tap Retry to try again, or Decline to drop it.",
  })
}

/** A pipeline step line in everyday words (verify -> tests, scan -> secret scan, check -> self-check, size -> review level); raw network errors become their cause. */
export function plainStep(line: string): string {
  const c = humanCause(line)
  if (c && !/^\s*(verify|scan|check|size)\b/.test(line.trim().replace(/^[^a-z]*/i, ""))) return c.what
  return line
    .replace(/\bverify: pass \(only failures already on base\)/g, "tests: passed (failures already on main ignored)")
    .replace(/\bverify: pass\b/g, "tests: passed")
    .replace(/\bverify: fail(ed)?\b/g, "tests: failed")
    .replace(/\bscan \([\w-]+\): clean\b/g, "secret scan: clean")
    .replace(/\bscan \([\w-]+\): /g, "secret scan: ")
    .replace(/\bcheck \([\w-]+\): pass\b/g, "self-check: passed")
    .replace(/\bcheck \([\w-]+\): fail(ed)?\b/g, "self-check: failed")
    .replace(/\bsize: sensitive, strict review(?: \(([^)]*)\))?/g, (_m, f) => `extra-careful review (touches ${f || "sensitive files"})`)
}

/** Line 1-3 at the top of the ticket view: the work, what state it is in, the one action. */
export function showTop(t: { id: number; title: string; project: string; status: string; note: string | null }): string[] {
  const id = t.id,
    card = (state: string, next = "nothing to do.") => [workTag(t.title, t.project, id), `  ${state}`, `  Next: ${next}`]
  const pr = t.note?.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/)?.[0]
  if (t.status === "shipped") return card(`Shipped.${pr ? ` ${pr}` : ""}`)
  if (t.status === "running") return card("Building now.", "nothing to do; it finishes by itself.")
  if (t.status === "ready") return card("Queued: it waits for a free builder.", "nothing to do; it starts by itself.")
  if (t.status === "backlog") return card("In the backlog: not started.", `run dobby queue ${id} to start it.`)
  if (t.status === "declined") return card("Declined.")
  if (t.status === "approval")
    return itemCard({
      title: t.title,
      project: t.project,
      id,
      built: true,
      what: "Not merged yet: it waits for your OK.",
      next: `Run dobby merge ${id} to land it, or dobby decline ${id} to drop it.`,
    })
  if (t.status === "failed" || t.status === "fixing") return stuckItem(t, t.note ?? "", "cli")
  return card(`State: ${t.status}.`)
}

/** "Title (project, ticket 12)": the title first, the id a small tag after it. */
export const ticketRef = (title: string, project: string, id: number | string) => `${wordClip(title, 70) || "A ticket"} (${project}, ticket ${id})`
/** "PR title (repo PR 12)": same for a pull request. */
export const prRef = (title: string | null | undefined, repo: string, pr: number | string) => `${wordClip(title ?? "", 70) || "A pull request"} (${repo.split("/").pop()} PR ${pr})`

const flat = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
/** The Tester's note as a "Not done / risks" line, or "" when it only repeats the builder's summary. */
export function testerNote(summary: string, reason: string | undefined): string {
  const r = flat(reason ?? ""),
    s = flat(summary)
  return !r || s.includes(r) || r.includes(s) ? "" : `Not done / risks\n${(reason ?? "").trim()}\n\n`
}
/** The one plain footer of a PR description. */
export const prFooter = (title: string, id: number, tests: string) => `Built by Dobby for: ${wordClip(title, 90)} (ticket ${id}). Tests: ${tests}. Review: Dobby reviews it next.`

/** Edit distance (small strings: command names). */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

/** The known word closest to `word` (within 2 edits, or a prefix), else null. */
function closest(word: string, known: string[]): string | null {
  let best: string | null = null,
    bd = 3
  for (const k of known) {
    const x = k.startsWith(word) || word.startsWith(k) ? 1 : distance(word, k)
    if (x < bd) {
      bd = x
      best = k
    }
  }
  return best
}

/** MCP view and action names that are not CLI commands, and the CLI form of each. */
const CLI_FORM: Record<string, string> = {
  pauses: "dobby pause status",
  job: "dobby show <id>",
  "take-over": "dobby takeover <id>",
  "allow-round": "dobby allowround <id>",
  "budget-more": "dobby budgetmore <id>",
  "split-rest": "dobby splitrest <id>",
  "apply-finding": "dobby applyfinding <id>",
  "dismiss-finding": "dobby dismissfinding <id>",
  "idea-ticket": "dobby ideaticket <id>",
  "idea-drop": "dobby ideadrop <id>",
}

/** The error line for a command word that does not exist: the CLI form of an MCP name, else the closest command. */
export function unknownCommand(cmd: string, known: string[]): string {
  const cli = CLI_FORM[cmd],
    near = cli
      ? null
      : closest(
          cmd,
          known.filter((k) => /^[a-z]/.test(k)),
        )
  return `Unknown command: ${cmd}. ${cli ? `To do that in a terminal, run: ${cli}.` : near ? `Did you mean: dobby ${near}?` : ""} Run dobby help to see every command.`.replace(/ {2,}/g, " ")
}

/** Commands whose first word is a ticket id (or a finding or idea id). */
const ID_FIRST = new Set([
  "show",
  "cost",
  "approve",
  "decline",
  "cancel",
  "merge",
  "answer",
  "hint",
  "edit",
  "retry",
  "done",
  "takeover",
  "allowround",
  "budgetmore",
  "splitrest",
  "queue",
  "unqueue",
  "unpark",
  "run",
  "applyfinding",
  "dismissfinding",
  "findingrule",
  "ideaticket",
  "ideadrop",
  "reorder",
  "depend",
  "size",
])
const FINDING = ["applyfinding", "dismissfinding", "findingrule"],
  IDEA = ["ideaticket", "ideadrop"]

/** The one answer for a missing or non-numeric id, for every command that takes one (a leading # is fine and is stripped from args[0]). null when the id is fine or the command takes none. */
export function missingId(cmd: string, args: string[]): string | null {
  if (!ID_FIRST.has(cmd)) return null
  const raw = args[0]
  if (raw !== undefined && /^#?[1-9]\d*$/.test(raw)) {
    args[0] = raw.replace("#", "")
    return null
  }
  const what = FINDING.includes(cmd) ? "finding" : IDEA.includes(cmd) ? "idea" : "ticket"
  const find = what === "finding" ? "dobby show <ticket number> lists its findings" : what === "idea" ? "dobby ideas" : "dobby list"
  const first = raw === undefined ? `No ${what} number given.` : `"${raw}" is not a ${what} number.`
  return `${first}\nNext: run ${find.startsWith("dobby show") ? find : `${find} to find it`}, then: dobby ${cmd} 12`
}
