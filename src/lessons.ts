// Lessons from declines, hand fixes and failures (config lessons.enabled, off by default).
//  1. A decline (ticket or idea) or a hand fix asks the owner ONE reason: a one-tap choice, or their own words (askReason, setReason).
//  2. The nightly Coach groups repeated reasons, repeated failure causes and repeated review findings of one project into a proposed
//     per-project lesson (learn); the owner approves or drops it with one tap (decideLesson). Nothing is proposed again once decided.
//  3. Approved lessons go into the builder's prompt for that project (lessonsFor). Declined ideas and tickets are not suggested again (wasDeclined).
// No model call anywhere: the lesson wording is fixed text per reason, or the owner's own words. DB and config only (no import of lib.ts: lib calls wasDeclined).
import { config } from "./config.ts"
import type { DB } from "./db.ts"

const REASONS = { "too-big": "Too big or too vague", "wrong-way": "Wrong direction", have: "Already have it", later: "Not now", sloppy: "Built badly" } as const
/** The builder-facing rule for a one-tap reason. */
const RULE: Record<keyof typeof REASONS, string> = {
  "too-big": "Keep each change small and focused; the owner declined work that was too big or too vague.",
  "wrong-way": "Check the work against the project's goals before building; the owner declined work as the wrong direction.",
  have: "Look for an existing implementation in the codebase before building a new one; the owner declined work that already existed.",
  later: "Do not start side work the owner has not asked for now; the owner parked work as not now.",
  sloppy: "Run the project's checks and re-read your diff before finishing; the owner had to fix work by hand.",
}
export type Kind = "decline" | "idea" | "handfix"
export type Buttons = { text: string; data: string }[]

export const lessonsOn = () => config().lessons?.enabled === true
const text = (t: string, n = 200) => t.replace(/\s+/g, " ").trim().slice(0, n)
const ensure = (db: DB) =>
  db.exec(`CREATE TABLE IF NOT EXISTS lessons_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, ref INTEGER NOT NULL, title TEXT NOT NULL, reason TEXT);
  CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY, at TEXT NOT NULL, project TEXT NOT NULL, text TEXT NOT NULL, why TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed')`) // proposed | approved | rejected

// ---- 1. one question -------------------------------------------------------------------------------------------------------------
const WHAT: Record<Kind, string> = { decline: "You declined", idea: "You dropped the idea", handfix: "You took over" }
/** The one-reason card for a decline or hand fix. null when lessons are off. `send` posts it (default: the idea channel of the project, never blocking). */
export function askReason(db: DB, x: { project: string; kind: Kind; ref: number; title: string }, send?: (text: string, buttons: Buttons) => unknown): number | null {
  if (!lessonsOn()) return null
  ensure(db)
  const id = Number(
    db.prepare("INSERT INTO lessons_log (at, project, kind, ref, title) VALUES (?,?,?,?,?)").run(new Date().toISOString(), x.project, x.kind, x.ref, text(x.title, 120)).lastInsertRowid,
  )
  const card = `🤔 ${WHAT[x.kind]} "${text(x.title, 80)}" (${x.project}). Why? One tap, or reply: lesson ${id} <your words>`
  const buttons = Object.entries(REASONS).map(([code, label]) => ({ text: label, data: `lesson ${id} ${code}` }))
  if (send) send(card, buttons)
  else void import("./notify.ts").then((n) => n.notify(card, fetch, buttons, { kind: "idea", project: x.project })).catch(() => {})
  return id
}

/** The answer to a reason card: a code from REASONS or free words. Only the first answer counts. */
export function setReason(db: DB, id: number, said: string): string {
  ensure(db)
  const row = db.prepare("SELECT reason FROM lessons_log WHERE id=?").get(id) as { reason: string | null } | undefined
  if (!row) return `no question #${id}`
  if (row.reason) return `Already noted: ${REASONS[row.reason as keyof typeof REASONS] ?? row.reason}`
  const reason = said.trim() in REASONS ? said.trim() : text(said)
  if (!reason) return "Say a reason, or tap one."
  db.prepare("UPDATE lessons_log SET reason=? WHERE id=?").run(reason, id)
  return `Noted: ${REASONS[reason as keyof typeof REASONS] ?? reason}. Repeated reasons become a rule you can approve.`
}

// ---- 2. grouping -----------------------------------------------------------------------------------------------------------------
type Item = { project: string; ref: string; reason: string }
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 3),
  )
/** Same reason: equal text, or most of the distinctive words shared (wording and numbers differ between builds). */
function same(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return true
  const x = words(a),
    y = words(b)
  const both = [...x].filter((w) => y.has(w)).length
  return !!both && both / Math.min(x.size, y.size) >= 0.7 && both / (x.size + y.size - both) >= 0.5
}
/** A declined or dropped idea or ticket: the same title again (case, punctuation, a few words apart) is not suggested. Off with lessons. */
export function wasDeclined(db: DB, project: string, title: string): boolean {
  if (!lessonsOn()) return false
  const rows = db.prepare("SELECT title FROM ideas WHERE project=? AND status='rejected' UNION ALL SELECT title FROM tickets WHERE project=? AND status='declined'").all(project, project) as {
    title: string
  }[]
  return rows.some((r) => same(r.title, title))
}

const INFRA = /usage limit|rate limit|signed out|not logged in|time(?:d)? ?out|stall|build cap|held:|network|econn|enotfound|overloaded|credit|quota|killed|cancel|paused|did not (?:start|answer)/i // not a code lesson (as src/rulemine.ts)
const lessonText = (reason: string, n: number) => (reason in REASONS ? RULE[reason as keyof typeof REASONS] : `Owner feedback seen ${n} times, avoid it: ${reason}`)

/**
 * New lesson proposals (rows with status proposed), at most `max`, one per repeated cause per project. `findings` = reviewFindings() lines.
 * `ok` vets the final text (the injection check of src/scout.ts): a failing text is not proposed.
 */
export function learn(db: DB, o: { findings?: string[]; ok?: (t: string) => boolean; max?: number; now?: number } = {}): { id: number; project: string; text: string; why: string }[] {
  const c = config().lessons ?? {},
    min = c.minRepeats ?? 3,
    now = o.now ?? Date.now()
  ensure(db)
  const since = new Date(now - (c.windowDays ?? 30) * 86400_000).toISOString()
  const items: Item[] = [
    ...(db.prepare("SELECT project, kind, ref, reason FROM lessons_log WHERE reason IS NOT NULL AND at>=?").all(since) as { project: string; kind: string; ref: number; reason: string }[]).map(
      (r) => ({ project: r.project, ref: `${r.kind} ${r.ref}`, reason: r.reason }),
    ),
    ...(db.prepare("SELECT id, project, note FROM tickets WHERE status='failed' AND updated_at>=? AND note IS NOT NULL").all(since) as { id: number; project: string; note: string }[])
      .filter((t) => t.note.length >= 12 && !INFRA.test(t.note))
      .map((t) => ({ project: t.project, ref: `ticket ${t.id}`, reason: text(t.note) })),
    ...(o.findings ?? []).flatMap((l) => {
      const m = l.match(/^([\w.-]+) (#\d+) \[\w+\] \S+ (.+)$/)
      return m ? [{ project: m[1], ref: m[2], reason: text(m[3]) }] : []
    }),
  ]
  const known = db.prepare("SELECT project, text FROM lessons").all() as { project: string; text: string }[]
  const out: ReturnType<typeof learn> = []
  const groups: { project: string; reason: string; refs: Set<string> }[] = []
  for (const i of items) {
    const g = groups.find((x) => x.project === i.project && same(x.reason, i.reason))
    g ? g.refs.add(i.ref) : groups.push({ project: i.project, reason: i.reason, refs: new Set([i.ref]) })
  }
  for (const g of groups.filter((x) => x.refs.size >= min).sort((a, b) => b.refs.size - a.refs.size)) {
    if (out.length >= (o.max ?? 3)) break
    const t = text(lessonText(g.reason, g.refs.size), 300)
    if (known.some((k) => k.project === g.project && (same(k.text, t) || same(k.text, g.reason))) || o.ok?.(t) === false) continue
    const why = `${g.refs.size} times in the last ${c.windowDays ?? 30} days: ${[...g.refs].slice(0, 5).join(", ")}`
    const id = Number(db.prepare("INSERT INTO lessons (at, project, text, why) VALUES (?,?,?,?)").run(new Date(now).toISOString(), g.project, t, why).lastInsertRowid)
    known.push({ project: g.project, text: t })
    out.push({ id, project: g.project, text: t, why })
  }
  return out
}

export const lessonCard = (l: { id: number; project: string; text: string; why: string }) => ({
  text: `🎓 Coach · lesson for ${l.project}\n${l.text}\nSeen ${l.why}\nApprove and every builder of ${l.project} reads it before the next build.`,
  buttons: [
    { text: "✅ Approve", data: `lessonok ${l.id}` },
    { text: "🗑 Drop it", data: `lessonno ${l.id}` },
  ] as Buttons,
})

/** ✅ / 🗑 on a lesson card. Only a proposed lesson changes; a dropped one is never proposed again. */
export function decideLesson(db: DB, id: number, yes: boolean): string {
  ensure(db)
  const n = db.prepare("UPDATE lessons SET status=? WHERE id=? AND status='proposed'").run(yes ? "approved" : "rejected", id).changes
  if (!n) return `Lesson #${id} is not waiting for an answer.`
  return yes ? `✅ Approved. Builders of this project read it before their next build.` : `🗑 Dropped. It will not be proposed again.`
}

// ---- 3. the builder reads them ---------------------------------------------------------------------------------------------------
/** The approved lessons of a project, as a block to append to the project rules ("" when none or lessons are off). */
export function lessonsFor(db: DB, project: string): string {
  if (!lessonsOn()) return ""
  ensure(db)
  const rows = db.prepare("SELECT text FROM lessons WHERE project=? AND status='approved' ORDER BY id DESC LIMIT 20").all(project) as { text: string }[]
  return rows.length
    ? `\n\nLESSONS FROM PAST WORK (approved by the owner for this project):\n${rows
        .reverse()
        .map((r) => `- ${r.text}`)
        .join("\n")}`
    : ""
}
