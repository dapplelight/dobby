// The reviewer's answer: types, parsing the model's JSON, merging chunk reports, and which findings sit on diff lines. Node only.
import type { Proof } from "./proof.ts"
import { mergeCheck, readCheck, type Extra, type Req } from "./ticket.ts"

// preexisting = the same bug is on the base too (the PR did not add it): it never blocks and is not counted against the builder
export type Severity = "high" | "medium" | "low" | "preexisting"
export type Finding = {
  path: string
  line: number
  side: "RIGHT"
  severity: Severity
  problem: string
  trigger: string
  fix: string
  suggestion?: string
  proof?: Proof
  unverified?: boolean
  also?: { path: string; line: number }[]
} // also: the other places with the same problem text (mergeSameProblem); proof / unverified: only with review.proof on (src/reviewer/proof.ts)
// carried: on a re-review (review.carryOpenFindings), the reviewer's word on each of last round's open findings (id = the findings row)
export type Report = {
  summary: string
  changes: { path: string; change: string }[]
  risk: string
  findings: Finding[]
  owner: string[]
  check?: { requirements: Req[]; extra: Extra[] }
  carried?: { id: number; open: boolean }[]
}
export const SEV: Record<Severity, number> = { high: 0, medium: 1, low: 2, preexisting: 3 }
/** Only high and medium findings fail a review. */
export const blocks = (sev: string) => sev === "high" || sev === "medium"

/** A path from a review is data: never absolute, never up a directory. Anything else is dropped before it is stored or shown. */
export const safePath = (p: string) => !!p && !p.startsWith("/") && !p.includes("\0") && !p.split(/[\\/]/).includes("..")

/** The other places of a merged finding (its `also` column), safe paths only, as [{path, line}]. */
export function alsoOf(also: string | null | undefined): { path: string; line: number }[] {
  try {
    return (JSON.parse(also || "[]") as { path: string; line: number }[]).filter((a) => a && safePath(a.path) && Number.isInteger(a.line))
  } catch {
    return []
  }
}
/** ` Also on: a:1, b:2` for a fix-round line, "" for a finding on one line. */
export const alsoText = (also: string | null | undefined) => {
  const a = alsoOf(also)
  return a.length ? ` Also on: ${a.map((x) => `${x.path}:${x.line}`).join(", ")}` : ""
}

/** The reviewer's JSON: the last ```json block, else the outermost braces. Highest severity first, at most `max` (0 = all). null = unreadable. */
export function parseReport(text: string, max = 0): Report | null {
  try {
    let j = jsonBody(text)
    if (Array.isArray(j)) j = { findings: j } // a bare findings list (Claude Code's /code-review answers this way)
    if (!j || typeof j !== "object") return null
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []) as Record<string, unknown>[]
    // An answer without a findings list is unreadable, not clean: a half-read answer used to pass the PR with no comments
    if (!Array.isArray(j.findings)) return null
    const raw = (j.findings as unknown[]).filter((x) => x && typeof x === "object") as Record<string, unknown>[]
    const sev = (v: unknown) => {
      const x = String(v ?? "")
        .toLowerCase()
        .replace(/^pre[-_ ]existing$/, "preexisting")
      return x === "critical" || x === "blocker" ? "high" : Object.hasOwn(SEV, x) ? (x as Severity) : "medium"
    }
    const read = raw
      .map((f) => ({ path: f.path ?? f.file, line: Number(f.line), problem: f.problem ?? f.summary ?? f.title, trigger: f.trigger ?? f.failure_scenario, f }))
      .filter((f) => typeof f.path === "string" && Number.isInteger(f.line) && f.line > 0 && typeof f.problem === "string")
    if (!read.length && (j.findings as unknown[]).length) return null // findings given but none readable (other key names, string lines): not a clean pass
    const findings = read
      .map(({ path, line, problem, trigger, f }): Finding => ({
        path: path as string,
        line,
        side: "RIGHT",
        severity: sev(f.severity),
        problem: String(problem),
        trigger: String(trigger ?? ""),
        fix: String(f.fix ?? ""),
        ...(typeof f.suggestion === "string" && f.suggestion.trim() ? { suggestion: f.suggestion } : {}),
      }))
      .sort((a, b) => SEV[a.severity] - SEV[b.severity])
      .slice(0, max || undefined)
    const check = readCheck(j)
    const carried = list(j.carried)
      .filter((c) => Number.isInteger(c.id))
      .map((c) => ({ id: c.id as number, open: String(c.status ?? "").toLowerCase() !== "fixed" }))
    return {
      summary: String(j.summary ?? ""),
      risk: String(j.risk ?? ""),
      findings,
      owner: (Array.isArray(j.owner) ? j.owner : []).map(String).slice(0, 3),
      ...(check.requirements.length || check.extra.length ? { check } : {}),
      ...(carried.length ? { carried } : {}),
      changes: list(j.changes)
        .filter((c) => typeof c.path === "string")
        .map((c) => ({ path: c.path as string, change: String(c.change ?? "") })),
    }
  } catch {
    return null
  }
}

/**
 * The JSON in an answer: the last ```json block, else the outermost braces. A block can hold ``` inside a string (a quoted ticket line),
 * so each later fence is tried as its end until one parses. Throws when nothing parses.
 */
function jsonBody(text: string): any {
  // JSON.parse's any: the caller checks the shape
  const opens = [...text.matchAll(/```json\w*\s*\n/gi)].map((m) => m.index! + m[0].length)
  for (const start of opens.reverse()) {
    for (let end = text.indexOf("```", start); end >= 0; end = text.indexOf("```", end + 3)) {
      try {
        return JSON.parse(text.slice(start, end))
      } catch {}
    }
  }
  return JSON.parse(text.slice(Math.min(...["{", "["].map((c) => text.indexOf(c)).filter((i) => i >= 0)), Math.max(text.lastIndexOf("}"), text.lastIndexOf("]")) + 1))
}

/** One report from several chunk reports, ranked and capped at `max` again (0 = all). Any unreadable chunk makes the whole thing unreadable (fails), since that chunk was not reviewed. */
export function mergeReports(reports: (Report | null)[], max = 0): Report | null {
  if (!reports.length || reports.some((r) => !r)) return null
  const rs = reports as Report[]
  return {
    summary: rs
      .map((r) => r.summary.trim())
      .filter(Boolean)
      .join("\n"),
    risk: [...new Set(rs.map((r) => r.risk).filter(Boolean))].join("; "),
    changes: rs.flatMap((r) => r.changes),
    findings: rs
      .flatMap((r) => r.findings)
      .sort((a, b) => SEV[a.severity] - SEV[b.severity])
      .slice(0, max || undefined),
    owner: rs.find((r) => r.owner.length)?.owner ?? [],
    ...(rs.some((r) => r.check) ? { check: mergeCheck(rs.map((r) => r.check ?? { requirements: [], extra: [] })) } : {}),
    ...(rs.some((r) => r.carried) ? { carried: rs.flatMap((r) => r.carried ?? []) } : {}),
  }
}

/** New-side line numbers a review comment can sit on, per file, from a unified diff (added and context lines inside hunks; with addedOnly, just the added lines). */
export function diffLines(diff: string, addedOnly = false) {
  const out = new Map<string, Set<number>>()
  let file: Set<number> | undefined
  let n = 0,
    inHunk = false
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      file = undefined
      inHunk = false
      continue
    }
    if (!inHunk && l.startsWith("+++ ")) {
      file = new Set()
      out.set(l.slice(4).replace(/^b\//, ""), file)
      continue
    }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (h && file) {
      n = Number(h[1])
      inHunk = true
      continue
    }
    if (!inHunk || !file) continue
    if (l[0] === "+") file.add(n++)
    else if (l[0] === " ") {
      if (!addedOnly) file.add(n)
      n++
    }
  }
  return out
}

/**
 * One finding per problem: findings of one review with the same problem text (case and spacing aside) become the first of them, the others' places in `also`,
 * at the most severe of their severities. Order kept; a place already listed is not added twice. A finding with no problem text or no path is never merged.
 */
export function mergeSameProblem(list: Finding[]): Finding[] {
  const by = new Map<string, Finding>(),
    out: Finding[] = []
  for (const f of list) {
    const k = f.path ? f.problem.replace(/\s+/g, " ").trim().toLowerCase() : ""
    const first = k ? by.get(k) : undefined
    if (!first) {
      const c = { ...f }
      out.push(c)
      if (k) by.set(k, c)
      continue
    }
    if (SEV[f.severity] < SEV[first.severity]) first.severity = f.severity
    const known = (p: string, l: number) => (first.path === p && first.line === l) || !!first.also?.some((a) => a.path === p && a.line === l)
    for (const a of [{ path: f.path, line: f.line }, ...(f.also ?? [])]) if (!known(a.path, a.line)) (first.also ??= []).push(a)
  }
  return out
}

/** Split findings: inline (on a diff line) or outside (goes in the walkthrough). */
export function placeFindings(findings: Finding[], lines: Map<string, Set<number>>) {
  return { inline: findings.filter((f) => lines.get(f.path)?.has(f.line)), outside: findings.filter((f) => !lines.get(f.path)?.has(f.line)) }
}
