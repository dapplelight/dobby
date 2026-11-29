// builderVerify, the run side (#1776): the builder's verify run as a run-trace stage with one row per step (verify_steps), the "fix the verify skill"
// ticket after N runs that failed because of the skill, and the monthly stress test of a skill on the base branch. The prompt and chat lines are in appcheck.ts.
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { DB } from "./db.ts"
import { APP_DEFAULTS, appCfgFor, BOOTSTRAP_TITLE, BROWSER_TOOL, parseVerify, PLAYWRIGHT_MCP, VERIFY_SKILL, verifyAsk, verifyMcp, type AppCfg } from "./appcheck.ts"
import { addTicket, ROOT } from "./lib.ts"
import { clip } from "./notify.ts"
import { scratchDir } from "./sandbox.ts"
import { nth, stageEnd, stageStart, traceDecision } from "./trace.ts"

type Cause = "code" | "skill" | "environment"
export type Step = { kind: "start" | "action" | "check"; ok: boolean; text: string; ms: number; shot: string; cause: "" | Cause }

/** The builder's `Verify-step: <kind> | pass|fail | <what> | ms=N | shot=<path> | cause=<code|skill|environment>` lines. A fail with no valid cause counts as code. */
export function parseSteps(text: string): Step[] {
  const out: Step[] = []
  for (const m of text.matchAll(/^\s*Verify-step:\s*(.+)$/gim)) {
    const [kind, outcome, ...rest] = m[1].split("|").map((x) => x.trim())
    if (!/^(pass|fail)$/i.test(outcome ?? "")) continue
    const kv = (k: string) =>
      rest
        .find((x) => x.toLowerCase().startsWith(`${k}=`))
        ?.slice(k.length + 1)
        .trim() ?? ""
    const ok = outcome.toLowerCase() === "pass",
      cause = kv("cause").toLowerCase()
    out.push({
      kind: /^(start|action|check)$/i.test(kind) ? (kind.toLowerCase() as Step["kind"]) : "action",
      ok,
      text: rest
        .filter((x) => !/^(ms|shot|cause)=/i.test(x))
        .join(" | ")
        .slice(0, 300),
      ms: Math.max(0, Math.round(Number(kv("ms")) || 0)),
      shot: kv("shot").slice(0, 300),
      cause: ok ? "" : cause === "skill" || cause === "environment" ? cause : "code",
    })
  }
  return out
}

/**
 * Trace one verify run: a run-trace stage ("verify attempt N", ending now, as long as the steps took, so the telemetry calls of that time and
 * their cost land in it) and one verify_steps row plus one trace decision per step, which the ticket page and `dobby trace` show.
 * ponytail: the builder runs verify inside its build run, so per-step tokens and cost are the run's totals split by step time (an upper bound);
 * a separate verify call would make them exact. A screenshot path inside the worktree is not kept: screenshots belong outside it.
 * Returns the run's id (the stage row).
 */
export function recordVerify(db: DB, o: { ticket: number; wt: string; steps: Step[]; status: string; tokens?: number; usd?: number; now?: number }): number {
  const now = o.now ?? Date.now(),
    total = o.steps.reduce((n, s) => n + s.ms, 0)
  const bad = o.steps.filter((s) => !s.ok)
  const id = stageStart(db, o.ticket, nth(db, o.ticket, "verify attempt"), { at: now - total })
  const run = id || now
  let at = now - total
  for (const s of o.steps) {
    const share = total ? s.ms / total : 1 / o.steps.length
    const tokens = Math.round((o.tokens ?? 0) * share),
      usd = Math.round((o.usd ?? 0) * share * 1e6) / 1e6
    const shot = s.shot && !resolve(s.shot).startsWith(`${resolve(o.wt)}/`) ? s.shot : ""
    db.prepare("INSERT INTO verify_steps (ticket, run, at, kind, ok, text, ms, tokens, usd, shot, cause) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
      o.ticket,
      run,
      new Date(at).toISOString(),
      s.kind,
      s.ok ? 1 : 0,
      s.text,
      s.ms,
      tokens,
      usd,
      shot,
      s.cause,
    )
    traceDecision(
      db,
      o.ticket,
      "verify step",
      `${s.kind} ${s.ok ? "pass" : "fail"} ${s.ms}ms ${tokens} tokens $${usd.toFixed(4)}${shot ? ` shot ${shot}` : ""}${s.cause ? ` cause ${s.cause}` : ""}: ${clip(s.text, 200)}`,
      at,
    )
    at += s.ms
  }
  stageEnd(
    db,
    id,
    o.status === "pass" && !bad.length,
    o.status === "pass" && !bad.length ? null : bad.length ? `verify failed (${[...new Set(bad.map((s) => s.cause))].join(", ")}): ${clip(bad[0].text, 200)}` : `verify ${o.status}`,
    now,
  )
  return run
}

const SKILL_TITLE = "Fix the verify skill"
const open = (db: DB, project: string, title: string) =>
  db.prepare("SELECT id FROM tickets WHERE project=? AND title=? AND status NOT IN ('shipped','declined') ORDER BY id DESC LIMIT 1").get(project, title) as { id: number } | undefined

/**
 * verifySkillTicketAfter: once this many verify runs of a project failed with cause=skill (and no ticket cites them yet), one ticket cites their
 * traces. 0 = never. No second ticket while one is open: the runs stay uncounted-as-filed and are cited by the next one. Returns the ticket id.
 */
export function skillTicket(db: DB, project: string, after: number): number | null {
  if (!after) return null
  const rows = db
    .prepare("SELECT s.run, s.ticket, s.kind, s.text FROM verify_steps s JOIN tickets t ON t.id=s.ticket WHERE t.project=? AND s.cause='skill' AND s.filed=0 ORDER BY s.id")
    .all(project) as { run: number; ticket: number; kind: string; text: string }[]
  if (new Set(rows.map((r) => r.run)).size < after || open(db, project, SKILL_TITLE)) return null
  const cites = rows
    .slice(-10)
    .map((r) => `- ticket #${r.ticket}, ${r.kind} step: ${clip(r.text, 160)}`)
    .join("\n")
  const { id } = addTicket(db, {
    project,
    title: SKILL_TITLE,
    priority: 70,
    done_when: `The verify skill (.claude/skills/verify/SKILL.md) failed ${new Set(rows.map((r) => r.run)).size} builder verify runs because its own steps were wrong or out of date (cause=skill in the run traces, \`dobby trace <ticket>\` or the verify_steps table). Fix the steps so a builder can follow them, then run them once on the base branch to prove they pass. Traces:\n${cites}`,
  })
  db.prepare("UPDATE verify_steps SET filed=1 WHERE cause='skill' AND filed=0 AND ticket IN (SELECT id FROM tickets WHERE project=?)").run(project)
  return id
}

/**
 * verifySkillBootstrap: file the one "Write the verify skill" ticket for a project (no second while one is open). Returns its id, or null when one is open.
 * The builder gets the verify tools for it (src/graphs/ticket.ts), writes the skill and proves it on main; review and merge are the normal ones.
 */
export function fileBootstrap(db: DB, project: string, base = "main", url = APP_DEFAULTS.url): number | null {
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, 'filed')").run(`verify:bootstrap:${project}`) // once: the scan never files it again
  if (open(db, project, BOOTSTRAP_TITLE)) return null
  const { id } = addTicket(db, {
    project,
    title: BOOTSTRAP_TITLE,
    priority: 70,
    done_when: `${VERIFY_SKILL} exists and works. Read the repo (package.json scripts, README, docker-compose, .env.example, seed scripts, any Playwright config) and write it: the start command, the app address (${url} unless the repo says otherwise), the test login by environment variable name only, and 2-3 core user paths with the exact text or status code to check. Prove it on ${base}: run the skill, the app must start and one path must pass (the run is traced like any verify run). A value only the owner knows (test account, seed command, paid API key) is one needs-you question; secrets go to appEnv in Dobby's config, never into the repo.`,
  })
  return id
}

/**
 * Once per project with builderVerify on and no verify skill (`missing`: no skill in the repo, and the app can run here): verifySkillBootstrap auto
 * files the ticket, ask sends the owner one question (`dobby verify-skill <project>` files it), off does nothing. The kv key `verify:bootstrap:<project>`
 * makes it once: a declined or shipped ticket is not filed again. A repo that already has a skill is never touched.
 */
export function verifyBootstrap(
  db: DB,
  o: { projects: { name: string; base?: string; app?: Partial<AppCfg> }[]; missing: (name: string) => boolean; send?: (text: string, key: string) => void; cfg?: (app?: Partial<AppCfg>) => AppCfg },
): string[] {
  const out: string[] = []
  for (const p of o.projects) {
    const ac = (o.cfg ?? appCfgFor)(p.app),
      key = `verify:bootstrap:${p.name}`
    if (ac.builderVerify !== "on" || ac.skillBootstrap === "off" || !o.missing(p.name) || db.prepare("SELECT 1 FROM kv WHERE k=?").get(key)) continue
    if (ac.skillBootstrap === "ask") {
      db.prepare("INSERT INTO kv VALUES (?, 'asked')").run(key)
      o.send?.(
        `🙋 Needs you · ${p.name}: builderVerify is on but the repo has no ${VERIFY_SKILL}. Run \`dobby verify-skill ${p.name}\` and Dobby files a ticket to write and prove it (or write it by hand, see docs/manual/verify-skill.md).`,
        key,
      )
      out.push(`${p.name}: asked about the verify skill`)
      continue
    }
    const id = fileBootstrap(db, p.name, p.base, ac.url)
    if (id) out.push(`${p.name}: filed #${id}, write the verify skill`)
  }
  return out
}

/** The line `dobby init <project>` shows when verification is on and the repo has no skill: "" when there is nothing to offer (off, or a skill exists). */
export const initOffer = (project: string, ac: AppCfg, hasSkill: boolean) =>
  ac.builderVerify !== "on" || hasSkill || ac.skillBootstrap === "off"
    ? ""
    : ac.skillBootstrap === "auto"
      ? `Builder verification is on for ${project} but the repo has no ${VERIFY_SKILL}. Dobby files one ticket to write it and prove it on its base branch (verifySkillBootstrap: auto).`
      : `Builder verification is on for ${project} but the repo has no ${VERIFY_SKILL}. Run \`dobby verify-skill ${project}\` to have Dobby write and prove it (verifySkillBootstrap: ask).`

export type StressRun = { status: "pass" | "fail" | "none"; ms: number; usd: number }
const MONTH = 30 * 86_400_000
/**
 * One real stress run: the project's base branch in a temporary worktree, the verify prompt with "change nothing", the browser tool and the
 * app starter only. ponytail: no install step; the skill itself must say how to get the app running. Not used by the tests (they inject `run`).
 */
export async function stressOne(
  db: DB,
  d: {
    run: (cmd: string, args: string[], cwd?: string) => { ok: boolean; out: string } | Promise<{ ok: boolean; out: string }>
    claude: (db: DB, o: { project: string; kind: string; model: string; prompt: string; cwd: string; args: string[] }) => Promise<{ ok: boolean; text: string; cost?: number }>
  },
  p: { name: string; repo: string; base: string; app?: Partial<AppCfg> },
): Promise<StressRun> {
  // shots in the sandbox scratch dir (writable there, outside the worktree), like the builder's verify run
  const ac = appCfgFor(p.app),
    dir = join(tmpdir(), `dobby-verify-stress-${p.name}`),
    home = `${dir}-home`,
    scratch = scratchDir(dir),
    shots = `${scratch}/verify-shots`
  await d.run("git", ["worktree", "prune"], p.repo)
  if (!(await d.run("git", ["worktree", "add", "--detach", dir, `origin/${p.base}`], p.repo)).ok) return { status: "none", ms: 0, usd: 0 }
  const t0 = Date.now(),
    starter = `node ${ROOT}bin/verify-app.mjs`
  try {
    mkdirSync(home, { recursive: true })
    mkdirSync(shots, { recursive: true })
    const r = await d.claude(db, {
      project: p.name,
      kind: "verify-stress",
      model: "sonnet",
      cwd: dir,
      prompt: `STRESS RUN on ${p.base}: this checks that the verify skill itself works. Change nothing, commit nothing.${verifyAsk(ac.url, starter, shots)}`,
      args: [
        "--setting-sources",
        "project",
        "--allowedTools",
        ["Read", "Glob", "Grep", "Skill", BROWSER_TOOL, "Bash(curl:*)", `Bash(${starter}:*)`].join(","),
        "--mcp-config",
        verifyMcp(home, PLAYWRIGHT_MCP, shots),
      ],
    })
    return { status: (r.ok && parseVerify(r.text)?.status) || "none", ms: Date.now() - t0, usd: r.cost ?? 0 }
  } finally {
    await d.run("git", ["worktree", "remove", "--force", dir], p.repo)
    rmSync(home, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * The monthly stress test (verifyStressRuns, 0 = off), run with the miss-check prune: the project's verify skill on its base branch N times (`run`).
 * One ticket when the results differ (flaky), every run failed, or a run took longer than verifyMaxSeconds. The total cost is kept in kv
 * `verify:stress:last:<project>` and returned in the line. Only projects with builderVerify on and a skill in the repo (`hasSkill`) run.
 */
export async function verifyStress(
  db: DB,
  o: {
    projects: { name: string; base?: string; app?: Partial<AppCfg> }[]
    hasSkill: (name: string) => boolean
    run: (name: string, i: number) => Promise<StressRun>
    now?: number
    cfg?: (app?: Partial<AppCfg>) => AppCfg
    budget?: () => { ok: boolean }
  },
): Promise<string[]> {
  const now = o.now ?? Date.now(),
    out: string[] = []
  for (const p of o.projects) {
    const ac = (o.cfg ?? appCfgFor)(p.app),
      atKey = `verify:stress:at:${p.name}`
    if (ac.builderVerify !== "on" || !ac.stressRuns || !o.hasSkill(p.name)) continue
    if (now - Number((db.prepare("SELECT v FROM kv WHERE k=?").get(atKey) as { v: string } | undefined)?.v ?? 0) < MONTH) continue
    if (o.budget && !o.budget().ok) break // limit used up: no sessions now, and no timestamp, so it runs on a later scan
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(atKey, String(now))
    const runs: StressRun[] = []
    for (let i = 0; i < ac.stressRuns; i++) runs.push(await o.run(p.name, i).catch(() => ({ status: "fail" as const, ms: 0, usd: 0 })))
    const usd = runs.reduce((n, r) => n + r.usd, 0),
      slow = runs.filter((r) => r.ms > ac.maxSeconds * 1000),
      passes = runs.filter((r) => r.status === "pass").length
    const flaky = passes > 0 && passes < runs.length,
      broken = passes === 0
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(`verify:stress:last:${p.name}`, JSON.stringify({ at: now, runs: runs.length, passes, slow: slow.length, usd }))
    const what = [
      flaky ? `flaky: ${passes} of ${runs.length} runs passed` : "",
      broken ? `all ${runs.length} runs failed` : "",
      slow.length ? `${slow.length} run(s) took longer than verifyMaxSeconds (${ac.maxSeconds}s; slowest ${Math.round(Math.max(...runs.map((r) => r.ms)) / 1000)}s)` : "",
    ].filter(Boolean)
    out.push(`${p.name}: verify stress ${runs.length} runs on ${p.base ?? "main"}, ${passes} passed, cost $${usd.toFixed(2)}${what.length ? `; ticket: ${what.join("; ")}` : ""}`)
    const title = "Fix the verify skill: stress test on the base branch"
    if (what.length && !open(db, p.name, title))
      addTicket(db, {
        project: p.name,
        title,
        priority: 70,
        done_when: `The monthly stress test ran the verify skill (.claude/skills/verify/SKILL.md) ${runs.length} times on ${p.base ?? "main"}: ${what.join("; ")}. Make its steps deterministic and fast enough that ${runs.length} runs in a row pass in under ${ac.maxSeconds} seconds each, with no sleeps added to force it.`,
      })
  }
  return out
}
