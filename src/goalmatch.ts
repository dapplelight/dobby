// A new ticket's goal from its words (config goals.assign "match", the default): Jev's choice over the active goal titles, then Haiku; neither = No goal (null), never the top goal.
// Also `dobby goals relink <project> --dry-run`: the same match for the open tickets, as suggestions only.
import type { DB } from "./db.ts"
import { claude, goals, type Goal } from "./lib.ts"
import { jevGoal, NO_GOAL } from "./jev.ts"

export type GoalBy = "jev" | "haiku" | "none"
/** One line a model or Jev can choose by; the id is what the ticket links to. */
export const goalLabel = (g: Goal) => `G${g.id}: ${g.title.replace(/^DRAFT:\s*/, "").slice(0, 150)}`
/** Haiku's answer: the id of one of `gs`, or null (none fits, or the answer is not one of them). */
export function parseGoalAnswer(text: string, gs: Goal[]): number | null {
  const m = text.match(/"goal"\s*:\s*(null|"?G?(\d+)"?)/i)
  const id = Number(m?.[2])
  return gs.find((g) => g.id === id)?.id ?? null
}

/** Ask Haiku which goal a ticket works toward. A failed or unusable run is No goal. `ask` = the model call (tests give their own). */
export async function haikuGoal(db: DB, project: string, title: string, doneWhen: string, gs: Goal[], ask?: (prompt: string) => Promise<string>): Promise<number | null> {
  const prompt = `Which goal of this project does the ticket work toward? Pick the one it is a step of. If it fits none, answer null. Titles only decide; do not guess from the project name.
Goals:
${gs.map(goalLabel).join("\n")}

Ticket: ${title}
Done when: ${doneWhen.slice(0, 1500)}

Answer with ONLY one JSON line: {"goal": <goal id number or null>}`
  try {
    const text = ask ? await ask(prompt) : (await claude(db, { project, kind: "goal-match", model: "haiku", args: ["--setting-sources", "project", "--tools", ""], prompt })).text
    return parseGoalAnswer(text, gs)
  } catch {
    return null
  }
}

/**
 * The goal for a ticket's words. `jevLabel` = what Jev already answered (the label, NO_GOAL, or null when it was unsure or not asked); then Haiku; else No goal.
 * No active goals = No goal without asking anyone.
 */
export async function matchGoal(
  db: DB,
  project: string,
  title: string,
  doneWhen: string,
  jevLabel: string | null,
  ask?: (prompt: string) => Promise<string>,
): Promise<{ goal: number | null; by: GoalBy }> {
  const gs = goals(db, project)
  if (!gs.length) return { goal: null, by: "none" }
  if (jevLabel) return { goal: jevLabel === NO_GOAL ? null : (gs.find((g) => goalLabel(g) === jevLabel)?.id ?? null), by: "jev" }
  const id = await haikuGoal(db, project, title, doneWhen, gs, ask)
  return { goal: id, by: id ? "haiku" : "none" }
}

/** `dobby goals relink <project> --dry-run`: open tickets whose goal would change, with the command that applies it (`dobby goal <goal id> <ticket ids>`). Nothing is changed; applying is the owner's tap. */
export async function relinkSuggestions(db: DB, project: string, o: { useJev?: boolean; fetcher?: typeof fetch; ask?: (prompt: string) => Promise<string>; limit?: number } = {}): Promise<string[]> {
  const gs = goals(db, project)
  if (!gs.length) return [`${project} has no active goals (dobby goals ${project}).`]
  const rows = db
    .prepare("SELECT id, title, done_when, goal FROM tickets WHERE project=? AND dup_of IS NULL AND status IN ('backlog','ready','running','approval','fixing') AND onto IS NULL ORDER BY id LIMIT ?")
    .all(project, o.limit ?? 50) as { id: number; title: string; done_when: string; goal: number | null }[]
  const move = new Map<number, number[]>()
  const out: string[] = []
  for (const t of rows) {
    const jev = o.useJev === false ? null : await jevGoal(t.title, t.done_when, gs.map(goalLabel), o.fetcher)
    const m = await matchGoal(db, project, t.title, t.done_when, jev, o.ask)
    if (m.goal === t.goal) continue
    const name = (id: number | null) => (id == null ? "No goal" : goalLabel(gs.find((g) => g.id === id) ?? ({ id, title: "(not active)" } as Goal)))
    out.push(`#${t.id} ${t.title.slice(0, 80)}: ${name(t.goal)} → ${name(m.goal)} (${m.by})`)
    if (m.goal) move.set(m.goal, [...(move.get(m.goal) ?? []), t.id])
  }
  if (!out.length) return [`Every open ${project} ticket already sits on the goal its words point to.`]
  return [...out, "Nothing was changed. To apply, run:", ...[...move].map(([g, ids]) => `  dobby goal ${g} ${ids.join(" ")}`)]
}
