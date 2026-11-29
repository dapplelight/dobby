// Test coverage before and after a PR (review.coverage, docs/manual/reviews.md): the repo's coverage command runs on the PR's base and on its
// head in throwaway worktrees. The walkthrough shows total % before -> after and the changed lines left untested; a drop above
// review.coverageDrop, or untested changed lines in a risky path, is a finding. No coverage tool = one quiet line, never a finding.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Finding } from "./report.ts"
import { risky, type Settings } from "./settings.ts"

/** file -> line -> hits, plus the total percent (lcov: lines; Go cover profile: statements). */
export type Cov = { pct: number; files: Map<string, Map<number, number>> }
type Set_ = Pick<Settings, "coverage" | "coverageCommand" | "coverageDrop" | "riskPaths">

const DIR = ".dobby-cov" // where the detected commands write their report, inside the throwaway worktree
const REPORTS = [`${DIR}/lcov.info`, `${DIR}/cover.out`, "coverage/lcov.info", "lcov.info", "coverage.lcov", "cover.out", "coverage.out"]
const slash = (p: string) => p.replaceAll("\\", "/").replace(/^\.\//, "")

const readText = (dir: string, f: string) => {
  try {
    return readFileSync(join(dir, f), "utf8")
  } catch {
    return ""
  }
}

/** The coverage command for this repo, from its own files; null = no coverage tool found. Every command leaves an lcov file (Go: a cover profile) under .dobby-cov. */
export function detectCoverage(dir: string): string | null {
  const mk = (c: string) => `mkdir -p ${DIR} && ${c}`
  const pkg = (() => {
    try {
      return JSON.parse(readText(dir, "package.json")) as { scripts?: Record<string, string>; dependencies?: object; devDependencies?: object }
    } catch {
      return {}
    }
  })()
  const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, unknown>,
    scripts = Object.values(pkg.scripts ?? {}).join("\n")
  const has = (n: string) => n in deps
  if (has("c8")) return mk(`npx c8 --reporter=lcovonly --reports-dir=${DIR} npm test`)
  if (has("nyc")) return mk(`npx nyc --reporter=lcovonly --report-dir=${DIR} npm test`)
  if (has("vitest") && (has("@vitest/coverage-v8") || has("@vitest/coverage-istanbul") || /--coverage/.test(scripts)))
    return mk(`npx vitest run --coverage --coverage.reporter=lcov --coverage.reportsDirectory=${DIR}`)
  if (has("jest") || has("ts-jest")) return mk(`npx jest --coverage --coverageReporters=lcov --coverageDirectory=${DIR}`)
  if (/\bbun test\b/.test(scripts)) return mk(`bun test --coverage --coverage-reporter=lcov --coverage-dir=${DIR}`)
  if (/pytest-cov/.test(["pyproject.toml", "requirements.txt", "requirements-dev.txt", "setup.cfg", "tox.ini", "Pipfile"].map((f) => readText(dir, f)).join("\n")))
    return mk(`python -m pytest --cov --cov-report=lcov:${DIR}/lcov.info`)
  if (readText(dir, "go.mod")) return mk(`go test -coverprofile=${DIR}/cover.out ./...`)
  return null
}

/** lcov: SF: file, DA:line,hits. A file listed twice keeps its best hit count. */
export function parseLcov(t: string): Cov | null {
  const files = new Map<string, Map<number, number>>()
  let cur: Map<number, number> | undefined
  for (const l of t.split("\n")) {
    if (l.startsWith("SF:")) {
      const f = slash(l.slice(3).trim())
      cur = files.get(f) ?? files.set(f, new Map()).get(f)
    } else if (l.startsWith("DA:") && cur) {
      const [n, h] = l.slice(3).split(",").map(Number)
      if (Number.isInteger(n) && h >= 0) cur.set(n, Math.max(cur.get(n) ?? 0, h))
    }
  }
  let all = 0,
    hit = 0
  for (const m of files.values())
    for (const h of m.values()) {
      all++
      if (h > 0) hit++
    }
  return all ? { pct: (hit / all) * 100, files } : null
}

/** Go cover profile: `file.go:10.2,12.3 <statements> <count>`. A line takes the best count of the blocks that touch it. */
export function parseGoCover(t: string): Cov | null {
  const files = new Map<string, Map<number, number>>()
  let all = 0,
    hit = 0
  for (const l of t.split("\n")) {
    const m = l.match(/^(.+):(\d+)\.\d+,(\d+)\.\d+ (\d+) (\d+)$/)
    if (!m) continue
    const f = files.get(m[1]) ?? files.set(m[1], new Map()).get(m[1])!
    all += Number(m[4])
    if (Number(m[5]) > 0) hit += Number(m[4])
    for (let n = Number(m[2]); n <= Number(m[3]); n++) f.set(n, Math.max(f.get(n) ?? 0, Number(m[5])))
  }
  return all ? { pct: (hit / all) * 100, files } : null
}

/** The first report the run left in the worktree; null = none or unreadable. */
function readCoverage(dir: string): Cov | null {
  for (const r of REPORTS) {
    const t = readText(dir, r)
    const c = t ? (r.endsWith(".out") ? parseGoCover(t) : parseLcov(t)) : null
    if (c) return c
  }
  return null
}

// A report path matches a changed file when it is that path or ends with it (absolute paths, Go module prefixes).
const entry = (c: Cov, path: string) => [...c.files].find(([f]) => f === path || f.endsWith(`/${path}`))?.[1]

/** The changed lines the run instrumented but never hit, per file. Lines the report does not list (comments, types) and files it does not list are not counted. */
export function untested(c: Cov, changed: Map<string, Set<number>>) {
  const out = new Map<string, number[]>()
  for (const [path, lines] of changed) {
    const e = entry(c, path)
    const miss = e ? [...lines].filter((n) => e.get(n) === 0).sort((a, b) => a - b) : []
    if (miss.length) out.set(path, miss)
  }
  return out
}

/** 3,4,5,9 -> "3-5, 9" */
export const ranges = (n: number[]) =>
  n
    .reduce<number[][]>((r, x) => (r.length && r[r.length - 1][1] === x - 1 ? (r[r.length - 1][1] = x) : r.push([x, x]), r), [])
    .map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`))
    .join(", ")

const pct = (n: number) => `${n.toFixed(1)}%`

export type CovIO = {
  open: (which: "base" | "head") => Promise<string> // a fresh throwaway worktree of the base (merge-base) or the head; throws with the reason
  close: (dir: string) => void
  install: string // "true" = nothing to install
  exec: (cmd: string, cwd: string, step: "install" | "verify") => Promise<{ ok: boolean; out: string }>
}

/**
 * The coverage section of a review: `line` for the walkthrough summary and the findings. null = coverage is off.
 * Never throws: a run that cannot finish is one quiet line (a failing suite makes the numbers meaningless, so nothing is compared).
 * ponytail: runs the whole suite twice per review; upgrade path: cache the base figure per base sha.
 */
export async function coverageCheck(io: CovIO, set: Set_, changed: Map<string, Set<number>>): Promise<{ line: string; findings: Finding[] } | null> {
  if (set.coverage === "off") return null
  const opened: string[] = []
  const measure = async (which: "base" | "head", cmd: string | null) => {
    const dir = await io.open(which)
    opened.push(dir)
    const command = cmd ?? (set.coverageCommand.trim() || detectCoverage(dir))
    if (!command) return { command: null, cov: null as Cov | null }
    if (io.install !== "true" && !(await io.exec(io.install, dir, "install")).ok) throw new Error(`install failed on the ${which}`)
    const r = await io.exec(command, dir, "verify")
    if (!r.ok) throw new Error(`the coverage command failed on the ${which}: ${r.out.trim().split("\n").pop()?.slice(0, 160) ?? ""}`)
    const cov = readCoverage(dir)
    if (!cov) throw new Error(`the ${which} run left no lcov or Go cover report`)
    return { command, cov }
  }
  try {
    const head = await measure("head", null)
    if (!head.command) return { line: "Coverage: no coverage tool found.", findings: [] }
    const base = await measure("base", head.command)
    const [a, b] = [base.cov!, head.cov!]
    const miss = untested(b, changed)
    const delta = b.pct - a.pct
    const shown = [...miss]
      .slice(0, 8)
      .map(([f, n]) => `\`${f}\` ${ranges(n)}`)
      .join("; ")
    const line =
      `Coverage: ${pct(a.pct)} -> ${pct(b.pct)} (${delta >= 0 ? "+" : ""}${delta.toFixed(1)} points). ` +
      (miss.size ? `Changed lines left untested: ${shown}${miss.size > 8 ? `; +${miss.size - 8} more files` : ""}.` : "No changed line is left untested.")
    const findings: Finding[] = []
    const at = (f: string, n: number) => ({ path: f, line: n, side: "RIGHT" as const })
    for (const [f, n] of miss)
      if (risky(set, f))
        findings.push({
          ...at(f, n[0]),
          severity: "medium",
          problem: `Untested changed lines in a risky path: ${ranges(n)} in ${f} are not covered by any test.`,
          trigger: "The test suite run with coverage on the PR head never executes these lines.",
          fix: "Add tests that run these lines.",
        })
    if (a.pct - b.pct > set.coverageDrop) {
      // a deletions-only file has no added line to anchor on: skip it; none left = the summary line only
      const first = [...miss].find(([, n]) => n.length) ?? [...changed].map(([f, n]) => [f, [...n]] as [string, number[]]).find(([, n]) => n.length)
      if (first)
        findings.push({
          ...at(first[0], first[1][0]),
          severity: "low",
          problem: `Total test coverage drops ${(a.pct - b.pct).toFixed(1)} points, from ${pct(a.pct)} to ${pct(b.pct)} (allowed: ${set.coverageDrop}).`,
          trigger: "The test suite run with coverage on the PR base, then on its head.",
          fix: miss.size ? `Test the new code: ${shown}.` : "Add tests for the code this PR adds or changes.",
        })
    }
    return { line, findings }
  } catch (e) {
    return { line: `Coverage: could not run (${e instanceof Error ? e.message : String(e)}).`, findings: [] }
  } finally {
    for (const d of opened)
      try {
        io.close(d)
      } catch {}
  }
}
