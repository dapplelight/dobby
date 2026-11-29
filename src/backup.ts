// Rolling backup (backups.keep): once a day the hourly health job copies dobby.db into <data>/backups/dobby-YYYY-MM-DD.db
// with VACUUM INTO (a consistent copy while Dobby runs), then deletes all but the newest `keep`. Before this, backups were
// made by hand before risky changes and never removed (six files, 270 MB, the oldest five weeks stale).
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import type { DB } from "./db.ts"

const NAME = /^dobby-\d{4}-\d{2}-\d{2}\.db$/

/** Make today's backup if it is missing, then keep the newest `keep` (0 = off). One report line ("" = nothing done). */
export function rollingBackup(db: DB, dir: string, keep: number, now = new Date()): string {
  if (keep < 1) return ""
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = `${dir}/dobby-${now.toISOString().slice(0, 10)}.db`
  let made = false
  if (!existsSync(file)) {
    db.prepare("VACUUM INTO ?").run(file)
    made = true
  }
  const old = readdirSync(dir)
    .filter((f) => NAME.test(f))
    .sort()
    .reverse()
    .slice(keep)
  for (const f of old) rmSync(`${dir}/${f}`, { force: true })
  return made || old.length ? `backup: ${made ? `saved ${file}` : "today's backup already there"}${old.length ? `, removed ${old.length} older` : ""}` : ""
}
