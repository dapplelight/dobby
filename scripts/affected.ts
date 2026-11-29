// `npm run test:changed`: which test files could a change affect? Pure logic here, git/fs wiring in scripts/test.ts.
// ponytail: a regex import scan and a name match for "spawns the CLI"; a rare false positive only runs one extra file.
import { readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"

export type ImportMap = Record<string, string[]> // repo-relative file -> repo-relative files it imports

const EVERYTHING = /^(scripts\/|package(-lock)?\.json$|tsconfig[^/]*\.json$|tests\/helpers\.ts$|tests\/fixtures\/)/

/** Returns [testFile, why] pairs; "all" means every test file runs. */
export function affected(changed: string[], map: ImportMap, tests: string[], spawnsCli: (t: string) => boolean = () => false): [string, string][] | "all" {
  if (changed.some((c) => EVERYTHING.test(c))) return "all"
  const set = new Set(changed),
    out: [string, string][] = []
  const cliChanged = changed.some((c) => c.startsWith("src/") || c.startsWith("bin/"))
  for (const t of tests) {
    if (set.has(t)) {
      out.push([t, "changed"])
      continue
    }
    if (cliChanged && spawnsCli(t)) {
      out.push([t, "runs the CLI, which uses all of src"])
      continue
    }
    const seen = new Set<string>(),
      todo = [t]
    let hit = ""
    while (todo.length && !hit)
      for (const dep of map[todo.pop()!] ?? [])
        if (!seen.has(dep)) {
          seen.add(dep)
          if (set.has(dep)) {
            hit = dep
            break
          }
          todo.push(dep)
        }
    if (hit) out.push([t, `imports ${hit}`])
  }
  return out
}

/** Reads each file once and follows relative .ts imports. */
export function importMap(files: string[], read: (f: string) => string = (f) => readFileSync(f, "utf8")): ImportMap {
  const map: ImportMap = {},
    todo = [...files]
  while (todo.length) {
    const f = todo.pop()!
    if (f in map) continue
    let text = ""
    try {
      text = read(f)
    } catch {
      map[f] = []
      continue
    }
    const deps = [...text.matchAll(/(?:from|import\()\s*["'](\.\.?\/[^"']+\.ts)["']/g)].map((m) => normalize(join(dirname(f), m[1]!)))
    map[f] = deps
    todo.push(...deps)
  }
  return map
}

export const spawnsCli = (text: string) => /src\/cli\.ts|bin\/(dobby|foreman)/.test(text)

/** Test files that took over `limit` seconds, from the junit report (testcase time per file, summed). */
export function slowFiles(junit: string, limit = 5): [string, number][] {
  const per: Record<string, number> = {}
  for (const m of junit.matchAll(/<testcase [^>]*?time="([\d.]+)"[^>]*?file="([^"]+)"/g)) per[m[2]!] = (per[m[2]!] ?? 0) + Number(m[1])
  return Object.entries(per)
    .filter(([, s]) => s > limit)
    .sort((a, b) => b[1] - a[1])
}
