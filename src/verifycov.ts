// Steps a project's CI workflows and deploy command run that its `verify:` line does not. Read-only: nothing is run and verify is never rewritten.
// ponytail: GitHub Actions only (.github/workflows), shell lines only (no `uses:` actions), package.json scripts expanded 3 deep; add other CI files when a project needs them.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

type Gap = { step: string; file: string }
export type Coverage = { gaps: Gap[]; suggested: string; unread: string[]; sources: number }

// a step worth comparing: it tests, checks, lints, type-checks or builds, or installs strictly from the lockfile
const CHECKY = /\b(test|tests|check|lint|typecheck|type-check|tsc|build|verify|validate|contract|audit|vitest|jest|pytest|mypy|eslint|ruff|clippy|vet|fmt)\b/i
const STRICT_INSTALL = /^(npm ci|(npm|pnpm|yarn|bun) (i|install|add)\b.*(--frozen-lockfile|--immutable)|(cargo|pip3?|uv|poetry)\b.*(--locked|--require-hashes|--frozen))/
const INSTALLISH = /^(npm|pnpm|yarn|bun) (i|install|add|ci)\b|^(pip3?|uv|poetry|bundle|cargo fetch|go mod download|apt|apt-get|brew)\b/
const PM_CALL = /^(?:npm|pnpm|yarn|bun)(?: run)?(?: run-script)? ([\w:.-]+)$/

/** One shell line as comparable words: no VAR= prefixes, no npx / bunx / pnpm exec / node_modules/.bin runner. */
export function normalize(cmd: string): string[] {
  let c = cmd.trim().replace(/^(?:\w+=(?:\$\([^)]*\)|"[^"]*"|'[^']*'|\S*)\s+)+/, "")
  c = c.replace(/^(?:npx|bunx|pnpm dlx|pnpm exec|yarn exec)\s+(?:-\w+\s+)*/, "").replace(/^(?:\.\/)?node_modules\/\.bin\//, "")
  return c.split(/\s+/).filter(Boolean)
}
const norm = (cmd: string) => normalize(cmd).join(" ")
/** Split a shell block into single commands: line continuations joined, `&&` and `;` split, comments and blanks dropped. */
const commands = (block: string) =>
  block
    .replace(/\\\n/g, " ")
    .split(/\n|&&|;/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))

/** `npm test` / `npm run x` / `yarn x` expanded through package.json scripts into the commands it really runs. */
function leaves(cmd: string, scripts: Record<string, string>, depth = 3): string[] {
  const m = norm(cmd).match(PM_CALL)
  const body = m && depth > 0 ? scripts[m[1]] : undefined
  return body ? commands(body).flatMap((c) => leaves(c, scripts, depth - 1)) : [cmd]
}

/** The `run:` shell blocks of one workflow file (inline or `|` / `>` blocks). A text parser, so no YAML library: an odd file just gives fewer steps. */
export function workflowRuns(text: string): string[] {
  const lines = text.split("\n"),
    out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:-\s+)?run:\s*(.*)$/)
    if (!m) continue
    const keyCol = lines[i].indexOf("run:"),
      v = m[2].trim()
    if (/^[|>][+-]?\d*$/.test(v)) {
      const body: string[] = []
      while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].search(/\S/) > keyCol)) body.push(lines[++i])
      out.push(body.join("\n"))
    } else if (v) out.push(v.replace(/^(["'])(.*)\1$/, "$2"))
  }
  return out
}

/** Every command word-set a project's verify and install lines run, with package scripts expanded. */
function covered(lines: string[], scripts: Record<string, string>): string[][] {
  return lines
    .flatMap((l) => commands(l))
    .flatMap((c) => [c, ...leaves(c, scripts)])
    .map(normalize)
}
const hit = (have: string[][], step: string[]) => have.some((h) => step.every((w) => h.includes(w)))

/**
 * Compare a project's verify (and install) line with its CI workflow steps and deploy command. A step counts when it tests, checks,
 * lints or builds, or installs strictly from the lockfile, and no command in verify or install holds all its words. Unreadable
 * files go in `unread` (never thrown). `suggested` = verify plus the gaps a verify can run (installs are only listed).
 */
export function verifyCoverage(dir: string, o: { verify: string; install?: string; deploy?: string | null }): Coverage {
  let scripts: Record<string, string> = {}
  try {
    scripts = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts ?? {}
  } catch {
    /* no package.json: nothing to expand */
  }
  const have = covered([o.verify, o.install ?? ""], scripts)
  const found: { cmd: string; file: string }[] = [],
    unread: string[] = []
  const add = (block: string, file: string) => {
    for (const c of commands(block)) for (const l of leaves(c, scripts)) found.push({ cmd: l.trim(), file })
  }
  const wf = join(dir, ".github", "workflows")
  let files: string[] = []
  try {
    files = existsSync(wf)
      ? readdirSync(wf)
          .filter((f) => /\.ya?ml$/.test(f))
          .sort()
      : []
  } catch (e) {
    unread.push(`.github/workflows: ${(e as Error).message}`)
  }
  for (const f of files) {
    try {
      for (const b of workflowRuns(readFileSync(join(wf, f), "utf8"))) add(b, `.github/workflows/${f}`)
    } catch (e) {
      unread.push(`.github/workflows/${f}: ${(e as Error).message}`)
    }
  }
  // the deploy command: a package script or a script file in the repo (the first word that is one)
  const dep = (o.deploy ?? "").trim()
  if (dep) {
    const file = dep.split(/\s+/).find((w) => /^[\w./-]+\.(sh|bash|zsh|py|js|ts|mjs)$/.test(w) && !w.startsWith("/") && !w.includes("..") && existsSync(join(dir, w)))
    if (file) {
      try {
        add(readFileSync(join(dir, file), "utf8"), file.replace(/^\.\//, ""))
      } catch (e) {
        unread.push(`${file}: ${(e as Error).message}`)
      }
    } else add(dep, scripts[norm(dep).match(PM_CALL)?.[1] ?? ""] ? "package.json" : "deploy")
  }
  const seen = new Set<string>(),
    gaps: Gap[] = []
  for (const { cmd, file } of found) {
    const w = normalize(cmd),
      key = w.join(" ")
    if (!key || seen.has(key)) continue
    const strict = STRICT_INSTALL.test(key)
    if (INSTALLISH.test(key) ? !strict : !CHECKY.test(key)) continue
    seen.add(key)
    if (!hit(have, w)) gaps.push({ step: key.length > 80 ? `${key.slice(0, 77)}...` : key, file })
  }
  const add2 = gaps.filter((g) => !INSTALLISH.test(g.step)).map((g) => g.step)
  return {
    gaps,
    suggested: add2.length ? [o.verify.trim() && o.verify.trim() !== "true" ? o.verify.trim() : "", ...add2].filter(Boolean).join(" && ") : "",
    unread,
    sources: files.length + (dep ? 1 : 0),
  }
}

/** The onboarding note for a coverage result, or null when there is nothing to say (no gaps, nothing to compare). */
export function coverageNote(c: Coverage): string | null {
  if (!c.gaps.length) return null
  const list =
    c.gaps
      .slice(0, 3)
      .map((g) => `${g.step} (${g.file})`)
      .join(", ") + (c.gaps.length > 3 ? ` and ${c.gaps.length - 3} more` : "")
  return `CI or deploy runs steps that verify does not: ${list}.${c.suggested ? ` Suggested verify: ${c.suggested}` : ""}`
}

/** `dobby doctor` row for one project. Optional: never red-fails the exit code. */
export function coverageCheck(name: string, c: Coverage): { name: string; required: boolean; ok: boolean; detail: string; fix?: string } {
  const row = { name: "verify coverage", required: false }
  if (c.unread.length) return { ...row, ok: true, detail: `could not read ${c.unread[0]}` }
  if (!c.sources) return { ...row, ok: true, detail: `no CI workflow or deploy script for ${name}, nothing to compare` }
  if (!c.gaps.length) return { ...row, ok: true, detail: `${name} verify runs every CI and deploy step` }
  const list =
    c.gaps
      .slice(0, 3)
      .map((g) => `${g.step} (${g.file})`)
      .join(", ") + (c.gaps.length > 3 ? ` and ${c.gaps.length - 3} more` : "")
  return {
    ...row,
    ok: false,
    detail: `${name} verify skips ${c.gaps.length} step${c.gaps.length === 1 ? "" : "s"}: ${list}`,
    fix: c.suggested ? `set verify: ${c.suggested} in projects/${name}.md` : `add the steps to verify: or install: in projects/${name}.md`,
  }
}
