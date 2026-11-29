// `dobby usage --drain` / dobby_read view drain: where the plan went and bought nothing. No model call. Settings: config usageReport.*.
import { createReadStream, readdirSync, statSync } from "node:fs"
import { createInterface } from "node:readline"
import { homedir } from "node:os"
import { config, zoned } from "./config.ts"
import type { DB } from "./db.ts"
import { pausedState } from "./pause.ts"
import { ensure } from "./usage.ts"

/** usageReport.* with its defaults. */
export const U = () => ({
  days: 7,
  overspendFactor: 2,
  maxRounds: 4,
  shortRunTurns: 5,
  limit: 10,
  ...config().usageReport,
  writeTools: config().usageReport?.writeTools ?? ["Write", "Edit", "MultiEdit", "NotebookEdit", "SendMessage", "PushNotification", "Agent", "dobby_ticket", "dobby_decide", "dobby_pause"],
  writeCommands: config().usageReport?.writeCommands ?? ["\\bgit (commit|push)\\b", "\\bgh pr\\b", "\\bdobby (add|queue|answer|hint|edit|approve|decline|pause|resume|done|config set)\\b"],
})
export const usd = (n: number | null | undefined) => `$${(n ?? 0).toFixed(2)}`
export const rows = <T>(db: DB, sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as T[]
export const section = (title: string, lines: string[]) =>
  `${title}\n${
    lines.length
      ? lines
          .slice(0, U().limit)
          .map((l) => `  ${l}`)
          .join("\n")
      : "  none"
  }`
export const group = <T, K>(xs: T[], by: (x: T) => K) => {
  const m = new Map<K, T[]>()
  for (const x of xs) (m.get(by(x)) ?? m.set(by(x), []).get(by(x))!).push(x)
  return m
}
const sum = (xs: { usd: number }[]) => xs.reduce((n, x) => n + x.usd, 0)
const top = <T extends { usd: number }>(xs: T[], name: (x: T) => string) => {
  const t = [...xs].sort((a, b) => b.usd - a.usd)[0]
  return t ? ` (costliest ${name(t)} ${usd(t.usd)})` : ""
}
/** group → "name: n things $cost (costliest ...)" lines, dearest group first */
const groups = <T extends { usd: number }>(xs: T[], by: (x: T) => string, name: (x: T) => string) =>
  [...group(xs, by)].sort((a, b) => sum(b[1]) - sum(a[1])).map(([k, v]) => `${k}: ${v.length} ${usd(sum(v))}${top(v, name)}`)

type Turn = { session: string; origin: string; at: number; wrote: boolean; usd: number }
/** Claude Code session turns since `since`: a turn starts at a user line and holds the assistant calls after it. Origin = the line's turnOrigin (human, scheduled, task_notification, peer; unknown values keep their own name; none = human). */
async function sessionTurns(root: string, since: number, cost: Map<string, number>): Promise<Turn[]> {
  // read line by line: a transcript can be over 512 MB
  const u = U(),
    out: Turn[] = [],
    cmds = u.writeCommands.map((r) => new RegExp(r)),
    tool = (n: string) => u.writeTools.some((t) => n === t || n.endsWith(`__${t}`))
  let files: string[] = []
  try {
    files = readdirSync(root, { recursive: true }) as string[]
  } catch {} // no transcripts, or not readable: the turn lists are empty
  for (const f of files) {
    if (!f.endsWith(".jsonl") || statSync(`${root}/${f}`).mtimeMs < since) continue
    let cur: Turn | undefined
    const seen = new Set<string>()
    for await (const line of createInterface({ input: createReadStream(`${root}/${f}`), crlfDelay: Infinity })) {
      let e: any
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      const m = e.message,
        blocks = Array.isArray(m?.content) ? m.content : []
      if (e.type === "user" && !blocks.some((b: any) => b?.type === "tool_result")) {
        cur = {
          session: e.sessionId ?? f,
          origin: String(e.turnOrigin ?? e.origin?.kind ?? (typeof e.origin === "string" ? e.origin : "human")),
          at: Date.parse(e.timestamp ?? "") || 0,
          wrote: false,
          usd: 0,
        }
        if (cur.at >= since) out.push(cur)
      } else if (e.type === "assistant" && cur) {
        if (m?.id && !seen.has(m.id)) {
          seen.add(m.id)
          cur.usd += cost.get(m.id) ?? 0
        }
        if (blocks.some((b: any) => b?.type === "tool_use" && (tool(b.name) || (b.name === "Bash" && cmds.some((r) => r.test(b.input?.command ?? "")))))) cur.wrote = true
      }
    }
  }
  return out
}

export async function drain(db: DB, days = U().days, root = `${homedir()}/.claude/projects`, now = Date.now()): Promise<string> {
  ensure(db)
  const since = now - days * 86_400_000,
    iso = new Date(since).toISOString(),
    hr = (ms: number) => `${zoned(ms).toISOString().slice(5, 13).replace("T", " ")}h`
  const runs = rows<{ id: number; ticket: number; usd: number; status: string; note: string; reason: string; end: string }>(
    db,
    "SELECT r.id, r.ticket, r.cost_usd usd, t.status, COALESCE(t.note,'') note, COALESCE(r.reason,'') reason, COALESCE(r.end_reason,'') end FROM runs r LEFT JOIN tickets t ON t.id=r.ticket WHERE r.at>=? AND r.ticket IS NOT NULL AND r.cost_usd IS NOT NULL",
    iso,
  )
  const byTicket = [...group(runs, (r) => r.ticket)].map(([id, v]) => ({ id, usd: sum(v), out: ["shipped", "failed", "declined"].includes(v[0].status) ? v[0].status : "open" }))
  const last = new Map<number, number>()
  for (const r of runs) last.set(r.ticket, Math.max(last.get(r.ticket) ?? 0, r.id))
  const mergeFailed = (r: (typeof runs)[number]) => /merge failed/i.test(r.reason) || (last.get(r.ticket) === r.id && /merge failed/i.test(r.note)) // the note belongs to the ticket, so it marks only its last run
  const bad = runs.filter((r) => r.end === "ceiling" || /max_turns/i.test(r.reason) || mergeFailed(r))
  const calls = rows<{ id: string; usd: number }>(db, "SELECT id, usd FROM usage_calls WHERE at>=?", since),
    turns = await sessionTurns(root, since, new Map(calls.map((c) => [c.id, c.usd])))
  const paused = [
    ...rows<{ reset_at: number }>(db, "SELECT reset_at FROM windows WHERE paused=1 AND reset_at>=?", since).map((w) => [w.reset_at - 5 * 3_600_000, w.reset_at]),
    ...((p) => (p ? [[p.at, p.until ?? now]] : []))(pausedState(db, now)),
  ] // ponytail: pauses keep no history; the current pause and 5-hour windows that paused builders stand in
  const ticks = rows<{ at: number; week: number; week_reset: number }>(db, "SELECT at, week, week_reset FROM usage_ticks WHERE at>=? ORDER BY at", since),
    rise = new Map<number, number>()
  ticks.forEach((t, i) => {
    const p = ticks[i - 1]
    if (p && p.week_reset === t.week_reset && t.week > p.week) rise.set(t.at - (t.at % 3_600_000), (rise.get(t.at - (t.at % 3_600_000)) ?? 0) + t.week - p.week)
  })
  const quiet = [...rise].filter(([h]) => !db.prepare("SELECT 1 FROM trace WHERE at>=? AND at<?").get(new Date(h).toISOString(), new Date(h + 3_600_000).toISOString()))
  const origins = [...group(turns, (t) => t.origin)].map(([o, v]) => {
    const w = v.filter((t) => t.wrote),
      n = v.filter((t) => !t.wrote)
    return `${o}: wrote ${w.length} turns ${usd(sum(w))}, wrote nothing ${n.length} turns ${usd(sum(n))}${top(v, (t) => `session ${t.session.slice(0, 8)}`)}`
  })
  return [
    `Drain, last ${days} days`,
    section(
      "1. Run cost by ticket outcome",
      groups(
        byTicket,
        (t) => t.out,
        (t) => `#${t.id}`,
      ),
    ),
    section(
      "2. Failed runs by reason",
      groups(
        bad,
        (r) => (r.end === "ceiling" ? "context ceiling" : /max_turns/i.test(r.reason) ? "max_turns" : mergeFailed(r) ? "merge failed" : "other"),
        (r) => `#${r.ticket}`,
      ),
    ),
    section(
      "3. Ceiling runs whose ticket later failed",
      bad.filter((r) => r.end === "ceiling" && r.status === "failed").map((r) => `#${r.ticket} ${usd(r.usd)}: ${r.note.split("\n")[0].slice(0, 80)}`),
    ),
    section("4. Claude Code turns by origin", origins),
    section(
      "5. Scheduled turns while builders were paused",
      turns.filter((t) => t.origin === "scheduled" && paused.some(([a, b]) => t.at >= a && t.at <= b)).map((t) => `session ${t.session.slice(0, 8)} ${hr(t.at)} ${usd(t.usd)}`),
    ),
    section(
      "6. Hours the week percent rose with no trace event",
      quiet.map(([h, up]) => {
        const c = rows<{ session: string; usd: number }>(db, "SELECT session, SUM(usd) usd FROM usage_calls WHERE at>=? AND at<? GROUP BY session ORDER BY usd DESC", h, h + 3_600_000)
        return `${hr(h)} +${up}% week, session ${c[0]?.session.slice(0, 8) ?? "none"} ${usd(sum(c))}`
      }),
    ),
  ].join("\n")
}
