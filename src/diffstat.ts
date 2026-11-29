// `git diff --shortstat <base>...<branch>` of a ticket's branch, for the dashboard's diff bar. Cached per head sha, so a poll costs one rev-parse.
import { spawnSync } from "node:child_process"
import { loadProjects } from "./lib.ts"
import { config } from "./config.ts"
import { outsideDiff, type Outside } from "./reviewer/impact.ts"
import { resolve } from "./reviewer/settings.ts"

export type DiffStat = { add: number; del: number; files: number }
export type Git = (args: string[], cwd: string) => string | null
const BRANCH = /^[\w./-]+$/

/** " 9 files changed, 318 insertions(+), 41 deletions(-)" */
export function parseShortstat(s: string): DiffStat | null {
  const n = (re: RegExp) => Number(s.match(re)?.[1] ?? 0)
  const files = n(/(\d+) files? changed/)
  return files ? { add: n(/(\d+) insertions?\(\+\)/), del: n(/(\d+) deletions?\(-\)/), files } : null
}

const realGit: Git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5000 })
  return r.status === 0 ? r.stdout : null
}

/** A reader with its own cache. Anything missing (no repo, no branch, git fails) reads as null: the row just shows no bar. */
export function diffReader(git: Git = realGit, projects = loadProjects, now = Date.now, freshMs = 15_000) {
  const cache = new Map<string, DiffStat | null>() // repo|branch|sha
  // ponytail: a bar up to 15 s behind a push. Every snapshot (each poll and push) did a rev-parse per inbox row,
  // about 10 ms each, synchronously: 30 rows held every other request ~300 ms, a cold start ~1 s (UAT 3 Nov).
  const fresh = new Map<string, { at: number; v: DiffStat | null }>()
  return (project: string, branch: string | null): DiffStat | null => {
    const hit = fresh.get(`${project}|${branch}`)
    if (hit && now() - hit.at < freshMs) return hit.v
    const v = read(project, branch)
    if (fresh.size > 500) fresh.clear()
    fresh.set(`${project}|${branch}`, { at: now(), v })
    return v
  }
  function read(project: string, branch: string | null): DiffStat | null {
    const p = projects()[project]
    if (!p?.repo || !branch || !BRANCH.test(branch) || branch.startsWith("-") || !BRANCH.test(p.base) || p.base.startsWith("-")) return null
    const sha = git(["rev-parse", "--verify", "--quiet", branch], p.repo)?.trim()
    if (!sha) return null
    const key = `${p.repo}|${branch}|${sha}`
    if (!cache.has(key)) {
      if (cache.size > 200) cache.clear()
      const out = git(["diff", "--shortstat", `${baseRef(git, p.repo, p.base)}...${branch}`], p.repo)
      cache.set(key, out === null ? null : parseShortstat(out))
    }
    return cache.get(key) ?? null
  }
}

/**
 * The base to diff against: GitHub's copy (origin/<base>) when the clone has it, else the local branch. A clone's local
 * main can sit far behind (one project's was 226 PRs back), and `main...branch` then counts every PR merged since
 * as the ticket's own change: "+27,946 lines in 474 files" on a ticket whose branch had nothing of its own.
 */
export const baseRef = (git: Git, repo: string, base: string) => (git(["rev-parse", "--verify", "--quiet", `origin/${base}`], repo)?.trim() ? `origin/${base}` : base)

export const DIFF_MAX = 200 * 1024
export type DiffText = { text: string; clipped: number }
/** `git diff <base>...<branch>` of a ticket's branch, in the project's own clone (the path comes from the projects config, never from a request), clipped at 200 KB. null = nothing to show. */
export function diffTextReader(
  git: Git = (args, cwd) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 })
    return r.status === 0 ? r.stdout : null
  },
  projects = loadProjects,
) {
  return (project: string, branch: string | null): DiffText | null => {
    const p = projects()[project]
    if (!p?.repo || !branch || !BRANCH.test(branch) || branch.includes("..") || branch.startsWith("-") || !BRANCH.test(p.base) || p.base.startsWith("-")) return null
    const out = git(["diff", `${baseRef(git, p.repo, p.base)}...${branch}`], p.repo)
    if (out === null) return null
    return out.length > DIFF_MAX ? { text: out.slice(0, DIFF_MAX), clipped: out.length - DIFF_MAX } : { text: out, clipped: 0 }
  }
}

/** "Outside the diff" for the PR page: where else the changed exported symbols are used, from the project clone's graphify graph. null = no graph, no changed symbol, review.impact off, or anything unreadable. */
export function outsideReader(projects = loadProjects, settings: (repo: string) => { impact: boolean; impactMaxSymbols: number } = (repo) => resolve(config().review, repo)) {
  return (project: string, repo: string, diff: string): Outside | null => {
    try {
      const p = projects()[project],
        set = settings(repo)
      return p?.repo && set.impact ? outsideDiff({ graphFile: `${p.repo}/graphify-out/graph.json`, diff, maxSymbols: set.impactMaxSymbols }) : null
    } catch {
      return null
    } // never an error on the PR page
  }
}
