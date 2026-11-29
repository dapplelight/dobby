// Facts several screens derive from the snapshot.
import type { Snapshot } from "../../src/api-schema.ts"

export type PauseItem = { scope: string; at: number; by: string; until?: number; text: string; plain: string }
export const pauses = (s?: Snapshot) => (s?.pause ?? []) as PauseItem[]

/** Projects split the way the owner thinks of them: active first; paused and test projects fold away. */
export function projectSets(s?: Snapshot) {
  const all = s?.projects ?? []
  const paused = new Set(all.filter((p) => s?.projectFlags?.[p]?.paused || pauses(s).some((x) => x.scope === `project ${p}`)))
  const test = new Set(all.filter((p) => s?.projectFlags?.[p]?.test))
  return { all, paused, test, active: all.filter((p) => !paused.has(p) && !test.has(p)) }
}

/** The pause scopes as the owner says them. */
export const KIND_WORDS: Record<string, string> = {
  everything: "Everything",
  builders: "Builders",
  reviews: "Reviews",
  merges: "Merges",
  deploys: "Deploys",
  planning: "Planning",
  coach: "Coach",
  notify: "Messages to you",
}
export const PAUSE_KINDS = ["builders", "reviews", "merges", "deploys", "planning", "coach", "notify"] as const
/** The resume action body for one pause line. */
export function resumeBody(scope: string): { action: "resume" } & Record<string, unknown> {
  if (scope === "everything") return { action: "resume", kind: "all" }
  if (scope.startsWith("planning project ")) return { action: "resume", kind: "planning", project: scope.slice(17) }
  if (scope.startsWith("project ")) return { action: "resume", kind: "project", project: scope.slice(8) }
  if (scope.startsWith("ticket #")) return { action: "resume", kind: "ticket", ticket: Number(scope.slice(8)) }
  return { action: "resume", kind: scope }
}
/** The snapshot as the chosen projects see it: needs-you, running, held, queue, backlog, ideas and goals of those projects only.
 *  An empty list means all. Plan limits, health and team-wide pauses stay as they are: they belong to the whole machine. */
export function scopeSnapshot(s: Snapshot, projects: string[]): Snapshot {
  if (!projects.length) return s
  const set = new Set(projects)
  const mine = <T extends { project: string | null }>(xs: T[]) => xs.filter((x) => set.has(x.project ?? ""))
  const rows = mine(s.inbox.rows),
    ids = new Set(rows.map((r) => r.id))
  return {
    ...s,
    inbox: { total: new Set(rows.filter((r) => r.id != null).map((r) => r.id)).size + rows.filter((r) => r.id == null).length, rows, parked: mine(s.inbox.parked ?? []), staleDays: s.inbox.staleDays }, // a row with no ticket (a deploy) counts once each
    needsMe: s.needsMe.map((g) => ({ ...g, items: g.items.filter((i) => ids.has((i as { id?: number }).id ?? -1)) })).filter((g) => g.items.length),
    working: mine(s.working),
    held: mine(s.held),
    goalRows: mine(s.goalRows),
    queue: { ...s.queue, order: mine(s.queue.order), parked: mine(s.queue.parked), ideas: mine(s.queue.ideas) },
  }
}

/** The switcher's label: "All projects", "dobby", "dobby + shop", "3 projects". */
export const scopeLabel = (list: string[]) => (!list.length ? "All projects" : list.length <= 2 ? list.join(" + ") : `${list.length} projects`)

export const scopeWords = (scope: string) =>
  scope.startsWith("planning project ")
    ? `Planning for ${scope.slice(17)}`
    : scope.startsWith("project ")
      ? scope.slice(8)
      : scope.startsWith("ticket #")
        ? `Ticket ${scope.slice(7)}`
        : (KIND_WORDS[scope] ?? scope)

/** The project part of a ref: "shop #12" and "shop PR 140" are both shop. */
export const refProject = (ref: string) => ref.split(/ #| PR /)[0]
