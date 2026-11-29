// What needs the owner, grouped the way they act on it. Pure: a phone app can reuse it as it is.
import type { InboxRow, Snapshot } from "../../src/api-schema.ts"

export type InboxGroup = { key: string; title: string; hint?: string; rows: InboxRow[] }

const KIND_TITLE: Record<string, string> = { confirm: "New projects to confirm", merge: "Ready for your OK", deploy: "Deploys", answer: "Questions for you" }

/** Groups in reading order: confirm, merge, deploy, answer, then stuck tickets by why they are stuck (biggest first).
 *  Rows of paused projects fold away into their own list. Parked rows (waited over inbox.staleDays) come from the server, which leaves them out of inbox.rows. */
export function groupInbox(s: Pick<Snapshot, "inbox" | "needsMe">, paused: Set<string>) {
  const why = new Map<number, { reason: string; action: string }>()
  for (const g of s.needsMe) for (const i of g.items as { id?: number }[]) if (i.id) why.set(i.id, { reason: g.reason, action: g.action })
  const pausedRows: InboxRow[] = [],
    groups = new Map<string, InboxGroup>()
  for (const r of s.inbox.rows) {
    if (paused.has(r.project)) {
      pausedRows.push(r)
      continue
    }
    const w = r.kind === "decide" && r.id ? why.get(r.id) : undefined
    const key = r.kind === "decide" ? `stuck:${w?.reason ?? "Something else"}` : r.kind
    const g = groups.get(key) ?? { key, title: r.kind === "decide" ? (w?.reason ?? "Something else") : KIND_TITLE[r.kind], hint: r.kind === "decide" ? w?.action : undefined, rows: [] }
    g.rows.push(r)
    groups.set(key, g)
  }
  const order = ["confirm", "merge", "deploy", "answer"]
  const top = order.flatMap((k) => (groups.has(k) ? [groups.get(k)!] : []))
  const stuck = [...groups.values()].filter((g) => g.key.startsWith("stuck:")).sort((a, b) => b.rows.length - a.rows.length)
  return {
    top,
    stuck,
    pausedRows,
    parkedRows: s.inbox.parked ?? [],
    staleDays: s.inbox.staleDays ?? 14,
    count: top.reduce((n, g) => n + g.rows.length, 0) + stuck.reduce((n, g) => n + g.rows.length, 0),
  }
}

/** The plain words on an action button. */
export const OFFER_WORDS: Record<string, string> = {
  merge: "Merge",
  decline: "Decline",
  deploy: "Deploy",
  answer: "Answer",
  retry: "Retry",
  takeOver: "Take over",
  allowRound: "One more fix round",
  confirm: "Confirm",
  budgetMore: "Give it 50% more",
  splitRest: "Split the rest",
  editTicket: "Edit ticket",
  unpark: "Bring back",
}
/** Keys a focused row answers to. */
export const OFFER_KEYS: Record<string, string> = { merge: "m", deploy: "d", answer: "a", retry: "r", confirm: "c", decline: "x", takeOver: "o", allowRound: "f", editTicket: "e", unpark: "b" }
