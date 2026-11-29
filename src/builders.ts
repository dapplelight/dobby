// How many builders run at once (#910): caps from config, and no new builder while the machine is short of memory.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statfsSync } from "node:fs"
import { cpus, freemem, loadavg, totalmem } from "node:os"
import { dirname } from "node:path"
import { WT, type DB } from "./db.ts"

export const DEFAULT_CAPS = { max: 4, maxQuietHours: 6, minFreePct: 25, maxLoadPerCore: 2.5, maxSwapGb: 4 }

/** The cap now: builders.max (default 4), or builders.maxQuietHours (default 6) in quiet hours, 23:00-08:00 in Dobby's zone. */
export const builderCap = (cfg: { max?: number; maxQuietHours?: number } | undefined, hour: number) =>
  hour >= 8 && hour < 23 ? (cfg?.max ?? DEFAULT_CAPS.max) : (cfg?.maxQuietHours ?? DEFAULT_CAPS.maxQuietHours)

/** "System-wide memory free percentage: 73%" (macOS memory_pressure -Q) or MemAvailable/MemTotal (Linux /proc/meminfo); null = unreadable. */
export function parseFreePct(text: string): number | null {
  const mac = text.match(/memory free percentage:\s*(\d+)%/i)
  if (mac) return Number(mac[1])
  const avail = text.match(/^MemAvailable:\s+(\d+)/m),
    total = text.match(/^MemTotal:\s+(\d+)/m)
  return avail && total && Number(total[1]) > 0 ? Math.round((Number(avail[1]) / Number(total[1])) * 100) : null
}

/** Free memory in percent. os.freemem() on macOS leaves out cached pages (reads ~5% on a healthy Mac), so ask the OS its own way. */
function freeMemPct(platform = process.platform): number {
  try {
    const text = platform === "darwin" ? (spawnSync("memory_pressure", ["-Q"], { encoding: "utf8", timeout: 5000 }).stdout ?? "") : platform === "linux" ? readFileSync("/proc/meminfo", "utf8") : ""
    const pct = parseFreePct(text)
    if (pct !== null) return pct
  } catch {}
  return Math.round((freemem() / totalmem()) * 100)
}

/** Why a new builder must wait for memory, or "" (and the hold note for status is written or cleared). */
export function memoryHold(db: DB, minFreePct = DEFAULT_CAPS.minFreePct, free = freeMemPct(), now = Date.now()): string {
  if (free >= minFreePct) {
    db.prepare("DELETE FROM kv WHERE k='mem:hold'").run()
    return ""
  }
  const why = `free memory ${free}% is under ${minFreePct}% (config builders.minFreePct): the next builder waits`
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('mem:hold', ?)").run(JSON.stringify({ why, at: now }))
  return why
}

/** Swap in use, GB: macOS `sysctl vm.swapusage` ("used = 1024.00M") or Linux /proc/meminfo (SwapTotal - SwapFree); null = unreadable. */
export function parseSwapGb(text: string): number | null {
  const mac = text.match(/used = ([\d.]+)([MGK])/i)
  if (mac) return Number(mac[1]) / ({ K: 1024 ** 2, M: 1024, G: 1 } as Record<string, number>)[mac[2].toUpperCase()]
  const total = text.match(/^SwapTotal:\s+(\d+)/m),
    free = text.match(/^SwapFree:\s+(\d+)/m)
  return total && free ? (Number(total[1]) - Number(free[1])) / 1024 ** 2 : null
}

/** Swap in use, GB. 0 when unreadable, so a broken reading never blocks builds. */
function swapUsedGb(platform = process.platform): number {
  try {
    const text =
      platform === "darwin" ? (spawnSync("sysctl", ["-n", "vm.swapusage"], { encoding: "utf8", timeout: 5000 }).stdout ?? "") : platform === "linux" ? readFileSync("/proc/meminfo", "utf8") : ""
    return parseSwapGb(text) ?? 0
  } catch {
    return 0
  }
}

export type Load = { perCore: number; swapGb: number }
const readLoad = (): Load => ({ perCore: loadavg()[0] / Math.max(1, cpus().length), swapGb: swapUsedGb() })

/** Why no new builder may start while the machine is busy (1-minute load per core over builders.maxLoadPerCore, default 2.5; swap over builders.maxSwapGb, default 4), or "". Day and night alike. The hold, with the running count it limits the cap to, is kept for status. */
export function loadHold(db: DB, cfg: { maxLoadPerCore?: number; maxSwapGb?: number } | undefined, load = readLoad(), now = Date.now()): string {
  const maxLoad = cfg?.maxLoadPerCore ?? DEFAULT_CAPS.maxLoadPerCore,
    maxSwap = cfg?.maxSwapGb ?? DEFAULT_CAPS.maxSwapGb
  const why =
    load.perCore > maxLoad
      ? `load ${load.perCore.toFixed(1)} per core (over builders.maxLoadPerCore ${maxLoad})`
      : load.swapGb > maxSwap
        ? `swap ${load.swapGb.toFixed(1)} GB (over builders.maxSwapGb ${maxSwap})`
        : ""
  if (!why) {
    db.prepare("DELETE FROM kv WHERE k='load:hold'").run()
    return ""
  }
  const running = (db.prepare("SELECT count(*) n FROM tickets WHERE status='running'").get() as { n: number }).n
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('load:hold', ?)").run(JSON.stringify({ why: `holding: ${why}`, at: now, limit: running }))
  return `holding: ${why}`
}

/** Status line: the cap in force now, and what the machine load limits it to (only a hold from the last 15 minutes: the next tick re-checks). Day and night both show, so a stale night cap is visible. */
export function capLine(db: DB, cfg: { max?: number; maxQuietHours?: number } | undefined, hour: number, now = Date.now()): string[] {
  const row = db.prepare("SELECT v FROM kv WHERE k='load:hold'").get() as { v: string } | undefined
  const h = row ? (JSON.parse(row.v) as { why: string; at: number; limit: number }) : null
  const cap = builderCap(cfg, hour),
    live = h && now - h.at < 15 * 60_000 ? h : null
  return [`Builders: ${hour >= 8 && hour < 23 ? "day" : "night"} cap ${cap}${live ? `, load-limited to ${Math.min(cap, live.limit)} (${live.why})` : ""}`]
}

/** Free GB on the volume holding `dir` (the nearest folder that exists); Infinity when unreadable, so a broken reading never blocks builds. */
export function freeGbAt(dir: string): number {
  try {
    let d = dir
    while (!existsSync(d) && dirname(d) !== d) d = dirname(d)
    const s = statfsSync(d)
    return (s.bavail * s.bsize) / 1024 ** 3
  } catch {
    return Infinity
  }
}

/** No new build while the worktree volume has less than build.minFreeGb free (default 3). `first` is true once per hold, for the one notice; the hold clears when space is back. */
export function diskHold(db: DB, minFreeGb = 3, free = freeGbAt(WT)): { why: string; first: boolean } {
  if (free >= minFreeGb) {
    db.prepare("DELETE FROM kv WHERE k='disk:hold'").run()
    return { why: "", first: false }
  }
  const why = `disk: ${free.toFixed(1)} GB free, builds held; free space or lower build.minFreeGb`
  const first = !db.prepare("SELECT 1 FROM kv WHERE k='disk:hold'").get()
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('disk:hold', ?)").run(why)
  return { why, first }
}

export const DISK_CLEANUPS =
  "Safe cleanups: finished worktrees (`git worktree prune`, old folders under the data dir's wt/), package caches (`npm cache clean --force`, `pnpm store prune`), old MCP logs (~/Library/Logs/Claude or ~/.cache/claude)."

/** Status line while builds are held for low disk (the tick sets and clears the kv row, see diskHold). */
export function diskHoldLine(db: DB): string[] {
  const row = db.prepare("SELECT v FROM kv WHERE k='disk:hold'").get() as { v: string } | undefined
  return row ? [`💾 Held: ${row.v}`] : []
}

/** Status line while a builder is held for memory (only a hold from the last 15 minutes: the next tick re-checks). */
export function memHoldLine(db: DB, now = Date.now()): string[] {
  const row = db.prepare("SELECT v FROM kv WHERE k='mem:hold'").get() as { v: string } | undefined
  if (!row) return []
  const h = JSON.parse(row.v) as { why: string; at: number }
  return now - h.at < 15 * 60_000 ? [`🧠 Held: ${h.why}`] : []
}
