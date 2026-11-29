// Monorepos and repos that point at each other, read from the repos' own files at setup. Nothing is asked and no model is called.
//   detectWorkspaces: pnpm-workspace.yaml, package.json workspaces, turbo.json, nx.json, Cargo workspace -> one area per package with its own test command.
//   relatedRepos: which of the chosen repos point at another chosen repo (package deps, docker-compose, env URLs, API client config).
//   areaLines / relatedLine: the project-file lines. scopedVerify: the area's test command when a ticket touches only that package.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

export type Area = { name: string; path: string; test: string | null }

const read = (dir: string, f: string) => {
  try {
    return readFileSync(join(dir, f), "utf8")
  } catch {
    return ""
  }
}
const json = (dir: string, f: string) => {
  try {
    return JSON.parse(read(dir, f))
  } catch {
    return null
  }
}
const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Directories a workspace pattern names: `packages/*` (and `**`) lists one level, a plain path is itself. `!` patterns are dropped. ponytail: one level of `*` only, no deep globs. */
function expand(dir: string, patterns: string[]): string[] {
  const out: string[] = []
  const neg = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1).replace(/\/$/, ""))
  for (const raw of patterns) {
    if (raw.startsWith("!")) continue
    const pat = raw.replace(/^\.\//, "").replace(/\/$/, "")
    const star = pat.search(/\*/)
    const rels = star < 0 ? [pat] : isDir(join(dir, pat.slice(0, star))) ? readdirSync(join(dir, pat.slice(0, star))).map((n) => `${pat.slice(0, star)}${n}`) : []
    for (const r of rels) if (isDir(join(dir, r)) && !neg.includes(r) && !out.includes(r) && !r.split("/").some((x) => x.startsWith(".") || x === "node_modules")) out.push(r)
  }
  return out.sort()
}

/** The Node package manager from the lockfile (same order as detectRepo). */
const pmOf = (dir: string) =>
  existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))
    ? "bun"
    : existsSync(join(dir, "pnpm-lock.yaml")) || existsSync(join(dir, "pnpm-workspace.yaml"))
      ? "pnpm"
      : existsSync(join(dir, "yarn.lock"))
        ? "yarn"
        : "npm"
const safe = (s: string) =>
  s
    .replace(/^@/, "")
    .replace(/[^\w-]+/g, "-")
    .replace(/^-+|-+$/g, "")

/** The command that runs one package's tests, by tool. */
function nodeTest(tool: string, pm: string, name: string, path: string): string {
  if (tool === "turbo") return `${pm === "npm" ? "npx" : pm === "bun" ? "bunx" : pm === "yarn" ? "yarn" : "pnpm exec"} turbo run test --filter=${name}`
  if (tool === "nx") return `${pm === "npm" ? "npx" : pm === "bun" ? "bunx" : pm === "yarn" ? "yarn" : "pnpm exec"} nx run ${name}:test`
  if (pm === "pnpm") return `pnpm --filter ${name} test`
  if (pm === "yarn") return `yarn workspace ${name} test`
  if (pm === "bun") return `bun run --filter ${name} test`
  return `npm test -w ${path}`
}

/** One area per workspace package. `tool` is turbo or nx when their config file is there, else the package manager (cargo for a Cargo workspace). Null: not a workspace repo. */
export function detectWorkspaces(dir: string, pm = pmOf(dir)): { tool: string; areas: Area[] } | null {
  const pkg = json(dir, "package.json")
  const globs: string[] = []
  const yaml = read(dir, "pnpm-workspace.yaml")
  if (yaml) {
    // the `packages:` list only: `- "apps/*"` lines until the next top-level key
    const m = yaml.match(/^packages:\s*\n((?:[ \t]*-[^\n]*\n?|[ \t]*#[^\n]*\n?|\s*\n)*)/m)
    for (const l of (m?.[1] ?? "").split("\n")) {
      const g = l.match(/^\s*-\s*["']?([^"'#\s]+)/)
      if (g) globs.push(g[1])
    }
  }
  const ws = pkg?.workspaces
  for (const g of Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : []) if (typeof g === "string") globs.push(g)
  if (globs.length) {
    const tool = existsSync(join(dir, "turbo.json")) ? "turbo" : existsSync(join(dir, "nx.json")) ? "nx" : pm
    const areas: Area[] = []
    for (const path of expand(dir, globs)) {
      const p = json(dir, `${path}/package.json`)
      if (!p) continue
      const name = String(p.name ?? path.split("/").pop())
      const hasTest = typeof p.scripts?.test === "string" && !/no test specified/.test(p.scripts.test)
      areas.push({ name: safe(name) || safe(path), path, test: hasTest ? nodeTest(tool, pm, name, path) : null })
    }
    return areas.length ? { tool, areas } : null
  }
  const cargo = read(dir, "Cargo.toml")
  const members = cargo.match(/^\[workspace\][\s\S]*?^members\s*=\s*\[([^\]]*)\]/m)?.[1]
  if (members) {
    const areas: Area[] = []
    for (const path of expand(
      dir,
      [...members.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]),
    )) {
      const name = read(dir, `${path}/Cargo.toml`).match(/^\[package\][\s\S]*?^name\s*=\s*["']([^"']+)["']/m)?.[1]
      if (name) areas.push({ name: safe(name), path, test: `cargo test -p ${name}` })
    }
    return areas.length ? { tool: "cargo", areas } : null
  }
  return null
}

/** Project-file lines for the areas: `areas:` (the names) and one `area_<name>: <path> | <test command>` per package that has a test. Empty when there are none. */
export function areaLines(ws: { areas: Area[] } | null): string {
  if (!ws?.areas.length) return ""
  return `areas: ${ws.areas.map((a) => a.name).join(", ")}\n${ws.areas
    .filter((a) => a.test)
    .map((a) => `area_${a.name}: ${a.path} | ${a.test}`)
    .join("\n")}${ws.areas.some((a) => a.test) ? "\n" : ""}`
}

/** `area_<name>: <path> | <test command>` lines of a project file's frontmatter, as areas. */
export function areasFromMeta(meta: Record<string, string>): Area[] {
  const out: Area[] = []
  for (const [k, v] of Object.entries(meta)) {
    const m = k.startsWith("area_") && v.match(/^(\S+)\s*\|\s*(.+)$/)
    if (m) out.push({ name: k.slice(5), path: m[1].replace(/\/$/, ""), test: m[2].trim() })
  }
  return out
}

/** The test command for a ticket that touches one package only; the project's own verify for anything else (root files, two packages, no changes, no areas, or scoped_verify: off). */
export function scopedVerify(p: { verify: string; areaTests?: Area[]; scopedVerify?: boolean }, files: string[]): string {
  if (p.scopedVerify === false || !p.areaTests?.length || !files.length) return p.verify
  const hit = new Set<Area>()
  for (const f of files) {
    const a = p.areaTests.find((x) => x.test && f.startsWith(`${x.path}/`))
    if (!a) return p.verify
    hit.add(a)
  }
  return hit.size === 1 ? [...hit][0].test! : p.verify
}

// ---- related repos ----

export type Repo = { name: string; dir: string; remote?: string | null }
// Files that name another service. .env itself is never read: only the committed example files.
const POINTER_FILES = [
  "package.json",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  ".env.example",
  ".env.sample",
  ".env.template",
  "orval.config.ts",
  "orval.config.js",
  "codegen.yml",
  "codegen.ts",
  "openapi-ts.config.ts",
  ".graphqlrc.yml",
  "openapi.json",
  "openapi.yaml",
]
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Does the text of repo A's pointer files name repo B? A relative path (`../b`), a URL host (`http://b:3000`, `https://b.example.com`), a package dependency named like B's package, or B's GitHub `owner/name`. */
function points(a: Repo, b: Repo): boolean {
  const names = new Set([b.name, b.dir.split("/").pop()!].filter((n) => n.length >= 3))
  const pkgName = json(b.dir, "package.json")?.name
  const apkg = json(a.dir, "package.json")
  const deps = Object.keys({ ...apkg?.dependencies, ...apkg?.devDependencies, ...apkg?.peerDependencies, ...apkg?.optionalDependencies })
  if (typeof pkgName === "string" && deps.includes(pkgName)) return true
  const text = POINTER_FILES.map((f) => read(a.dir, f)).join("\n")
  if (b.remote && new RegExp(`(?<![\\w.-])${esc(b.remote)}(?![\\w-])`, "i").test(text)) return true
  for (const n of names) {
    const e = esc(n)
    if (new RegExp(`\\.\\./${e}(?![\\w.-])`).test(text) || new RegExp(`https?://(?:[\\w-]+\\.)*${e}(?![\\w-])`, "i").test(text)) return true
  }
  return false
}

/** For each repo, the other chosen repos it points at. Repos that point at nothing are left out of the result. */
export function relatedRepos(repos: Repo[]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const a of repos) {
    const hits = repos.filter((b) => b.name !== a.name && points(a, b)).map((b) => b.name)
    if (hits.length) out[a.name] = hits
  }
  return out
}

/** The `related_repos:` line (with its newline), or "". */
export const relatedLine = (names: string[] | undefined) => (names?.length ? `related_repos: ${names.join(", ")}\n` : "")

/** What the builder is told about related repos: each one's name and folder, when it is a known project. */
export function relatedNote(p: { relatedRepos?: string[] }, projects: Record<string, { repo: string }>): string {
  const rows = (p.relatedRepos ?? []).filter((n) => projects[n]).map((n) => `- ${n}: ${projects[n].repo}`)
  return rows.length ? `\n\nRELATED REPOS (this repo points at them; read them for contracts, never edit them in this ticket):\n${rows.join("\n")}` : ""
}
