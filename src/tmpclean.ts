// Hourly housekeeping for the sandbox temp dirs (/tmp/claude and /tmp/claude-<uid> by default): builds, tests and installers leave dobby-* and yarn-* folders there
// (20 Nov: 51,076 entries, 6.2 GB, builds held for low disk). Steps now clean their own TMPDIR (stepSh); this sweeps what still got through.
import { lstatSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { config } from "./config.ts"
import { sandboxTmpDir, sandboxTmpDirs } from "./sandbox.ts"
import { liveClaim } from "./lib.ts"
import type { DB } from "./db.ts"

/** Name prefixes Dobby's own work, the installers it runs and its tests leave behind (config tmpPrefixes). Anything else in the folder is never touched. */
export const DOBBY_TMP_PREFIXES = ["dobby-", "yarn-", "foreman-", "builder-tc-", "skip-hooks-"]
const HOUR = 3_600_000

export { sandboxTmpDir }

/** A per-worktree scratch folder (dobby-builder-<project>-<id>) of a build that is running now. */
export const inUse = (db: DB) => (name: string) => {
  const id = name.match(/^dobby-builder-.*-(\d+)$/)?.[1]
  return !!id && liveClaim(db, Number(id))
}

/**
 * Delete Dobby-named entries in `dir` last changed over `hours` hours ago, except those `busy` names. 0 hours = keep all.
 * Returns how many went and how many entries the folder holds now.
 * ponytail: age is the folder's own mtime; a step that runs longer than `hours` without touching its top level is only safe
 * if it is a build scratch folder (busy). Steps have timeouts far below the 6-hour default.
 */
export function sweepTmp(
  dir: string,
  hours: number,
  now = Date.now(),
  busy: (name: string) => boolean = () => false,
  prefixes = config().tmpPrefixes ?? DOBBY_TMP_PREFIXES,
): { removed: number; left: number } {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { removed: 0, left: 0 }
  }
  let removed = 0
  if (hours > 0) {
    for (const name of names) {
      if (!prefixes.some((p) => name.startsWith(p)) || busy(name)) continue
      try {
        const p = join(dir, name)
        if (now - lstatSync(p).mtimeMs < hours * HOUR) continue
        rmSync(p, { recursive: true, force: true })
        removed++
      } catch {}
    }
  }
  return { removed, left: names.length - removed }
}

/** The hourly job: sweep, then keep the entry count in kv `tmp:count` for status. One report line ("" = nothing to say). */
export function tmpHousekeeping(db: DB, now = Date.now(), dirs = sandboxTmpDirs()): string {
  const sums = dirs.map((d) => sweepTmp(d, config().tmpRetentionHours ?? 6, now, inUse(db)))
  const removed = sums.reduce((a, r) => a + r.removed, 0),
    left = sums.reduce((a, r) => a + r.left, 0),
    dir = dirs.join(", ")
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('tmp:count', ?)").run(JSON.stringify({ n: left, dir }))
  return removed ? `temp dir: ${removed} old entries removed from ${dir}, ${left} left` : ""
}

/** The status line: only once the folder holds more than tmpWarnEntries (default 5,000) entries. */
export function tmpLine(db: DB): string[] {
  const v = (db.prepare("SELECT v FROM kv WHERE k='tmp:count'").get() as { v: string } | undefined)?.v
  try {
    const { n, dir } = JSON.parse(v ?? "") as { n: number; dir: string }
    return n > (config().tmpWarnEntries ?? 5000) ? [`🧹 Temp dir: ${n.toLocaleString("en-US")} entries in ${dir} (hourly cleanup removes Dobby's older than ${config().tmpRetentionHours ?? 6} h)`] : []
  } catch {
    return []
  }
}
