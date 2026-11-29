// Custom roles (#883): the owner's own role, one file in <config dir>/roles/ (next to the edited copies of built-in roles) whose name is
// not a built-in role. The frontmatter says what it may do, the body is its instructions. Dobby runs it in the normal ticket flow after
// the Tester passes: in the builder sandbox, the guard holding it to its commands and pinned variables, one lock per resource. Files it
// may change are committed onto the ticket's branch, so the Code Reviewer reads them and the owner approves the PR as usual.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { dirname, matchesGlob } from "node:path"
import { privateConfigPath } from "./config.ts"
import type { DB } from "./db.ts"
import { claimKey, parseDoc, ROOT } from "./lib.ts"

export type CustomRole = {
  name: string
  model: string
  effort?: string
  stage: "check"
  body: string
  skills: string[]
  tools: string[]
  commands: string[]
  files: string[]
  locks: string[]
  pins: Record<string, string>
  max: number
  waitMin: number
  label: string
  tickets: number[]
  projects: string[]
}

const TOOLS = ["Read", "Grep", "Glob", "Bash", "Edit", "Write"] // no web, subagents or notebooks: the builder's fence
const NEVER = new Set(["dobby", "foreman", "claude", "gh", "sudo"]) // approving, merging and reviewing stay Dobby's
const NO_PIN = /^(DOBBY_|GIT_|GH_|GITHUB_|CLAUDE|ANTHROPIC|DYLD_|LD_)|^(PATH|HOME|SHELL|NODE_OPTIONS|BASH_ENV|ENV|TMPDIR)$/
const DEVICE_TOOLS = new Set(["adb", "maestro"])
const list = (s?: string) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)

export const rolesDir = () => `${dirname(privateConfigPath())}/roles`

/** One role file as a CustomRole, or an error naming what is wrong. */
export function parseRole(name: string, text: string): CustomRole {
  const { meta, body } = parseDoc(text)
  const bad = (why: string) => new Error(`${name}: ${why}`)
  if (!body) throw bad("the instructions (the text after the --- block) are empty")
  const stage = meta.stage || "check"
  if (stage !== "check") throw bad(`stage "${stage}" is not supported; use check (runs after the Tester passes)`)

  const commands = list(meta.commands).map((c) => (c.endsWith("*") ? c : `${c}:*`))
  for (const c of commands) {
    const first = c.replace(/(:|\s)?\*$/, "").split(/\s+/)[0]
    if (!first || first.includes("*") || NEVER.has(first)) throw bad(`command "${c}" is not allowed in a custom role`)
  }
  const tools = list(meta.tools || "Read, Grep, Glob")
  for (const t of tools) if (!TOOLS.includes(t)) throw bad(`tool "${t}" is not allowed; pick from ${TOOLS.join(", ")}`)
  if (commands.length && !tools.includes("Bash")) tools.push("Bash")
  if (tools.includes("Bash") && !commands.length) throw bad("Bash needs a commands: line (the commands it may run)")
  const files = list(meta.files)
  for (const f of files) if (/^[/~]/.test(f) || f.split("/").includes("..")) throw bad(`files "${f}" must be a path inside the repo`)
  if (files.length)
    for (const t of ["Edit", "Write"]) {
      if (!tools.includes(t)) tools.push(t)
    }
  else if (tools.includes("Edit") || tools.includes("Write")) throw bad("Edit and Write need a files: line (the files it may change)")

  const locks = list(meta.locks),
    pins: Record<string, string> = {}
  for (const l of locks) {
    const m = l.match(/^([A-Za-z_]\w*)=([\w.:-]+)$/)
    if (m) {
      if (NO_PIN.test(m[1])) throw bad(`${m[1]} cannot be pinned`)
      pins[m[1]] = m[2]
    } else if (!/^[\w.:-]+$/.test(l)) throw bad(`lock "${l}" must be a name or VARIABLE=value`)
  }
  const device = commands.some((c) => DEVICE_TOOLS.has(c.split(/[:\s]/)[0]))
  if (device && !pins.ANDROID_SERIAL) throw bad("adb and maestro need a pinned device: locks: ANDROID_SERIAL=emulator-5554")
  // ponytail: emulators only; a real phone goes through the device check (src/device.ts), which owns install and crash reading
  if (pins.ANDROID_SERIAL && !/^emulator-\d+$/.test(pins.ANDROID_SERIAL)) throw bad(`ANDROID_SERIAL must be an emulator (emulator-5554), not ${pins.ANDROID_SERIAL}`)

  const max = Number(meta.max || 1),
    waitMin = Number(meta.wait || 60)
  if (!Number.isInteger(max) || max < 1 || max > 8) throw bad("max must be a whole number from 1 to 8")
  if (!(waitMin >= 0 && waitMin <= 600)) throw bad("wait must be minutes from 0 to 600")
  const tickets: number[] = []
  for (const part of list(meta.tickets)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/)
    if (!m || (m[2] && Number(m[2]) - Number(m[1]) > 1000)) throw bad(`tickets "${part}" must be a number or a range like 851-855`)
    for (let i = Number(m[1]); i <= Number(m[2] ?? m[1]); i++) tickets.push(i)
  }
  return {
    name,
    model: meta.model || "sonnet",
    effort: meta.effort || undefined,
    stage: "check",
    body,
    skills: list(meta.skills),
    tools,
    commands,
    files,
    locks,
    pins,
    max,
    waitMin,
    label: (meta.label ?? "").toLowerCase(),
    tickets,
    projects: list(meta.projects),
  }
}

/** Every custom role file in the folder (built-in names are edits of a built-in role, not custom roles), and the ones that did not parse. */
export function customRoles(dir = rolesDir(), builtIn = `${ROOT}roles`): { roles: CustomRole[]; errors: string[] } {
  const roles: CustomRole[] = [],
    errors: string[] = []
  for (const f of existsSync(dir) ? readdirSync(dir).sort() : []) {
    const name = f.slice(0, -3)
    if (!f.endsWith(".md") || !/^[a-z][a-z0-9-]{0,40}$/.test(name) || existsSync(`${builtIn}/${f}`)) continue
    if (lstatSync(`${dir}/${f}`).isSymbolicLink()) {
      errors.push(`${name}: is a link; a role must be a real file`)
      continue
    }
    try {
      roles.push(parseRole(name, readFileSync(`${dir}/${f}`, "utf8")))
    } catch (e) {
      errors.push((e as Error).message)
    }
  }
  return { roles, errors }
}

/** Does the role take this ticket? projects narrows; then tickets or label ([label] in the title) picks; neither = every ticket at its stage. */
export function takes(r: CustomRole, t: { id: number; project: string; title: string }): boolean {
  if (r.projects.length && !r.projects.includes(t.project)) return false
  if (!r.tickets.length && !r.label) return true
  return r.tickets.includes(t.id) || (!!r.label && t.title.toLowerCase().includes(`[${r.label}]`))
}

/** The run's claude flags: only its tools, its commands as Bash patterns (the guard allows nothing else), Edit/Write only on its files. */
export function roleRunArgs(r: CustomRole): string[] {
  const allowed = [...r.tools.filter((t) => t === "Read" || t === "Grep" || t === "Glob"), ...r.commands.map((c) => `Bash(${c})`), ...r.files.flatMap((f) => [`Edit(${f})`, `Write(${f})`])]
  return ["--setting-sources", "", "--tools", r.tools.join(","), "--allowedTools", allowed.join(","), "--disallowedTools", "WebFetch,WebSearch,NotebookEdit"]
}

/** One of the role's `max` slots and every lock, or nothing (all-or-none, so two roles never hold half each). Claims die with their process. */
export function tryLocks(db: DB, r: CustomRole): (() => void) | null {
  const got: string[] = []
  const release = () => {
    for (const k of got) db.prepare("DELETE FROM kv WHERE k=? AND v LIKE ?").run(k, `${process.pid}:%`)
  }
  const slot = Array.from({ length: r.max }, (_, i) => `role:${r.name}:${i}`).find((k) => claimKey(db, k))
  if (!slot) return null
  got.push(slot)
  for (const l of r.locks) {
    if (!claimKey(db, `lock:${l}`)) {
      release()
      return null
    }
    got.push(`lock:${l}`)
  }
  return release
}

async function holdLocks(db: DB, r: CustomRole, sleep = (ms: number) => new Promise((res) => setTimeout(res, ms)), now = Date.now): Promise<(() => void) | null> {
  const end = now() + r.waitMin * 60_000
  for (;;) {
    const release = tryLocks(db, r)
    if (release || now() >= end) return release
    await sleep(15_000)
  }
}

export function rolePrompt(r: CustomRole, t: { id: number; title: string; done_when: string }, wt: string): string {
  const skills = r.skills.flatMap((s) => {
    const f = [`${wt}/.claude/skills/${s}/SKILL.md`, `${ROOT}skills/${s}/SKILL.md`].find((x) => existsSync(x))
    return f ? [`\n### ${s}\n${parseDoc(readFileSync(f, "utf8")).body}`] : []
  })
  const pins = Object.entries(r.pins).map(([k, v]) => `${k}=${v}`)
  return `${r.body}${skills.length ? `\n\nSKILLS YOU HAVE:\n${skills.join("\n")}` : ""}

TICKET #${t.id}: ${t.title}
DONE WHEN: ${t.done_when}

${r.commands.length ? `Your shell commands: ${r.commands.map((c) => c.replace(/(:|\s)?\*$/, "")).join(", ")}. Anything else is refused.` : "You have no shell."}${pins.length ? ` Set for you and pinned: ${pins.join(", ")}; any other value is refused.` : ""}
${r.files.length ? `Files you may change: ${r.files.join(", ")}. Dobby undoes changes anywhere else, commits yours, and the Code Reviewer reads them.` : "You change no files."}

End with one line of JSON and nothing after it: {"pass": true|false, "reason": "what you checked and what you saw"}`
}

type Git = (args: string[]) => Promise<{ ok: boolean; out: string }>
const dirty = async (git: Git) =>
  (await git(["status", "--porcelain", "-uall", "--no-renames", "-z"])).out
    .split("\0")
    .filter(Boolean)
    .map((l) => l.slice(3))

/**
 * Wait for a slot and the locks, run the role, then keep only its changes inside `files` (committed) and undo the rest.
 * skip = it could not run (locks busy past `wait`); text = its answer for parseVerdict.
 */
export async function runRole(o: {
  r: CustomRole
  t: { id: number; title: string; done_when: string }
  wt: string
  db: DB
  git: Git
  ask: (prompt: string, args: string[], pins: Record<string, string>) => Promise<{ ok: boolean; text: string; reason?: string }>
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
}): Promise<{ skip?: string; text?: string; reason?: string; reverted: string[]; committed: string[] }> {
  const { r, git } = o
  const release = await holdLocks(o.db, r, o.sleep, o.now)
  if (!release) return { skip: `waited ${r.waitMin} min for ${[`a free slot (max ${r.max} at once)`, ...r.locks].join(", ")}`, reverted: [], committed: [] }
  const before = new Set(await dirty(git))
  let res: { ok: boolean; text: string; reason?: string }
  try {
    res = await o.ask(rolePrompt(r, o.t, o.wt), roleRunArgs(r), r.pins)
  } finally {
    release()
  }
  const fresh = (await dirty(git)).filter((f) => !before.has(f))
  const mine = (f: string) => r.files.some((g) => matchesGlob(f, g))
  const reverted = fresh.filter((f) => !mine(f)),
    committed = fresh.filter(mine)
  for (const f of reverted) await git((await git(["ls-files", "--error-unmatch", "--", f])).ok ? ["checkout", "HEAD", "--", f] : ["clean", "-fq", "--", f])
  if (committed.length) {
    await git(["add", "-A", "--", ...committed])
    await git(["commit", "-qm", `dobby #${o.t.id}: ${r.name} changes`])
  }
  return { text: res.ok ? res.text : "", reason: res.ok ? undefined : res.reason, reverted, committed }
}
