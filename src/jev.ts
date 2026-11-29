// Jev (TypeSafe System One): typed decisions in ~0.3 s for ~$0.0004, zero Claude tokens.
// Fetch-only, same rules as the Jev SDK's createJev: every decision has a fallback (the safer, costlier path),
// used on low confidence, timeout, HTTP error, bad answer or missing key. Nothing here throws.
// Key: JEV_API_KEY from the environment only, never logged. Never send private or financial text (projects can opt out with `jev: off`).

import { defaultSize, sizeGuide, sizeNames } from "./sizes.ts"
import type { DB } from "./db.ts"
import { netRun, repoArgsAsync } from "./lib.ts"
import { readSecrets } from "./notify.ts"
import { decide, RULES } from "./policy.ts"
import { candidates } from "./safety.ts"
import { config } from "./config.ts"
import { promptOnly, resolve, type Settings } from "./reviewer/settings.ts"

const URL = "https://api.typesafe.ai/v1/systemone"
const MODEL = "jev-1.13.0" // pinned: the confidence floor is tuned per version
const FLOOR = 0.95 // two apps saw wrong answers at 0.85-0.94 and none at 0.95
const TIMEOUT_MS = 8000

export type Q = { type: "choice"; question: string; options: string[]; fallback: string } | { type: "score"; question: string; levels: string[]; fallback: number }
/** `seen` = what Jev answered on the wire (answer and confidence), kept so a fallback can be traced and the floor tuned from data. Absent when Jev gave no answer. */
export type Answers<T extends Record<string, Q>> = { [K in keyof T]: { value: T[K]["fallback"]; fromJev: boolean; seen?: { answer?: unknown; confidence?: unknown } } }

/** Judge one wire answer. Pure: anything off, or under the floor (FLOOR unless given), is the fallback. */
export function judge(q: Q, a: Record<string, unknown> | undefined, floor = FLOOR): { value: string | number; fromJev: boolean } {
  const fb = { value: q.fallback, fromJev: false }
  if (!a || typeof a.confidence !== "number" || a.confidence < floor) return fb
  if (q.type === "choice") return typeof a.choice === "string" && q.options.includes(a.choice) ? { value: a.choice, fromJev: true } : fb
  return typeof a.score === "number" && a.score >= 0 && a.score <= q.levels.length - 1 ? { value: Math.round(a.score), fromJev: true } : fb
}

/** The Jev API key from the environment (then the secrets file), or undefined. Never logged. */
export const jevKey = () => (process.env.JEV_API_KEY ?? readSecrets().JEV_API_KEY)?.trim() || undefined

const withSeen = <R extends object>(j: R, a: Record<string, unknown> | undefined) => (a ? { ...j, seen: { answer: a.choice ?? a.score, confidence: a.confidence } } : j)

/** Several questions about one state in a single request. */
export async function ask<T extends Record<string, Q>>(state: string, questions: T, fetcher: typeof fetch = fetch, floor = FLOOR): Promise<Answers<T>> {
  const fallback = () => Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, { value: q.fallback, fromJev: false }])) as Answers<T>
  // env first (tests set it to "" to force the fallback), then ~/.config/dobby/secrets.env for the launchd jobs
  const key = jevKey()
  if (!key) return fallback()
  try {
    const wire = Object.fromEntries(
      Object.entries(questions).map(([k, q]) => [
        k,
        q.type === "choice"
          ? { type: "choice", instructions: q.question, criteria: Object.fromEntries(q.options.map((o) => [o, null])) }
          : { type: "score", instructions: q.question, criteria: q.levels },
      ]),
    )
    const res = await fetcher(URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: MODEL, state, questions: wire }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) return fallback()
    const answers = ((await res.json()) as { answers?: Record<string, Record<string, unknown>> }).answers ?? {}
    return Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, withSeen(judge(q, answers[k], floor), answers[k])])) as Answers<T>
  } catch {
    return fallback()
  }
}

/** Does a ticket report a bug in shipped code? Jev decides; on low confidence, an error or no key the answer is `fallback` (the keyword guess in src/misses.ts). */
export async function reportsBug(title: string, doneWhen: string, fallback: boolean, fetcher?: typeof fetch): Promise<{ bug: boolean; fromJev: boolean }> {
  const a = await ask(
    `Ticket: ${title}\nDone when: ${doneWhen}`,
    {
      bug: {
        type: "choice",
        question: "Does this ticket report a bug in code that already shipped (something broken, wrong or regressed), rather than new work or a refactor?",
        options: ["bug", "not-bug"],
        fallback: fallback ? "bug" : "not-bug",
      },
    },
    fetcher,
  )
  return { bug: a.bug.value === "bug", fromJev: a.bug.fromJev }
}

const DESTRUCTIVE = /\b(drop|delete|deleting|purge|wipe|truncate|migrat\w*|backfill)\b/i
/** Risk from the words alone, no network: a sensitive category or data deletion/migration is high, else medium. Never low: words can't prove a change harmless. */
export const riskFromWords = (title: string, doneWhen = ""): "medium" | "high" => {
  const text = `${title}\n${doneWhen}`
  return candidates({ text, title }).length || DESTRUCTIVE.test(text) ? "high" : "medium"
}

const RISK = ["low", "medium", "high"]

/**
 * Triage a new ticket: how big, how risky, and (goalOptions = labels of the active goals) which goal. Size falls back to the default size (sizes.ts); risk with no Jev answer comes from the
 * ticket's words (riskFromWords: high or medium, never low), reported as riskBy.
 * Risk high = touches auth, money, data deletion, migrations, deploys, or anything users see outside the app.
 */
export async function triage(title: string, doneWhen: string, givenSize?: string, fetcher?: typeof fetch, goalOptions: string[] = []) {
  const a = await ask(
    `Ticket: ${title}\nDone when: ${doneWhen}`,
    {
      size: { type: "choice", question: `How big is this coding task for one engineer? ${sizeGuide()}`, options: sizeNames(), fallback: givenSize ?? defaultSize() },
      risk: {
        type: "score",
        question: "How risky is this change if it has a bug? low = internal or cosmetic. medium = a user-facing feature. high = auth, money, deleting data, migrations, deploys, messages to people.",
        levels: RISK,
        fallback: 2,
      },
      ...(goalOptions.length
        ? {
            goal: {
              type: "choice" as const,
              question: "Which goal of the project does this ticket work toward? Pick the one it is a step of, or none when it fits no goal.",
              options: [...goalOptions, NO_GOAL],
              fallback: NO_GOAL,
            },
          }
        : {}),
    },
    fetcher,
  )
  const riskBy = a.risk.fromJev ? ("jev" as const) : ("words" as const)
  // sizeBy: given (the caller named it) | jev (Jev was sure) | default (Jev was not: the caller may size from signals, src/sizing.ts)
  const sizeBy = givenSize ? ("given" as const) : a.size.fromJev ? ("jev" as const) : ("default" as const)
  const g = (a as { goal?: { value: string; fromJev: boolean } }).goal
  return {
    size: givenSize ?? (a.size.value as string),
    sizeBy,
    goal: g?.fromJev ? g.value : null,
    risk: riskBy === "jev" ? RISK[a.risk.value as number] : riskFromWords(title, doneWhen),
    riskBy,
    fromJev: a.size.fromJev || a.risk.fromJev,
  }
}
/** Jev's answer when a ticket fits none of the goals offered. */
export const NO_GOAL = "none"
/** Which of the goals (as labels) a ticket works toward, by Jev alone: the label, NO_GOAL, or null when Jev is unsure (low confidence, error, no key). */
export async function jevGoal(title: string, doneWhen: string, labels: string[], fetcher?: typeof fetch): Promise<string | null> {
  if (!labels.length) return null
  const a = await ask(
    `Ticket: ${title}\nDone when: ${doneWhen}`,
    {
      goal: {
        type: "choice",
        question: "Which goal of the project does this ticket work toward? Pick the one it is a step of, or none when it fits no goal.",
        options: [...labels, NO_GOAL],
        fallback: NO_GOAL,
      },
    },
    fetcher,
  )
  return a.goal.fromJev ? a.goal.value : null
}

// Always big, whatever Jev says: a sensitive path (src/policy.ts, kind changed-path: schema, deploy config, secrets, auth,
// payments; markdown never counts) or a large diff.
/** True when this changed path is sensitive: big merge, Opus review. A prompt or doc file (review.promptOnlyPaths) is sensitive only by the tier-1 rules, not as an agent prompt; `set` = the repo's review settings (default: the global ones). */
export const sensitivePath = (path: string, set: Pick<Settings, "promptOnlyPaths"> = resolve(config().review)) =>
  promptOnly(set, path) ? opusPath(path) : decide("changed-path", path).action !== "allow"
/** Tier 1 (review.riskTiers): a sensitive path that still gets an Opus review: not the agent prompts, rules, guards and core files (rule agent-path), which stay big merges but get Sonnet. */
export const opusPath = (path: string) =>
  decide(
    "changed-path",
    path,
    RULES.filter((r) => r.id !== "agent-path"),
  ).action !== "allow"
const BIG_LINES = 400
const SMALL_LINES = 150
const SMALL_FILES = 8

/**
 * Is this merge big (sensitive: the strict Opus review)? Small merges get the normal review.
 * Jev sees only the title, file paths and line counts, never the diff. Fallback: big. The confidence floor is config jevMergeFloor (default FLOOR); a fallback's reason says what Jev answered.
 */
export async function mergeIsBig(title: string, files: { path: string; lines: number }[], useJev = true, fetcher?: typeof fetch) {
  const lines = files.reduce((n, f) => n + f.lines, 0)
  const hit = files.find((f) => sensitivePath(f.path))
  if (hit) return { big: true, why: `touches ${hit.path}` }
  if (lines > BIG_LINES) return { big: true, why: `${lines} lines changed` }
  // Clearly small needs no judge: Jev only decides the middle band (and has no key on the Mac yet).
  if (lines <= SMALL_LINES && files.length <= SMALL_FILES) return { big: false, why: `${files.length} files, ${lines} lines` }
  if (!useJev) return { big: true, why: "Jev off for this project" }
  const a = await ask(
    `Merge: ${title}\n${files.length} files, ${lines} lines:\n${files.map((f) => `${f.path} (${f.lines})`).join("\n")}`,
    {
      size: {
        type: "choice",
        question:
          "Should the owner review this merge before it goes live? big = new feature, changes how users' data is stored or shown across many screens, or anything hard to undo. small = a fix, copy, styling, tests, one screen.",
        options: ["small", "big"],
        fallback: "big",
      },
    },
    fetcher,
    config().jevMergeFloor,
  )
  const seen = a.size.seen
  const said = seen ? ` (Jev said ${String(seen.answer)}, confidence ${typeof seen.confidence === "number" ? seen.confidence : "?"})` : ""
  return { big: a.size.value === "big", why: a.size.fromJev ? `Jev: ${a.size.value}, ${lines} lines` : `Jev unsure: strict review${said}` }
}

const words = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 3),
  )
/** A ticket (any status: failed and stuck ones too) or an open PR that new work might repeat. */
export type Near = { id: number; title: string; pr?: boolean }
/** The match as the owner reads it: the title first, the number as a tag at the end. */
export const nearName = (n: Near) => `${n.title} · ${n.pr ? "PR " : ""}#${n.id}`
/** Live tickets (any status but declined or merged away) plus `prs` (open PRs) sharing at least 40% of their words with `title`: a cost gate so Jev is only asked about likely twins. */
export function nearTickets(db: DB, project: string, title: string, max = 6, prs: Near[] = []): Near[] {
  const a = words(title)
  if (!a.size) return []
  const rows = db.prepare("SELECT id, title FROM tickets WHERE project=? AND dup_of IS NULL AND status!='declined'").all(project) as Near[]
  return [...rows, ...prs]
    .map((r) => {
      const b = words(r.title)
      const both = [...a].filter((w) => b.has(w)).length
      return { ...r, sim: both / (a.size + b.size - both) }
    })
    .filter((r) => r.sim >= 0.4)
    .sort((x, y) => y.sim - x.sim)
    .slice(0, max)
}
/**
 * Is a new ticket the same piece of work as one of these near tickets or open PRs? Returns that one, or null.
 * Fallback none (file it): a twin costs one extra Checker pass, a wrongly dropped ticket costs the work. Titles only, no ticket bodies.
 */
export async function sameAs(title: string, near: Near[], fetcher?: typeof fetch): Promise<Near | null> {
  if (!near.length) return null
  const opts = near.map((n) => `${n.pr ? "PR " : ""}#${n.id} ${n.title.slice(0, 120)}`)
  const a = await ask(
    `New ticket: ${title.slice(0, 160)}`,
    {
      same: {
        type: "choice",
        question:
          "Is the new ticket the same piece of work as one of the listed existing tickets or open pull requests (it would change the same thing for the same reason)? Pick that one, or none if it is different work, even if it is in the same area.",
        options: [...opts, "none"],
        fallback: "none",
      },
    },
    fetcher,
  )
  return near[opts.indexOf(String(a.same.value))] ?? null
}
export const sameWork = async (title: string, near: Near[], fetcher?: typeof fetch) => (await sameAs(title, near, fetcher))?.id ?? null
/** Open PRs of a project (number and title), for the twin check. Fallback none: gh missing, offline or no remote = no PR candidates. */
export async function openPrs(p: { repo: string; upstream?: string }, run: typeof netRun = netRun): Promise<Near[]> {
  try {
    const o = await run("gh", ["pr", "list", ...(await repoArgsAsync(p.repo, p.upstream)), "--state", "open", "--limit", "100", "--json", "number,title"], p.repo)
    return o.ok ? (JSON.parse(o.out) as { number: number; title: string }[]).map((x) => ({ id: x.number, title: String(x.title), pr: true })) : []
  } catch {
    return []
  }
}
