// A ticket the builder answers BLOCKED for the same reason twice cannot be helped by Retry: it waits for an edit (Edit ticket) or a decline.
// Each BLOCKED answer is compared with the one before it (kv blocked:<id> = the last words and how many in a row said the same).
import type { DB } from "./db.ts"

const key = (id: number) => `blocked:${id}`
const words = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .replace(/^\W*blocked:\s*/, "")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 3),
  )
/** Same reason = at least half of their longer words shared (the builder rewords it a little each time). ponytail: word overlap, not meaning; Jev could judge later. */
export function sameReason(a: string, b: string): boolean {
  const x = words(a),
    y = words(b),
    both = [...x].filter((w) => y.has(w)).length
  return x.size > 0 && y.size > 0 && both / (x.size + y.size - both) >= 0.5
}

/** The builder answered BLOCKED: remember it, and return how many in a row gave the same reason (1 = new). */
export function noteBlocked(db: DB, id: number, blocked: string): number {
  const old = db.prepare("SELECT v FROM kv WHERE k=?").get(key(id)) as { v: string } | undefined
  const was = old ? (JSON.parse(old.v) as { text: string; n: number }) : null
  const n = was && sameReason(was.text, blocked) ? was.n + 1 : 1
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(key(id), JSON.stringify({ text: blocked.slice(0, 500), n }))
  return n
}
/** How many BLOCKED answers in a row gave the same reason (0 = none recorded). */
export function blockedCount(db: DB, id: number): number {
  try {
    const r = db.prepare("SELECT v FROM kv WHERE k=?").get(key(id)) as { v: string } | undefined
    return r ? (JSON.parse(r.v) as { n: number }).n : 0
  } catch {
    return 0
  }
}
/** New words from the owner (an edit, an answer or a hint) start the count again. */
export const clearBlocked = (db: DB, id: number) => void db.prepare("DELETE FROM kv WHERE k=?").run(key(id))
