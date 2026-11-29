// Every count the dashboard shows, from one place, so Home, Team, Work, the switcher and Activity agree. Pure: no DOM, no React.
import type { Snapshot } from "../../src/api-schema.ts"
import { groupInbox } from "./inbox.ts"

const tally = (pairs: [string, number | null][]) => {
  const seen = new Set<string>(),
    m = new Map<string, number>()
  for (const [p, id] of pairs) {
    const k = `${p}:${id}`
    if (id != null && seen.has(k)) continue
    seen.add(k)
    m.set(p, (m.get(p) ?? 0) + 1)
  }
  return m
}

/** "Needs you", per project: the rows Home lists (paused projects and items untouched for two weeks fold away there, so they do not count). */
export function needsYouByProject(s: Pick<Snapshot, "inbox" | "needsMe">, paused: Set<string>): Map<string, number> {
  const g = groupInbox(s, paused)
  return tally([...g.top, ...g.stuck].flatMap((x) => x.rows).map((r) => [r.project, null]))
}

/** Open tickets per project: queued, in the backlog, running or waiting on you, each ticket once. */
export function openByProject(s: Pick<Snapshot, "queue" | "inbox" | "working">): Map<string, number> {
  return tally([
    ...s.queue.order.map((r) => [r.project, r.id] as [string, number]),
    ...s.queue.parked.map((r) => [r.project, r.id] as [string, number]),
    ...s.working.map((r) => [r.project, r.id] as [string, number]),
    ...[...s.inbox.rows, ...(s.inbox.parked ?? [])].filter((r) => r.id != null).map((r) => [r.project, r.id] as [string, number]),
  ])
}

/** Open tickets in the projects Work shows by default (not paused, not test): the one "open" total Work and Team both print. */
/** Open tickets in active projects; `only` narrows to the projects in view (?p=), so a header counts what its page lists. */
export const activeOpen = (s: Pick<Snapshot, "queue" | "inbox" | "working">, sets: { paused: Set<string>; test: Set<string> }, only: (p: string) => boolean = () => true) =>
  sumOf(openByProject(s), (p) => !sets.paused.has(p) && !sets.test.has(p) && only(p))

export const sumOf = (m: Map<string, number>, only?: (p: string) => boolean) => [...m].reduce((n, [p, v]) => n + (!only || only(p) ? v : 0), 0)

type Day = { day: string; n: number; by?: Record<string, number> }
/** Shipped per day for the chosen projects (all when none); the header total is the sum of these bars. */
export function shippedDays(s: Pick<Snapshot, "outcomes">, projects: string[]): { day: string; n: number }[] {
  const days = (s.outcomes as { perDay?: Day[] }).perDay ?? []
  return days.map((d) => ({ day: d.day, n: projects.length ? projects.reduce((n, p) => n + (d.by?.[p] ?? 0), 0) : d.n }))
}
export const shippedTotal = (days: { n: number }[]) => days.reduce((n, d) => n + d.n, 0)

/** Activity rows: a day's events, one row per ticket, or per pull request for reviews of a PR no ticket made (other events without a ticket are a row each). The tab count is the number of these rows. */
export function rowsByTicket<E extends { id: string; ticket: number | null; kind?: string; ref?: string }>(es: E[]): E[][] {
  const m = new Map<string, E[]>()
  for (const e of es) {
    const k = e.ticket ? `t${e.ticket}` : e.kind === "review" && e.ref ? `r${e.ref}` : `e${e.id}`
    m.set(k, [...(m.get(k) ?? []), e])
  }
  return [...m.values()]
}
