// The live setup checklist an onboarding agent fills in (MCP tool dobby_setup_progress). One kv row; `dobby status` and the dashboard show it
// while a setup is in progress (the row exists and First PR is not completed). Nothing here runs anything: it only records.
import { kvGet, kvSet, type DB } from "./db.ts"
import { redact } from "./notify.ts"

export const STAGES = ["machine", "sign-in", "repos", "repo tests", "chat", "settings", "background jobs", "first ticket", "first PR"] as const
export const STATUSES = ["active", "waiting", "completed", "skipped", "failed"] as const
export type Stage = (typeof STAGES)[number]
export type Status = (typeof STATUSES)[number]
type Entry = { status: Status; note: string }
export type Progress = Partial<Record<Stage, Entry>>

const LABEL: Record<Stage, string> = {
  machine: "Machine",
  "sign-in": "Sign-in",
  repos: "Repos",
  "repo tests": "Repo tests",
  chat: "Chat",
  settings: "Settings",
  "background jobs": "Background jobs",
  "first ticket": "First ticket",
  "first PR": "First PR",
}
const WORD: Record<Status, string> = { active: "working", waiting: "waiting on you", completed: "done", skipped: "skipped", failed: "failed" }
const MAX_NOTE = 256
const KEY = "setup-progress"

/** Why a note is refused (undefined = fine): too long, code, a path, or something that looks like a secret. The stage and status still save. */
export function noteProblem(note: string): string | undefined {
  if (note.length > MAX_NOTE) return "too long"
  if (/[`{}<>]|=>|\$\(|\n/.test(note)) return "code"
  if (/(?:^|[\s(=])(?:~|\.{1,2})?\/\S|[A-Za-z]:\\|\\\\/.test(note)) return "path"
  if (redact(note) !== note || /\b(?:ghp_|gho_|ghs_|github_pat_|sk-|xox[abp]-)\S|\b[A-Za-z0-9_-]{32,}\b|\bbearer\s+\S/i.test(note)) return "secret"
  return undefined
}

export function readProgress(db: DB): Progress {
  try {
    return JSON.parse(kvGet(db, KEY) ?? "{}") as Progress
  } catch {
    return {}
  }
}

/** Save one stage. A refused note is dropped (the old one is cleared, since it no longer fits the new status) and `noteSaved` says so. */
export function saveProgress(db: DB, stage: Stage, status: Status, note = ""): { noteSaved: boolean } {
  const p = readProgress(db),
    n = note.replace(/\s+/g, " ").trim()
  const noteSaved = !n || !noteProblem(n)
  p[stage] = { status, note: noteSaved ? n : "" }
  kvSet(db, KEY, JSON.stringify(p))
  return { noteSaved }
}

/** A new onboarding starts a fresh checklist (setup --agent). */
export const resetProgress = (db: DB) => kvSet(db, KEY, null)

/** The tool's one-line reply. */
export function savedLine(stage: Stage, status: Status, noteSaved: boolean): string {
  return `Saved: ${LABEL[stage]} ${WORD[status]}.${noteSaved ? "" : `\nNote not saved: keep it under ${MAX_NOTE} characters, with no code, paths or secrets.`}`
}

export type Checklist = {
  done: number
  of: number
  now: { stage: Stage; status: Status; note: string } | null
  stages: { stage: Stage; label: string; status: Status | null; word: string | null; note: string }[]
}

/** The checklist while a setup is in progress; null when none was started or First PR is completed. */
export function checklist(db: DB): Checklist | null {
  const p = readProgress(db)
  if (!Object.keys(p).length || p["first PR"]?.status === "completed") return null
  const stages = STAGES.map((stage) => ({ stage, label: LABEL[stage], status: p[stage]?.status ?? null, word: p[stage] ? WORD[p[stage]!.status] : null, note: p[stage]?.note ?? "" }))
  const cur = [...STAGES].reverse().find((s) => p[s]?.status === "active" || p[s]?.status === "waiting") // the furthest stage still being worked on
  return { done: stages.filter((s) => s.status === "completed").length, of: STAGES.length, now: cur ? { stage: cur, status: p[cur]!.status, note: p[cur]!.note } : null, stages }
}

/** The `dobby status` lines: the summary, then one per failed stage. Empty when no setup is in progress. */
export function statusLines(db: DB, clip: (s: string, n: number) => string): string[] {
  const c = checklist(db)
  if (!c) return []
  const tail = (n: string) => (n ? ` · ${clip(n, 60)}` : "")
  return [
    `Setup ${c.done} of ${c.of}${c.now ? ` · now: ${LABEL[c.now.stage]} (${WORD[c.now.status]})${tail(c.now.note)}` : ""}`,
    ...c.stages.filter((s) => s.status === "failed").map((s) => `  Failed: ${s.label}: ${clip(s.note || "failed", 60)}`),
  ]
}
