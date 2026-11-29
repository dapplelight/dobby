// What a ticket page offers and how its steps read. Pure: no DOM, no React.
import type { InboxRow } from "../../src/api-schema.ts"

export type TicketAction = "merge" | "decline" | "retry" | "answer" | "takeOver" | "allowRound" | "queue" | "unqueue" | "done" | "pause" | "resume" | "budgetMore" | "splitRest"

/** The actions for a ticket in this status, primary first. An inbox row, when there is one, knows best (an answer, an extra fix round). */
export function ticketActions(status: string, row?: InboxRow, ticketPaused = false): TicketAction[] {
  // an over-budget row (Split the rest offered) gets only its own four: a plain Queue would start a fresh budget, not 50% more once
  if (row?.offers.includes("editTicket")) return ["decline", "done"] // blocked twice for the same reason: no Retry, no Queue it (the page's Done when editor and More hold the rest)
  if (row?.offers.length)
    return [...(row.offers as TicketAction[]), ...(status === "failed" && !row.offers.includes("splitRest") ? (["queue", "done"] as const) : [])].filter((a, i, all) => all.indexOf(a) === i)
  const pause: TicketAction = ticketPaused ? "resume" : "pause"
  switch (status) {
    case "approval":
      return ["merge", "decline"]
    case "failed":
      return ["retry", "queue", "takeOver", "done", "decline"]
    case "waiting":
      return ["retry", "takeOver", "decline"] // held for a setup failure: it retries itself, so Retry is only a nudge
    case "fixing":
      return ["allowRound", "retry", "takeOver", "decline"]
    case "backlog":
      return ["queue", "done", "decline"]
    case "ready":
      return ["unqueue", pause, "decline"]
    case "running":
      return [pause, "takeOver"]
    default:
      return []
  }
}
/** Causes a plain retry often clears: a timeout, a network or git hiccup, a rate limit, a crash. */
const TRANSIENT =
  /time[ds]? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network (?:error|is unreachable)|ENETUNREACH|socket hang up|rate.?limit|too many requests|\b429\b|\b50[234]\b|overloaded|crashed|SIGKILL|SIGSEGV|\bkilled\b|could not resolve host|git (?:fetch|push|pull|clone)|remote end hung up|git or github/i
/** Whether Retry deserves the green: the cause looks transient and it has not already failed 3 times in a row. */
export function retryHelps(why: string, failsInARow = 0): boolean {
  return failsInARow < 3 && TRANSIENT.test(why)
}
/** Actions that stay in the row; the rest go under More. */
export const RARE: ReadonlySet<TicketAction> = new Set(["decline", "done", "pause", "resume", "unqueue", "allowRound"])

/** What a button does, as its tooltip: Retry and Queue it read alike otherwise. */
export const ACTION_HINT: Partial<Record<TicketAction, string>> = {
  retry: "Build it again now, starting from where the last try stopped",
  queue: "Put it at the end of the queue; a builder takes it when one is free",
  budgetMore: "raises this ticket's cap once and resumes from the saved branch",
  splitRest: "splits what is left into smaller tickets",
}
export const ACTION_WORDS: Record<TicketAction, string> = {
  merge: "Merge",
  decline: "Decline",
  retry: "Retry",
  answer: "Answer",
  takeOver: "Take over",
  allowRound: "One more fix round",
  queue: "Queue it",
  unqueue: "Back to backlog",
  done: "Mark done",
  pause: "Pause",
  resume: "Resume",
  budgetMore: "Give it 50% more",
  splitRest: "Split the rest",
}
export const ACTION_KEYS: Partial<Record<TicketAction, string>> = { merge: "m", retry: "r", answer: "a", decline: "x", queue: "q", takeOver: "o", allowRound: "f" }

/** "build attempt 2" -> "Build, try 2"; "review round 1" -> "Review, round 1"; "waiting on you" stays. */
export function stageWord(name: string): string {
  const m = name.match(/^(build) attempt (\d+)$/i)
  if (m) return `Build, try ${m[2]}`
  const r = name.match(/^review round (\d+)$/i)
  if (r) return `Review, round ${r[1]}`
  const w: Record<string, string> = {
    queued: "Waiting in the queue",
    design: "Plan the change",
    verify: "Install and tests",
    check: "Tester",
    explain: "Write the PR text",
    merge: "Merge",
    deploy: "Deploy",
    resolve: "Resolve conflicts",
  }
  return w[name] ?? name.replace(/^\w/, (c) => c.toUpperCase())
}

/** A stage's result in words: passed, failed, running or waiting. */
export const stageState = (s: { ok: boolean | null; end: string | null; wait: boolean }): "pass" | "fail" | "run" | "wait" =>
  s.ok === false ? "fail" : s.end === null ? (s.wait ? "wait" : "run") : "pass"

export const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const
export const FINDING_STATE: Record<string, string> = { open: "Open", fixed: "Fixed", queued: "Fix queued", dismissed: "Intended", ruled: "Made a rule" }
