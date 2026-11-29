// Run trace v2: one tree per ticket. ticket > stages (a start row when each begins) > model calls > tool calls, plus Dobby's own
// decisions with their reason. Model and tool calls come from the telemetry receiver (src/telemetry.ts), matched to stages by time;
// runs and steps with no telemetry (API-credit runs, older tickets) stand in as one call each. Writers never throw into the pipeline.
import { readFileSync, rmSync } from "node:fs"
import { kvGet, kvSet, timeline, type DB } from "./db.ts"
import { zonedDay } from "./config.ts"
import { PR } from "./telemetry.ts"
import { errorLine } from "./notify.ts"

const iso = (t = Date.now()) => new Date(t).toISOString()
const safe = <T>(f: () => T, d: T): T => {
  try {
    return f()
  } catch {
    return d
  }
}

/** A trace belongs to a ticket (its number) or to a review (the PR: "owner/repo#n"), because reviews also run on PRs no ticket made. */
export type Key = number | string
const where = (k: Key): [string, Key] => (typeof k === "string" ? ["ticket=0 AND pr=?", k] : ["ticket=?", k])

/** A stage (or a wait: queued, on the owner) begins. Closes the ticket's open waits. Returns the row id for stageEnd (0 = not written).
 *  pr: on a ticket's row, the review trace this stage is one line for. */
export function stageStart(db: DB, key: Key | null | undefined, name: string, o: { wait?: boolean; at?: number; once?: boolean; pr?: string } = {}): number {
  if (!key) return 0
  return safe(() => {
    const at = iso(o.at)
    const [w, v] = where(key)
    // once: a node that runs again on resume (the owner gate) keeps its open wait instead of starting another
    if (o.once && db.prepare(`SELECT 1 FROM trace WHERE ${w} AND type='wait' AND name=? AND end_at IS NULL`).get(v, name)) return 0
    db.prepare(`UPDATE trace SET end_at=?, ok=1 WHERE ${w} AND type='wait' AND end_at IS NULL`).run(at, v)
    return Number(
      db
        .prepare("INSERT INTO trace (ticket, type, name, at, pr) VALUES (?,?,?,?,?)")
        .run(typeof key === "string" ? 0 : key, o.wait ? "wait" : "stage", name, at, typeof key === "string" ? key : (o.pr ?? null)).lastInsertRowid,
    )
  }, 0)
}
/** A shipped or declined ticket waits on nothing: its open waits end now. */
export function closeWaits(db: DB, ticket: number) {
  safe(() => db.prepare("UPDATE trace SET end_at=?, ok=1 WHERE ticket=? AND type='wait' AND end_at IS NULL").run(iso(), ticket), null)
}
/** A stage of this ticket has started and not ended (waits do not count). */
export const openStage = (db: DB, ticket: number) => safe(() => !!db.prepare("SELECT 1 FROM trace WHERE ticket=? AND type='stage' AND end_at IS NULL").get(ticket), false)
/** "build attempt 3": base plus one more than the ticket's earlier stages of that base. */
export const nth = (db: DB, key: Key | null | undefined, base: string) =>
  `${base} ${
    safe(() => {
      const [w, v] = where(key ?? 0)
      return (db.prepare(`SELECT COUNT(*) n FROM trace WHERE ${w} AND type='stage' AND name LIKE ?`).get(v, `${base} %`) as { n: number }).n
    }, 0) + 1
  }`
/** A failed step's reason in plain words. A bare verdict ("Blocked", "fail") gets the decisive line of the step's own output after it. */
export function stageReason(why: string | null | undefined, output?: string | null): string | null {
  if (!why) return null
  if (why.trim().split(/\s+/).length > 2 || !output?.trim()) return why
  const line = errorLine(output)
  return line && line !== why.trim() ? `${why.trim()}: ${line}` : why
}
export function stageEnd(db: DB, id: number, ok: boolean, reason?: string | null, at?: number) {
  if (id) safe(() => db.prepare("UPDATE trace SET end_at=?, ok=?, reason=? WHERE id=? AND end_at IS NULL").run(iso(at), ok ? 1 : 0, reason ? reason.slice(0, 500) : null, id), null)
}
/** One of Dobby's own decisions (gate pick, Jev score, credit routing, hold, guard deny, scrub, merge). Same what+reason as the ticket's last decision = not repeated. */
export function traceDecision(db: DB, key: Key | null | undefined, what: string, reason: string, at?: number) {
  if (!key) return
  safe(() => {
    const [w, v] = where(key)
    const last = db.prepare(`SELECT name, reason FROM trace WHERE ${w} AND type='decision' ORDER BY id DESC LIMIT 1`).get(v) as { name: string; reason: string } | undefined
    const r = reason.slice(0, 500)
    if (last?.name === what && last.reason === r) return
    db.prepare("INSERT INTO trace (ticket, type, name, at, end_at, ok, reason, pr) VALUES (?,?,?,?,?,1,?,?)").run(
      typeof key === "string" ? 0 : key,
      "decision",
      what,
      iso(at),
      iso(at),
      r,
      typeof key === "string" ? key : null,
    )
  }, null)
}
/**
 * The guard hook's lines (DOBBY_GUARD_LOG, one JSON per line) become decisions; the file is removed. A deny line has a reason, an
 * allowed call has none; both are counted per role (the run kind) per day in kv `guard:<day>:<role>` = "calls,denied" (guardRates).
 */
export function guardDenials(db: DB, ticket: Key | null | undefined, file: string, role = "") {
  const text = safe(() => readFileSync(file, "utf8"), "")
  safe(() => rmSync(file, { force: true }), null)
  for (const l of text.split("\n")) {
    const d = safe(() => JSON.parse(l) as { at?: string; tool?: string; reason?: string }, null)
    if (!d) continue
    if (role)
      safe(() => {
        const k = `guard:${zonedDay(d.at ? Date.parse(d.at) : Date.now())}:${role}`
        const [c, x] = (kvGet(db, k) ?? "0,0").split(",").map(Number)
        kvSet(db, k, `${c + 1},${x + (d.reason ? 1 : 0)}`)
      }, null)
    if (d.reason) traceDecision(db, ticket, "guard deny", `${d.tool ?? "Bash"}: ${d.reason}`, d.at ? Date.parse(d.at) : undefined)
  }
}
/** The Read dedupe hook's hit lines (DOBBY_READ_LOG, bin/read-hook.mjs) become one decision with the count; the file is removed. */
export function readDedupes(db: DB, ticket: Key | null | undefined, file: string) {
  const text = safe(() => readFileSync(file, "utf8"), "")
  safe(() => rmSync(file, { force: true }), null)
  const hits = text
    .split("\n")
    .flatMap((l) => safe(() => [JSON.parse(l) as { file?: string }], []))
    .filter((h) => h.file)
  if (hits.length)
    traceDecision(
      db,
      ticket,
      "read dedupe",
      `${hits.length} repeat Read${hits.length === 1 ? "" : "s"} of an unchanged file answered without the text (${[...new Set(hits.map((h) => h.file!.split("/").pop()))].slice(0, 5).join(", ")})`,
    )
}
/** Guard Bash calls and refusals per role on one day (default today), roles with no calls left out. */
export function guardRates(db: DB, day = zonedDay()): { role: string; calls: number; denied: number; pct: number }[] {
  const rows = safe(() => db.prepare("SELECT k, v FROM kv WHERE k LIKE ?").all(`guard:${day}:%`) as { k: string; v: string }[], [])
  return rows
    .map(({ k, v }) => {
      const [calls, denied] = v.split(",").map(Number)
      return { role: k.slice(`guard:${day}:`.length), calls, denied, pct: calls ? Math.round((100 * denied) / calls) : 0 }
    })
    .filter((x) => x.calls > 0)
    .sort((a, b) => a.role.localeCompare(b.role))
}
/** A refusal's reason with the command cut to its first word, so the same kind of refusal groups: "`cat a/b.ts` is not in ..." -> "`cat` is not in ...". */
const kindOf = (reason: string) =>
  reason
    .replace(/^\w+: Dobby guard: /, "")
    .replace(/\(`[^`]*`\)$/, "")
    .replace(/`(\S+)[^`]*`/g, "`$1`")
    .trim()
/**
 * Guard refusals of the last `days` days (trace decisions "guard deny"), counted per role (the kind of the ticket's next run record), project and reason kind,
 * most frequent first; plus the totals for refusals per ticket (ticket 2327's measure).
 */
export function guardReport(db: DB, days = 7, now = Date.now()) {
  const rows = safe(
    () =>
      db
        .prepare(`SELECT d.ticket, d.reason, t.project,
      COALESCE((SELECT r.kind FROM runs r WHERE r.ticket=d.ticket AND r.at>=d.at ORDER BY r.at LIMIT 1), '?') AS role
    FROM trace d LEFT JOIN tickets t ON t.id=d.ticket WHERE d.type='decision' AND d.name='guard deny' AND d.ticket>0 AND d.at>=?`)
        .all(iso(now - days * 864e5)) as { ticket: number; reason: string; project: string | null; role: string }[],
    [],
  )
  const by = new Map<string, { role: string; project: string; reason: string; n: number }>()
  for (const r of rows) {
    const reason = kindOf(r.reason),
      k = `${r.role}\0${r.project}\0${reason}`
    by.set(k, { role: r.role, project: r.project ?? "?", reason, n: (by.get(k)?.n ?? 0) + 1 })
  }
  const tickets = new Set(rows.map((r) => r.ticket)).size
  return { refusals: rows.length, tickets, perTicket: tickets ? Math.round((10 * rows.length) / tickets) / 10 : 0, top: [...by.values()].sort((a, b) => b.n - a.n) }
}
export function guardReportText(db: DB, days = 7, top = 20): string {
  const r = guardReport(db, days)
  if (!r.refusals) return `No guard refusals in the last ${days} days.`
  return [
    `Guard refusals, last ${days} days: ${r.refusals} over ${r.tickets} tickets (${r.perTicket} per ticket)`,
    ...r.top.slice(0, top).map((x) => `${String(x.n).padStart(5)}  ${x.role} / ${x.project}: ${x.reason.slice(0, 140)}`),
  ].join("\n")
}
/** A comment to a public repo had private words replaced: a decision on the ticket that owns the PR (found by the PR URL in its note). */
export function traceScrub(db: DB, path: string) {
  const m = path.match(/repos\/([\w.-]+\/[\w.-]+)\/(?:pulls|issues)\/(\d+)/)
  if (!m) return
  const t = safe(() => db.prepare("SELECT id FROM tickets WHERE note LIKE ? ORDER BY id DESC LIMIT 1").get(`%${m[1]}/pull/${m[2]}%`) as { id: number } | undefined, undefined)
  traceDecision(db, t?.id, "privacy scrub", `private words replaced in a comment to public ${m[1]}`)
  traceDecision(db, `${m[1]}#${m[2]}`, "privacy scrub", "private words replaced in a comment to this PR") // a PR no ticket made has its own review trace
}

type ToolCall = { name: string; at: string; ms: number | null; ok: boolean | null; denied: string | null; input?: string }
type ModelCall = { at: string; model: string; kind: string | null; in: number | null; out: number | null; cache: number | null; usd: number; ms: number | null; tools: ToolCall[]; prompt?: string }
type Stage = { name: string; start: string; end: string | null; ms: number; usd: number; ok: boolean | null; reason: string | null; wait: boolean; calls: ModelCall[]; pr?: string; link?: string }
type Decision = { at: string; what: string; reason: string }
/** id 0 and pr set = a review's own trace. */
export type Trace = { id: number; pr?: string; title: string; status: string; running: boolean; ms: number; usd: number; stages: Stage[]; decisions: Decision[] }

type TRow = {
  at: string
  session_id: string | null
  kind: string | null
  event: string
  model: string | null
  tool_name: string | null
  success: number | null
  duration_ms: number | null
  decision: string | null
  decision_source: string | null
  cost_usd: number | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  content?: string | null
}
const OPEN = new Set(["ready", "running", "fixing", "approval"])
const ms = (a: string, b: string) => Math.max(0, Date.parse(b) - Date.parse(a))

/** The whole tree for one ticket, stages oldest first. null = no such ticket. content = include prompts and tool inputs (trace.content). */
export function ticketTrace(db: DB, id: number, o: { now?: number; content?: boolean } = {}): Trace | null {
  const t = db.prepare("SELECT id, title, status, created_at FROM tickets WHERE id=?").get(id) as { id: number; title: string; status: string; created_at: string } | undefined
  if (!t) return null
  return tree(db, id, t, o)
}
/** One review's trace: the PR, one tree per review round (gate pick, model calls with tools, proof, coverage, verdict). null = nothing traced for it. */
export function reviewTrace(db: DB, pr: string, o: { now?: number; content?: boolean } = {}): Trace | null {
  const has = safe(() => db.prepare("SELECT 1 FROM trace WHERE ticket=0 AND pr=?").get(pr), undefined)
  if (!has) return null
  const title = safe(
    () =>
      (db.prepare("SELECT title FROM reviews WHERE repo=? AND pr=? AND title IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(pr.split("#")[0], Number(pr.split("#")[1])) as { title: string } | undefined)
        ?.title,
    undefined,
  )
  return tree(db, pr, { id: 0, title: title ?? "", status: "reviewed", created_at: "" }, o)
}
function tree(db: DB, key: Key, t: { id: number; title: string; status: string; created_at: string }, o: { now?: number; content?: boolean }): Trace {
  const review = typeof key === "string"
  const now = iso(o.now)
  const [w, v] = where(key)
  const rows = db.prepare(`SELECT type, name, at, end_at, ok, reason, pr FROM trace WHERE ${w} ORDER BY at, id`).all(v) as {
    type: string
    name: string
    at: string
    end_at: string | null
    ok: number | null
    reason: string | null
    pr: string | null
  }[]
  const stages: Stage[] = rows
    .filter((r) => r.type !== "decision")
    .map((r) => ({
      name: r.name,
      start: r.at,
      end: r.end_at,
      ms: 0,
      usd: 0,
      ok: r.end_at ? !!r.ok : null,
      reason: r.reason,
      wait: r.type === "wait",
      calls: [],
      ...(!review && r.pr ? { pr: r.pr } : {}),
    }))
  const decisions = rows.filter((r) => r.type === "decision").map((r) => ({ at: r.at, what: r.name, reason: r.reason ?? "" }))
  const inside = (s: Stage, a: string, b = a) => s.start <= a && b <= (s.end ?? now)
  // runs and steps no traced stage covers (older tickets, or work outside the graph) become closed stages of their own
  const tl = review ? [] : timeline(db, t.id)
  const explicit = [...stages]
  for (const r of tl)
    if (!explicit.some((s) => !s.wait && inside(s, r.start ?? r.at, r.at)))
      stages.push({ name: r.kind, start: r.start ?? r.at, end: r.at, ms: 0, usd: 0, ok: r.ok, reason: r.reason, wait: false, calls: [] })
  stages.sort((a, b) => a.start.localeCompare(b.start))
  if (!review && stages.length && t.created_at < stages[0].start && stages[0].name !== "queued")
    stages.unshift({ name: "queued", start: t.created_at, end: stages[0].start, ms: 0, usd: 0, ok: true, reason: null, wait: true, calls: [] })
  // the innermost stage open at time a: the latest one that started by then and had not ended
  // a review's first call (the gate's pick) runs before its round starts: it belongs to the next round, not the one before
  const home = (a: string) =>
    [...stages].reverse().find((s) => !s.wait && inside(s, a)) ??
    (review ? (stages.find((s) => !s.wait && s.start >= a) ?? [...stages].reverse().find((s) => !s.wait)) : ([...stages].reverse().find((s) => !s.wait && s.start <= a) ?? stages.find((s) => !s.wait)))
  // a review's own model calls (tagged with its pr) are in its review trace, not in the ticket's
  const tel = db
    .prepare(
      `SELECT at, session_id, kind, event, model, tool_name, success, duration_ms, decision, decision_source, cost_usd, input_tokens, output_tokens, cache_read_tokens${o.content ? ", content" : ""} FROM telemetry WHERE ${review ? "pr=?" : "ticket=? AND pr IS NULL"} ORDER BY at, id`,
    )
    .all(key) as TRow[]
  const bySession = new Map<string, ModelCall[]>()
  const prompt = new Map<string, string>()
  const guard = decisions.filter((d) => d.what === "guard deny")
  for (const r of tel) {
    const sk = r.session_id ?? ""
    if (r.event === "user_prompt") {
      if (o.content && r.content) prompt.set(sk, r.content)
      continue
    }
    if (r.event === "api_request") {
      const c: ModelCall = {
        at: r.at,
        model: r.model ?? "–",
        kind: r.kind,
        in: r.input_tokens,
        out: r.output_tokens,
        cache: r.cache_read_tokens,
        usd: r.cost_usd ?? 0,
        ms: r.duration_ms,
        tools: [],
        ...(o.content && prompt.has(sk) ? { prompt: prompt.get(sk) } : {}),
      }
      prompt.delete(sk)
      home(r.at)?.calls.push(c)
      bySession.set(sk, [...(bySession.get(sk) ?? []), c])
      continue
    }
    if (r.event !== "tool_result" && !(r.event === "tool_decision" && r.decision === "reject")) continue
    const calls = bySession.get(sk) ?? []
    const owner = calls[calls.length - 1]
    if (!owner) continue // a tool call before its session's first model call: nothing to hang it on
    const g = r.event === "tool_decision" ? guard.find((d) => Math.abs(ms(d.at, r.at)) < 120_000 && d.reason.startsWith(`${r.tool_name ?? ""}:`)) : undefined
    owner.tools.push({
      name: r.tool_name ?? "–",
      at: r.at,
      ms: r.duration_ms,
      ok: r.event === "tool_decision" ? false : r.success == null ? null : !!r.success,
      denied: r.event === "tool_decision" ? (g ? g.reason.replace(/^[^:]*:\s*/, "") : `by ${r.decision_source ?? "a rule"}`) : null,
      ...(o.content && r.content ? { input: r.content } : {}),
    })
  }
  // runs and steps with no telemetry call in their stage stand in as one model call each (API-credit runs, telemetry off, older tickets)
  for (const r of tl) {
    const s = home(r.start ?? r.at)
    if (!s || s.calls.some((c) => !c.model.startsWith("run:"))) continue
    s.calls.push({ at: r.start ?? r.at, model: `run:${r.model ?? r.kind}`, kind: r.kind, in: null, out: r.out, cache: null, usd: r.usd ?? 0, ms: r.ms, tools: [] })
  }
  for (const s of stages) {
    s.calls.forEach((c) => {
      if (c.model.startsWith("run:")) c.model = c.model.slice(4)
    })
    s.ms = ms(s.start, s.end ?? now)
    // a finished run's own cost is the full one; telemetry is what arrived so far
    // a run counts in its innermost stage only: a merge that waits on its review does not pay for the review again
    const runs = tl.filter((r) => home(r.start ?? r.at) === s).reduce((a, r) => a + (r.usd ?? 0), 0)
    s.usd = s.wait
      ? 0
      : Math.max(
          runs,
          s.calls.reduce((a, c) => a + c.usd, 0),
        )
  }
  // a ticket's review round is one line that links to the review's own trace
  const rt = new Map<string, Trace | null>()
  for (const s of stages)
    if (s.pr) {
      const r = (rt.get(s.pr) ?? (rt.set(s.pr, reviewTrace(db, s.pr, { now: o.now })), rt.get(s.pr)))?.stages.filter((x) => x.name.startsWith("review round"))[
        stages.filter((x) => x.pr === s.pr && x.start < s.start).length
      ]
      s.link = `${s.name}${r ? `: ${r.end === null ? "running" : r.ok ? (r.reason ?? "ok") : `failed: ${(r.reason ?? "").split("\n")[0].slice(0, 120)}`}` : ""} -> dobby trace ${s.pr}`
    }
  const first = stages[0]?.start,
    last = stages.reduce((m, s) => ((s.end ?? now) > m ? (s.end ?? now) : m), first ?? now)
  const open = stages.some((s) => s.end === null)
  return {
    id: t.id,
    ...(review ? { pr: key } : {}),
    title: t.title,
    status: review ? (open ? "reviewing" : "reviewed") : t.status,
    running: (review || OPEN.has(t.status)) && open,
    ms: first ? ms(first, last) : 0,
    usd: stages.reduce((a, s) => a + s.usd, 0),
    stages,
    decisions,
  }
}

// ---- terminal ---------------------------------------------------------------------------------------------------------------
const span = (n: number) => {
  const s = Math.round(n / 1000)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
const usd = (n: number) => `$${n.toFixed(2)}`
const tok = (n: number | null) => (n == null ? "–" : String(n))
const hhmm = (a: string, tz?: string) => safe(() => new Date(a).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz }), a.slice(11, 16))

/** One line per tree node, in order: stages and decisions by time, each stage's model calls and their tool calls under it. key = stable id for --follow. */
export function traceLines(tr: Trace, o: { tz?: string } = {}): { key: string; line: string }[] {
  type Item = { at: string; s?: Stage; d?: Decision }
  const items: Item[] = [...tr.stages.map((s) => ({ at: s.start, s })), ...tr.decisions.map((d) => ({ at: d.at, d }))].sort((a, b) => a.at.localeCompare(b.at))
  const out: { key: string; line: string }[] = []
  items.forEach((it, i) => {
    const lastTop = i === items.length - 1
    const bar = lastTop ? "   " : "│  "
    if (it.d) {
      out.push({ key: `d:${it.d.at}:${it.d.what}`, line: `${lastTop ? "└─" : "├─"} Decision · ${it.d.what}: ${it.d.reason}` })
      return
    }
    const s = it.s!
    if (s.link) {
      out.push({ key: `s:${s.start}:${s.name}:${s.end ? "end" : "open"}`, line: `${lastTop ? "└─" : "├─"} ${s.link}` })
      return
    }
    const state =
      s.end === null
        ? s.wait
          ? `waiting · ${span(s.ms)}`
          : `running · ${span(s.ms)} · ${usd(s.usd)} so far`
        : s.wait
          ? "wait"
          : s.ok
            ? s.reason
              ? `ok: ${s.reason.split("\n")[0].slice(0, 120)}`
              : "ok"
            : `failed${s.reason ? `: ${s.reason.split("\n")[0].slice(0, 120)}` : ""}`
    out.push({
      key: `s:${s.start}:${s.name}:${s.end ? "end" : "open"}`,
      line: `${lastTop ? "└─" : "├─"} ${s.name}  ${hhmm(s.start, o.tz)}  ${s.end === null ? "" : `${span(s.ms)}  ${usd(s.usd)}  `}${state}`,
    })
    s.calls.forEach((c, j) => {
      const lastCall = j === s.calls.length - 1
      out.push({
        key: `c:${c.at}:${c.model}`,
        line: `${bar}${lastCall ? "└─" : "├─"} ${c.model}  in ${tok(c.in)} / out ${tok(c.out)} / cache ${tok(c.cache)}  ${usd(c.usd)}  ${c.ms == null ? "–" : span(c.ms)}`,
      })
      c.tools.forEach((x, k) =>
        out.push({
          key: `t:${x.at}:${x.name}:${k}`,
          line: `${bar}${lastCall ? "   " : "│  "}${k === c.tools.length - 1 ? "└─" : "├─"} ${x.name}  ${x.ms == null ? "–" : `${Math.round(x.ms)} ms`}  ${x.denied ? `denied: ${x.denied}` : x.ok === false ? "failed" : "ok"}`,
        }),
      )
    })
  })
  return out
}
/** The totals block: one line per stage name (attempts and rounds keep their own), then the ticket. */
function traceTotals(tr: Trace): string[] {
  const w = Math.max(5, ...tr.stages.map((s) => s.name.length))
  return ["Totals", ...tr.stages.map((s) => `  ${s.name.padEnd(w)}  ${span(s.ms).padStart(7)}  ${usd(s.usd)}`), `  ${tr.stages.length} stages · ${span(tr.ms)} · ${usd(tr.usd)}`]
}
const headOf = (tr: Trace) => (tr.pr ? `${tr.pr}${tr.title ? ` ${tr.title}` : ""} · ${tr.status}` : `#${tr.id} ${tr.title} · ${tr.status}`)
export function renderTrace(tr: Trace, o: { tz?: string } = {}): string {
  const head = headOf(tr)
  if (!tr.stages.length && !tr.decisions.length) return `${head}\nNo trace yet. Stages appear here when Dobby starts work.`
  return [head, ...traceLines(tr, o).map((l) => l.line), "", ...traceTotals(tr)].join("\n")
}

/** `dobby trace <id | owner/repo#n> [--follow]`: prints the tree; follow prints new lines as they arrive and stops once the ticket is shipped or declined
 *  (a review: once its round is over). Returns the exit code. */
export async function traceCommand(
  db: DB,
  target: number | string,
  o: { write: (s: string) => void; follow?: boolean; tz?: string; content?: boolean; everyMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<number> {
  const pr = typeof target === "string" && PR.test(target) ? target : null
  const id = Number(target)
  const load = () => (pr ? reviewTrace(db, pr, { content: o.content }) : Number.isInteger(id) && id > 0 ? ticketTrace(db, id, { content: o.content }) : null)
  let tr = load()
  if (!tr) {
    o.write(pr ? "There is no review trace for that pull request." : "There is no ticket with that number.")
    return 1
  }
  if (!o.follow) {
    o.write(renderTrace(tr, { tz: o.tz }))
    return 0
  }
  const seen = new Set<string>()
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  o.write(headOf(tr))
  for (;;) {
    for (const l of traceLines(tr, { tz: o.tz }))
      if (!seen.has(l.key)) {
        seen.add(l.key)
        o.write(l.line)
      }
    if (tr.status === "shipped" || tr.status === "declined" || (pr && !tr.running)) break
    await sleep(o.everyMs ?? 5000)
    tr = load() ?? tr
  }
  o.write(["", ...traceTotals(tr)].join("\n"))
  return 0
}

// ---- export (trace.export)--------------------------------------------------------------------------------------------------
const hex = (s: string, n: number) => {
  let h = ""
  for (let i = 0; h.length < n; i++) h += ((s.charCodeAt(i % s.length) * 31 + i * 7) & 255).toString(16).padStart(2, "0")
  return h.slice(0, n)
}
const nano = (a: string) => `${Date.parse(a)}000000`
const kv = (o: Record<string, string | number | null | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v != null)
    .map(([key, v]) => ({ key, value: typeof v === "number" ? (Number.isInteger(v) ? { intValue: v } : { doubleValue: v }) : { stringValue: v } }))

/** OTLP/JSON spans for one trace: the ticket, its stages, model calls (gen_ai.* attributes) and tool calls. Prompts only when content is on. */
function otlpSpans(tr: Trace, content = false, now = Date.now()) {
  const traceId = hex(`dobby-ticket-${tr.id}`, 32)
  const spans: object[] = []
  let n = 0
  const add = (parent: string | undefined, name: string, start: string, end: string, attributes: Record<string, string | number | null | undefined>, ok = true, events: object[] = []) => {
    const spanId = hex(`${tr.id}-${n++}-${name}`, 16)
    spans.push({
      traceId,
      spanId,
      ...(parent ? { parentSpanId: parent } : {}),
      name,
      startTimeUnixNano: nano(start),
      endTimeUnixNano: nano(end),
      attributes: kv(attributes),
      events,
      status: { code: ok ? 1 : 2 },
    })
    return spanId
  }
  const first = tr.stages[0]?.start ?? iso(now)
  // free text (stage and decision reasons, guard-deny commands) can carry test output, tokens or commands: sent only with trace.content
  const root = add(
    undefined,
    `ticket #${tr.id}`,
    first,
    iso(Date.parse(first) + tr.ms),
    { "dobby.ticket": tr.id, "dobby.status": tr.status, "dobby.cost_usd": tr.usd },
    tr.status !== "failed",
    tr.decisions.map((d) => ({ name: `decision: ${d.what}`, timeUnixNano: nano(d.at), attributes: kv(content ? { reason: d.reason } : {}) })),
  )
  for (const s of tr.stages) {
    const sid = add(root, s.name, s.start, s.end ?? iso(now), { "dobby.cost_usd": s.usd, "dobby.wait": s.wait ? 1 : 0, ...(content ? { "dobby.reason": s.reason } : {}) }, s.ok !== false)
    for (const c of s.calls) {
      const cid = add(sid, `model ${c.model}`, c.at, iso(Date.parse(c.at) + (c.ms ?? 0)), {
        "gen_ai.request.model": c.model,
        "gen_ai.usage.input_tokens": c.in,
        "gen_ai.usage.output_tokens": c.out,
        "gen_ai.usage.cache_read_tokens": c.cache,
        "gen_ai.usage.cost": c.usd,
        ...(content && c.prompt ? { "gen_ai.prompt": c.prompt } : {}),
      })
      for (const x of c.tools)
        add(
          cid,
          `tool ${x.name}`,
          x.at,
          iso(Date.parse(x.at) + (x.ms ?? 0)),
          { "tool.name": x.name, ...(content ? { "dobby.denied": x.denied } : x.denied ? { "dobby.denied": "denied" } : {}), ...(content && x.input ? { "tool.input": x.input } : {}) },
          x.ok !== false,
        )
    }
  }
  return { resourceSpans: [{ resource: { attributes: kv({ "service.name": "dobby" }) }, scopeSpans: [{ scope: { name: "dobby.trace" }, spans }] }] }
}

/** Send one ticket's trace to trace.export. Off (no endpoint) = nothing is sent, fetch is never called. Never throws. */
export async function exportTrace(db: DB, id: number, o: { endpoint?: string; content?: boolean; auth?: string; fetcher?: typeof fetch }): Promise<boolean> {
  if (!o.endpoint) return false
  const tr = ticketTrace(db, id, { content: !!o.content })
  if (!tr || !tr.stages.length) return false
  try {
    const r = await (o.fetcher ?? fetch)(o.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(o.auth ? { authorization: o.auth } : {}) },
      body: JSON.stringify(otlpSpans(tr, !!o.content)),
      signal: AbortSignal.timeout(15_000),
    })
    return r.ok
  } catch {
    return false
  }
}
