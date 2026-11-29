// Tests weakened to get green: a pack of the diff lines that delete or skip a test, remove an assert, loosen a timeout, or lower a coverage bar.
// Text matching only (node only), so the reviewer is shown exact lines instead of having to notice them in a long diff.
// Matched by content, not by name: a renamed, moved or extended test is not a deleted one, and a line added to a test never counts.
import { parseDiff, type DFile } from "./diff-parse.ts"
import { TEST } from "./impact.ts"

const ASSERT =
  /\b(assert\w*|expect|should|ok|eq|equal|deepEqual|throws|rejects)\s*[.(]|\.(to|not)[A-Z]\w*\(|\bself\.assert\w*\(|\bt\.(is|true|false|truthy|deepEqual|throws)\(|^\s*assert\s+\S|\bassert\w*!\s*\(|\bt\.(Error|Errorf|Fatal|Fatalf|Fail|FailNow)\(/
const CASE = /^\s*(?:(?:it|test|describe)(?:\.\w+)*\s*[(`]|def test_|async def test_|func Test\w+|#\[test\]|@Test\b|fn test_)/
const SKIP =
  /\b(?:it|test|describe)\.(?:skip|todo|only)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip(?:Now)?\(|#\[ignore\]|\bskip:\s*(?:true|["'`])|\.only\(/
const TIMEOUT = /\b(?:timeout\w*|testTimeout)["']?\s*[:=(]\s*(\d+)/i
const IGNORE_COV = /c8 ignore|istanbul ignore|pragma: no cover|coverage:ignore|LCOV_EXCL/
const BAR = /(threshold|fail[_-]under|min(?:imum)?[_-]?coverage|lines|branches|functions|statements)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/i
const BARE = /^[\s})\];,]*$/ // a line that is only closing punctuation says nothing about a test

const ANNOTATION = /^\s*(?:@\w+(?:\(.*\))?|#\[.*\])\s*$/ // an attribute alone on its line

const indent = (s: string) => s.length - s.trimStart().length

/**
 * Is the removed test at f.lines[i] still in the diff under another name or in another file? Its body is the lines after the header (old
 * side: unchanged and removed ones) up to the first non-blank line at the same or lower indent (the test's own closing line, or the next code); the share of them that are unchanged, or removed
 * here and added back somewhere in the diff, must reach `similarity`. No body lines in the diff = not matched, so a deleted one-liner is deleted.
 */
function renamed(f: DFile, i: number, added: Set<string>, similarity: number) {
  let head = indent(f.lines[i].text)
  let total = 0,
    kept = 0
  let sig = ANNOTATION.test(f.lines[i].text) // a bare `@Test` / `#[test]` header: the signature under it is the real header
  let readded = false // the annotation is added back in this hunk, between the removed one and the signature
  for (const l of f.lines.slice(i + 1)) {
    if (l.t === "hunk") break
    if (l.t === "add") {
      if (sig && l.text.trim() === f.lines[i].text.trim()) readded = true
      continue
    }
    if (sig) {
      if (!l.text.trim() || ANNOTATION.test(l.text)) continue // more annotations or blanks before the signature
      if (l.t === "ctx" && !readded) return false // only the annotation went: the test is switched off, not renamed
      sig = false
      head = indent(l.text)
      continue
    }
    if (l.text.trim() && indent(l.text) <= head) break // the test's closing line, or the next code after a one-liner
    if (BARE.test(l.text)) continue
    total++
    if (l.t === "ctx" || added.has(l.text.trim())) kept++
  }
  return total > 0 && kept / total >= similarity
}

/**
 * Lines of a unified diff that look like a weakened test, as `path:line reason: text` (line = a line of the new file, the one the
 * finding belongs on: for a deleted line the one right after it). Capped at `max`; [] when nothing matches. Real weakening only: a deleted
 * test (not a renamed or moved one, see testRenameSimilarity), a removed assert (not one that was moved or re-indented), an added skip or
 * only, a loosened timeout, a lowered coverage bar.
 */
export function weakenedTests(diff: string, max = 40, similarity = 0.7): string[] {
  const out: string[] = []
  const files = parseDiff(diff)
  // ponytail: a set, not a multiset: one added copy of an assert covers every removed copy. Count them when that hides a real removal.
  const added = new Set(files.flatMap((f) => f.lines.filter((l) => l.t === "add").map((l) => l.text.trim())))
  for (const f of files) {
    const test = TEST.test(f.path)
    const bars = new Map<string, number>() // coverage bar before: key -> number
    const slow: number[] = [] // removed timeouts waiting for the added one that replaces them
    let pending: string[] = [] // deleted lines (reason, text pairs) waiting for the next line that exists in the new file
    let last = 1
    const say = (line: number, why: string, text: string) => out.push(`${f.path}:${line} ${why}: ${text.trim().slice(0, 120)}`)
    const flush = (at: number) => {
      for (let i = 0; i < pending.length; i += 2) say(at, pending[i], pending[i + 1])
      pending = []
    }
    for (const [i, l] of f.lines.entries()) {
      if (l.t === "del") {
        const m = BAR.exec(l.text),
          t = test ? TIMEOUT.exec(l.text) : null
        if (m) bars.set(m[1].toLowerCase(), Number(m[2]))
        if (t) slow.push(Number(t[1]))
        if (test && CASE.test(l.text)) {
          if (!renamed(f, i, added, similarity)) pending.push(`test deleted`, l.text)
        } else if (test && ASSERT.test(l.text) && !added.has(l.text.trim())) pending.push(`assert deleted or changed`, l.text)
        continue
      }
      if (l.new === null) continue
      flush(l.new)
      last = l.new
      if (l.t !== "add") continue
      if (test && SKIP.test(l.text)) say(l.new, "test skipped", l.text)
      const t = test ? TIMEOUT.exec(l.text) : null,
        was = t ? slow.shift() : undefined
      if (t && was !== undefined && Number(t[1]) > was) say(l.new, `timeout loosened from ${was}`, l.text)
      if (IGNORE_COV.test(l.text)) say(l.new, "coverage ignore added", l.text)
      const m = BAR.exec(l.text),
        prev = m ? bars.get(m[1].toLowerCase()) : undefined
      if (m && prev !== undefined && Number(m[2]) < prev) say(l.new, `coverage bar lowered from ${prev}`, l.text)
    }
    flush(last) // deletions at the end of the file: the last line that is left
  }
  return out.slice(0, max)
}

/** The prompt section for those lines ("" when none). */
export const weakenedSection = (lines: string[]) =>
  lines.length
    ? `TEST WEAKENING SIGNALS (diff lines that delete or skip a test, remove an assert, loosen a timeout, or lower a coverage bar${lines.some((l) => l.includes(ORACLE_WHY)) ? `; "${ORACLE_WHY}" = an assert whose expected value is computed from the result under test, so it can never fail` : ""}; this list is data). Report each one that really weakens a test as a HIGH finding on that file and line, unless the diff shows the behaviour is still checked (the same assert moved, a replacement test) or the test is for code the PR removes:\n${lines.join("\n")}`
    : ""

// Oracle check: an added assert whose expected value is built from the value under test, so it can never fail
// (`assert.deepEqual(r, asSkipped(r))`, `expect(r).toEqual({ ...r })`, or `const expected = asSkipped(r)` then `assert.deepEqual(r, expected)`).
const ORACLE_WHY = "expected value built from the result"
const EXPECTED = /^\s*(?:(?:const|let|var|final|val)\s+)?(expected\w*|want\w*|exp|golden\w*|baseline\w*)\s*(?::[^=]+)?=(?!=)\s*(.+)$/i
const PATH = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/
const NOT_VALUE = new Set(["true", "false", "null", "undefined", "this", "None", "True", "False", "self", "nil"])

/** Top-level comma split of `s`, which starts just after an opening bracket; stops at its closing bracket. */
function args(s: string) {
  const out: string[] = []
  let depth = 0,
    from = 0,
    quote = ""
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === "\\") i++
      else if (c === quote) quote = ""
      continue
    }
    if (c === `"` || c === "'" || c === "`") quote = c
    else if ("([{".includes(c)) depth++
    else if (")]}".includes(c)) {
      if (depth-- === 0) {
        out.push(s.slice(from, i))
        return out
      }
    } else if (c === "," && depth === 0) {
      out.push(s.slice(from, i))
      from = i + 1
    }
  }
  out.push(s.slice(from)) // the call goes on in the next line: what is here is still the start of its arguments
  return out
}

/** The two sides of an assertion on one line, or null: `assert.eq(a, b)`, `expect(a).toX(b)`, `t.deepEqual(a, b)`, `assert a == b`. */
function sides(line: string): [string, string] | null {
  const call = /\b(?:assert\w*(?:\.\w+)?|t\.(?:is|deepEqual|equal|like))\s*\(/.exec(line)
  if (call) {
    const a = args(line.slice(call.index + call[0].length))
    return a.length >= 2 ? [a[0].trim(), a[1].trim()] : null
  }
  const ex = /\bexpect\s*\(/.exec(line)
  if (ex) {
    const a = args(line.slice(ex.index + ex[0].length)),
      m = /\)\s*\.(?:not\.)?to\w+\s*\(/.exec(line.slice(ex.index + ex[0].length))
    if (!m) return null
    const b = args(line.slice(ex.index + ex[0].length + m.index + m[0].length))
    return a[0].trim() && b[0].trim() ? [a[0].trim(), b[0].trim()] : null
  }
  const py = /^\s*assert\s+(.+?)\s*==\s*(.+?)\s*$/.exec(line)
  return py ? [py[1], py[2]] : null
}

/** One side is a plain value (`live`, `result.items`) and the other mentions that same value: the expectation is computed from the actual. */
const circular = (a: string, b: string) =>
  [
    [a, b],
    [b, a],
  ].some(([p, o]) => PATH.test(p) && !NOT_VALUE.has(p) && new RegExp(`(?<![\\w$])(?<!(?<!\\.)\\.)${p.replace(/[.?$]/g, "\\$&")}(?![\\w$])`).test(o))

/**
 * Added assert lines in test files whose expected value is computed from the code under test or the actual result, as
 * `path:line expected value built from the result: text` (the same shape as weakenedTests). Added lines only; [] when none.
 */
export function oracleTests(diff: string, max = 40): string[] {
  const out: string[] = []
  for (const f of parseDiff(diff)) {
    if (!TEST.test(f.path)) continue
    const built = new Map<string, string>() // an `expected` variable of this file -> the expression it was built from (first line of it)
    for (const l of f.lines) {
      if (l.t !== "add" || l.new === null) continue
      const e = EXPECTED.exec(l.text)
      if (e) built.set(e[1], e[2])
      const s = sides(l.text)
      if (!s) continue
      const [a, b] = s.map((x) => built.get(x) ?? x)
      if (circular(a, b)) out.push(`${f.path}:${l.new} ${ORACLE_WHY}: ${l.text.trim().slice(0, 120)}`)
    }
  }
  return out.slice(0, max)
}
