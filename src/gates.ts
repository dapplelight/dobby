// Build and review gates (#1703): one shape for every gate, `gates.<name>` = off | observe | enforce. observe runs the gate and records
// "would have blocked" with the reason, never blocks; enforce blocks. Plus the Verified-by stamp and the escape hatch. Deterministic: no
// model calls. Every check of a gate that is not off is a row in gate_events, which the dashboard and the standup read.
import type { z } from "zod"
import { config, type gatesSchema } from "./config.ts"
import type { DB } from "./db.ts"
import type { ARun } from "./lib.ts"
import { weakenedTests } from "./reviewer/weakened.ts"

export type Gates = z.infer<typeof gatesSchema>
export type Mode = "off" | "observe" | "enforce"
// Existing gates keep what they did (enforce); new ones start in observe. app and flows (src/appcheck.ts) only run when appStart is set.
export const GATE_NAMES = [
  "testGuard",
  "testGuardBuild",
  "checkEdits",
  "coverage",
  "proof",
  "doneWhen",
  "app",
  "flows",
  "externalCheck",
  "verify",
  "traceMisses",
  "requireCheck",
  "needsPerson",
] as const
export const GATE_DEFAULTS: Gates = {
  rerunNewTests: false,
  rerunOldTests: 1,
  allowSkipFix: false,
  flakeTicketAfter: 3,
  verifiedStamp: "pr+commit",
  testGuard: "enforce",
  testGuardBuild: "observe",
  checkEdits: "enforce",
  coverage: "enforce",
  proof: "observe",
  doneWhen: "observe",
  app: "observe",
  flows: "observe",
  externalCheck: "observe",
  verify: "observe",
  traceMisses: "observe",
  requireCheck: "observe",
  needsPerson: "observe",
  promoteAfterRuns: 20,
  promoteMaxFalseRate: 10,
  autoPromote: false,
  escapeAfterBlocks: 2,
  escapeGates: ["coverage", "doneWhen", "app", "flows", "verify"],
  sameBlockLimit: 2,
  testRenameSimilarity: 0.7,
}

/** The gates in force: defaults < config `gates` < the project's own `gates_<key>` lines. */
export const gatesFor = (project?: Partial<Gates>): Gates => ({ ...GATE_DEFAULTS, ...config().gates, ...project })

/** A project's `gates_<key>: value` front-matter lines (lists comma-separated). Unknown keys and bad values are dropped. */
export function projectGates(meta: Record<string, string>, schema: typeof gatesSchema): Partial<Gates> | undefined {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(meta)) {
    if (!k.startsWith("gates_")) continue
    const key = k.slice(6),
      raw = v.trim()
    const val =
      key === "escapeGates"
        ? raw
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
        : /^(true|false)$/.test(raw)
          ? raw === "true"
          : /^\d+(\.\d+)?$/.test(raw)
            ? Number(raw)
            : raw
    const one = schema
      .partial()
      .strict()
      .safeParse({ [key]: val })
    if (one.success) Object.assign(out, one.data)
  }
  return Object.keys(out).length ? (out as Partial<Gates>) : undefined
}

/** A gate that already had an on/off review setting: that setting on = enforce, else gates.<name> decides. */
export const switchMode = (on: boolean, mode: Mode): Mode => (on ? "enforce" : mode)

/** `Gate-escape: <gate>: <one-line reason>` in a builder's commit message or answer: the reason for that gate, or "". */
export const escapeReason = (text: string, gate: string) =>
  [...text.matchAll(/^\s*Gate-escape:\s*([\w-]+)\s*:\s*(.+?)\s*$/gim)].find((m) => m[1].toLowerCase() === gate.toLowerCase())?.[2].slice(0, 200) ?? ""

const blocks = (db: DB, gate: string, subject: string) => (db.prepare("SELECT COUNT(*) n FROM gate_events WHERE gate=? AND subject=? AND outcome='block'").get(gate, subject) as { n: number }).n

/** The line a builder is told when an escapable gate has blocked it escapeAfterBlocks times; "" before that. */
export function escapeHint(db: DB, gate: string, subject: string, g: Gates = gatesFor()) {
  return g.escapeGates.includes(gate) && blocks(db, gate, subject) >= g.escapeAfterBlocks
    ? `\nThe ${gate} gate has blocked this ${g.escapeAfterBlocks}+ times. If it is wrong here, add one line to your commit message: \`Gate-escape: ${gate}: <why, one line>\`; the next try passes and the PR is stamped excused.`
    : ""
}

export type GateCheck = { gate: string; mode: Mode; subject: string; project?: string; blocked: boolean; reason: string; escape?: string; allow?: boolean; now?: number; unavailable?: boolean }
/**
 * Decide one check of a gate and record it. Returns true when it blocks. observe never blocks ("would-block"); enforce blocks unless the
 * gate is in escapeGates, it already blocked this subject escapeAfterBlocks times and a one-line reason came with this try ("excused").
 * allow (the owner tapped Allow once on the same-block card; any gate) also excuses it, with the reason "owner allowed once".
 */
export function gate(db: DB, c: GateCheck, g: Gates = gatesFor()): boolean {
  if (c.mode === "off") return false
  // the check could not run (a setup problem, e.g. Playwright missing): recorded as "unavailable", never a would-block or a block, never a run in the false-alarm rate
  if (c.unavailable) {
    db.prepare("INSERT INTO gate_events (at, gate, mode, subject, project, outcome, reason) VALUES (?, ?, ?, ?, ?, 'unavailable', ?)").run(
      c.now ?? Date.now(),
      c.gate,
      c.mode,
      c.subject,
      c.project ?? null,
      c.reason.slice(0, 500),
    )
    return false
  }
  let outcome = !c.blocked ? "pass" : c.mode === "observe" ? "would-block" : "block"
  let reason = c.blocked ? c.reason : ""
  if (outcome === "block" && c.escape && g.escapeGates.includes(c.gate) && blocks(db, c.gate, c.subject) >= g.escapeAfterBlocks) {
    outcome = "excused"
    reason = c.escape
  }
  if (outcome === "block" && c.allow) {
    outcome = "excused"
    reason = "owner allowed once"
  }
  db.prepare("INSERT INTO gate_events (at, gate, mode, subject, project, outcome, reason) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    c.now ?? Date.now(),
    c.gate,
    c.mode,
    c.subject,
    c.project ?? null,
    outcome,
    reason.slice(0, 500),
  )
  return outcome === "block"
}

/**
 * Blocks of this gate on this subject with exactly this reason, since the owner last chose Keep blocking (kv gate:since:<subject> =
 * the newest gate_events id then). A new push after that starts the count again, so the owner is asked once per stretch.
 */
export function sameBlocks(db: DB, gate: string, subject: string, reason: string) {
  const since = Number((db.prepare("SELECT v FROM kv WHERE k=?").get(`gate:since:${subject}`) as { v: string } | undefined)?.v ?? 0)
  return (db.prepare("SELECT COUNT(*) n FROM gate_events WHERE gate=? AND subject=? AND outcome='block' AND reason=? AND id>?").get(gate, subject, reason.slice(0, 500), since) as { n: number }).n
}

export type Stamp = { tests?: string; tester?: string; review?: number; device?: string; app?: string; flows?: string; verify?: string; external?: string }
/** `Verified-by: tests=.. tester=.. review=N rounds device=.. app=.. flows=.. verify=..` (+ ` external=..` only when the project sets externalCheck; each pass | fail | excused(reason) | skipped | none), plus any other gate excused on this subject. */
export function verifiedLine(db: DB, subject: string, s: Stamp) {
  const v = (x?: string) => x || "none"
  const ex = db.prepare("SELECT gate, reason FROM gate_events WHERE subject=? AND outcome='excused' ORDER BY id").all(subject) as { gate: string; reason: string }[]
  const own = (gate: "app" | "flows" | "verify" | "externalCheck") => {
    const e = ex.findLast((x) => x.gate === gate)
    return e ? `excused(${e.reason})` : v(s[gate === "externalCheck" ? "external" : gate])
  } // app, flows and verify have their own field: no second entry for them
  const excused = ex
    .filter((e) => e.gate !== "app" && e.gate !== "flows" && e.gate !== "verify" && e.gate !== "externalCheck")
    .map((e) => ` ${e.gate}=excused(${e.reason})`)
    .join("")
  return `Verified-by: tests=${v(s.tests)} tester=${v(s.tester)} review=${s.review ? `${s.review} rounds` : "none"} device=${v(s.device)} app=${own("app")} flows=${own("flows")} verify=${own("verify")}${s.external !== undefined || ex.some((e) => e.gate === "externalCheck") ? ` external=${own("externalCheck")}` : ""}${excused}`
}
/**
 * gates.testGuardBuild: weakened-test lines (the review-time guard's own check) on the builder's diff once verify passes, no model. Records one row per check.
 * Returns the message that sends the builder back (enforce, first hit of this ticket, a rebuild left), else "": a later hit, or one with no rebuild left, is only recorded as would-block.
 */
export function buildGuard(db: DB, o: { diff: string; ticket: number; project?: string; canRebuild: boolean; gates?: Gates }) {
  const g = o.gates ?? gatesFor()
  if (g.testGuardBuild === "off") return ""
  const weak = weakenedTests(o.diff, 40, g.testRenameSimilarity)
  const first = !db.prepare("SELECT 1 FROM kv WHERE k=?").get(`testguardbuild:${o.ticket}`)
  const send = g.testGuardBuild === "enforce" && first && o.canRebuild && weak.length > 0
  gate(
    db,
    {
      gate: "testGuardBuild",
      mode: weak.length && !send ? "observe" : g.testGuardBuild,
      subject: `ticket:${o.ticket}`,
      project: o.project,
      blocked: weak.length > 0,
      reason: `${weak.length} weakened test line(s): ${weak.join("; ").slice(0, 300)}`,
    },
    g,
  )
  if (!send) return ""
  db.prepare("INSERT OR IGNORE INTO kv VALUES (?, '1')").run(`testguardbuild:${o.ticket}`)
  return `Test guard: this diff removes, skips or loosens tests. Put each one back. If a test is truly wrong, leave it as it was and say why in your final answer.\n${weak.join("\n")}`
}

/** Store a ticket's stamp (tickets.verified, queryable) and return it. */
export function stampTicket(db: DB, ticket: number, s: Stamp) {
  const line = verifiedLine(db, `ticket:${ticket}`, s)
  db.prepare("UPDATE tickets SET verified=? WHERE id=?").run(line, ticket)
  return line
}

/** The ticket's stored stamp with today's review rounds and excused gates (a PR that lands after fix rounds); "" when it has none. */
export function restamp(db: DB, ticket: number, rounds: number) {
  const old = (db.prepare("SELECT verified FROM tickets WHERE id=?").get(ticket) as { verified: string | null } | undefined)?.verified
  if (!old) return ""
  const field = (k: string) => old.match(new RegExp(`\\b${k}=(\\w+\\([^)]*\\)|\\S+)`))?.[1]
  return stampTicket(db, ticket, {
    tests: field("tests"),
    tester: field("tester"),
    review: rounds,
    device: field("device"),
    app: field("app"),
    flows: field("flows"),
    verify: field("verify"),
    external: field("external"),
  })
}
/** Review rounds a PR had (one per reviewed head). */
export const reviewRounds = (db: DB, repo: string, pr: number) => (db.prepare("SELECT COUNT(*) n FROM reviews WHERE repo=? AND pr=?").get(repo, pr) as { n: number }).n
/** Put the final stamp in the PR body (it was opened with review=none): replaces the Verified-by line, or appends one when the body has none. Best effort: a failed edit never blocks the merge. */
export async function stampPrBody(run: ARun, repo: string, pr: number, line: string, g: Gates = gatesFor()) {
  if (g.verifiedStamp === "off" || !line) return
  const v = await run("gh", ["pr", "view", String(pr), "-R", repo, "--json", "body", "-q", ".body"])
  if (!v.ok) return
  const body = v.out.replace(/\n$/, "")
  const next = /^Verified-by:.*$/m.test(body) ? body.replace(/^Verified-by:.*$/m, () => line) : `${body}\n\n${line}`
  if (next !== body) await run("gh", ["pr", "edit", String(pr), "-R", repo, "--body", next])
}
/** `gh pr merge` flags plus the stamp as the merge commit body, with verifiedStamp pr+commit (a rebase merge has no commit body to set). */
export const stampMerge = (flags: string[], line: string, g: Gates = gatesFor()) => (g.verifiedStamp === "pr+commit" && line && !flags.includes("--rebase") ? [...flags, "--body", line] : flags)

/** One plain line for the dashboard and the standup: observe-mode "would have blocked" counts per gate since `since`, and the gates ready for enforce; "" when neither. */
export function gatesLine(db: DB, since: number, g: Gates = gatesFor()) {
  const rows = db.prepare("SELECT gate, COUNT(*) n FROM gate_events WHERE outcome='would-block' AND at>=? GROUP BY gate ORDER BY n DESC, gate").all(since) as { gate: string; n: number }[]
  const ready = promotions(db, g).map((p) => `${p.gate} (${p.runs} runs, ${p.falseRate}% false alarms)`)
  return [rows.length ? `would have blocked: ${rows.map((r) => `${r.gate} ${r.n}`).join(", ")}` : "", ready.length ? `ready to enforce: ${ready.join(", ")}` : ""].filter(Boolean).join("; ")
}

/**
 * Observe-mode gates ready for enforce: at least promoteAfterRuns observed checks and a false-alarm rate at or under promoteMaxFalseRate.
 * A false alarm = a "would have blocked" on a ticket that shipped anyway, or on a PR with no ticket.
 * ponytail: shipped is taken as fine; a later revert or bug ticket is not traced back. Use misses (src/misses.ts) when that matters.
 */
export function promotions(db: DB, g: Gates = gatesFor()) {
  const out: { gate: string; runs: number; falseRate: number }[] = []
  for (const name of GATE_NAMES) {
    if (g[name] !== "observe") continue
    const r = db
      .prepare(
        `SELECT COUNT(*) runs, COALESCE(SUM(outcome='would-block' AND COALESCE((SELECT status FROM tickets WHERE 'ticket:' || id = subject), 'shipped')='shipped'), 0) bad FROM gate_events WHERE gate=? AND mode='observe' AND outcome!='unavailable'`,
      )
      .get(name) as { runs: number; bad: number }
    const falseRate = r.runs ? (100 * r.bad) / r.runs : 0
    if (r.runs >= g.promoteAfterRuns && falseRate <= g.promoteMaxFalseRate) out.push({ gate: name, runs: r.runs, falseRate: Math.round(falseRate) })
  }
  return out
}

/**
 * `dobby gates [days]`: per project and gate, the mode in force, checks, would-block count, false-alarm rate (the promotions() rule: a would-block on a ticket that shipped anyway,
 * or on a PR with no ticket, over the observed checks) and the checks that could not run ("unavailable"), over the last `days`. `forProject` = a project's gates; one project with `only`.
 */
export function gatesText(db: DB, days: number, forProject: (project: string) => Gates = () => gatesFor(), only?: string, now = Date.now()) {
  const rows = db
    .prepare(`SELECT COALESCE(project, '(no project)') project, gate,
      COALESCE(SUM(outcome!='unavailable'), 0) checks, COALESCE(SUM(outcome='would-block'), 0) wb, COALESCE(SUM(outcome='unavailable'), 0) off,
      COALESCE(SUM(mode='observe' AND outcome='would-block' AND COALESCE((SELECT status FROM tickets WHERE 'ticket:' || id = subject), 'shipped')='shipped'), 0) bad,
      COALESCE(SUM(mode='observe' AND outcome!='unavailable'), 0) obs
    FROM gate_events WHERE at>=? AND (? IS NULL OR project=?) GROUP BY 1, 2 ORDER BY 1, wb DESC, 2`)
    .all(now - days * 86_400_000, only ?? null, only ?? null) as { project: string; gate: string; checks: number; wb: number; off: number; bad: number; obs: number }[]
  if (!rows.length) return `No gate checks in the last ${days} days${only ? ` for ${only}` : ""}.`
  return [
    `Gates, last ${days} days (mode, checks, would-block, false-alarm rate, could not run):`,
    ...rows.map((r) => {
      const mode = (forProject(r.project)[r.gate as (typeof GATE_NAMES)[number]] ?? "?") as string
      return `${r.project}: ${r.gate} ${mode}, ${r.checks} checks, would-block ${r.wb}, false ${r.obs ? `${Math.round((100 * r.bad) / r.obs)}%` : "n/a"}${r.off ? `, unavailable ${r.off}` : ""}`
    }),
  ].join("\n")
}
