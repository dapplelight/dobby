// Unknown or misspelled keys and wrong-typed values in a project file are reported (log, dobby status health, dobby config check, one owner message), not silently ignored.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-pkeys-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_PROJECTS = `${dir}/drafts`
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(process.env.DOBBY_SECRETS, "")
mkdirSync(`${dir}/drafts`, { recursive: true })
writeFileSync(process.env.DOBBY_CONFIG, JSON.stringify({ paths: { projects: `${dir}/repos` } })) // no project folder under the real home
const { metaIssues } = await import("../src/project-keys.ts")
const { loadProjects, parseDoc } = await import("../src/lib.ts")
const { open } = await import("../src/db.ts")
const { pipelineChecks, pipelineWatch } = await import("../src/health.ts")
const { configCmd } = await import("../src/migrate.ts")

const issues = (fm: string) => metaIssues(parseDoc(`---\n${fm}\n---\nbody`).meta)

test("a valid project file is silent", () => {
  assert.deepEqual(
    issues(
      "repo: ~/x\nbase: main\ninstall: npm ci\nverify: npm test\npriority: 3\njev: off\noverlap_wait: on\nscout_merge: auto\nsplit_max_parts: 4\nsize_S: action=split\nskills_builder: a\ngates_proof: enforce\nappStart: npm run dev\nappEnv_PORT: 4000\nbudget_share: 40",
    ),
    [],
  )
})

test("a misspelled key warns with the nearest valid key", () => {
  assert.deepEqual(issues("overlapWait: off"), ["unknown key overlapWait (ignored); did you mean overlap_wait?"])
  assert.deepEqual(issues("gates_proofs: on"), ["unknown key gates_proofs; did you mean gates_proof?"])
  assert.deepEqual(issues("zzzzzzzzzz: 1"), ["unknown key zzzzzzzzzz (ignored)"]) // nothing close: no suggestion
})

test("values are type-checked: on/off, numbers, choices, settings", () => {
  assert.deepEqual(issues("overlap_wait: maybe"), ['overlap_wait: got "maybe"; allowed: on, off, true or false'])
  assert.deepEqual(issues("priority: high"), ['priority: got "high"; allowed: a number'])
  assert.match(issues("check_output_max: 5")[0], /^check_output_max: got "5"; allowed: a whole number from 500 to 50000$/)
  assert.match(issues("scout_merge: yes")[0], /allowed: auto, ask/)
  assert.match(issues("appWaitSeconds: soon")[0], /^appWaitSeconds: got "soon"/)
  assert.match(issues("gates_flakeTicketAfter: lots")[0], /^gates_flakeTicketAfter: got "lots"/)
})

test("loadProjects, health and config check report it; the owner is told once", async () => {
  writeFileSync(`${dir}/drafts/tally.md`, `---\nrepo: ${dir}/tally\nbase: main\noverlapWait: off\n---\n## Goal\nA money app.\n`)
  const log: string[] = []
  const orig = console.error
  console.error = (...a: unknown[]) => {
    log.push(a.join(" "))
  }
  try {
    loadProjects()
    loadProjects()
  } finally {
    console.error = orig
  }
  assert.deepEqual(
    log.filter((l) => l.includes("overlapWait")),
    ["warning: project file tally: unknown key overlapWait (ignored); did you mean overlap_wait?"],
  ) // once, not per call

  const db = open(":memory:")
  const env = { now: Date.parse("2026-11-20T10:00:00Z"), dir, freeGb: () => 100, claudeFound: () => true, projects: {} }
  const h = pipelineChecks(db, env).find((x) => x.check === "project files")!
  assert.equal(h.ok, false)
  assert.match(h.text, /tally: unknown key overlapWait.*did you mean overlap_wait\?/)
  assert.match(await configCmd("check"), /warning: project file tally: unknown key overlapWait.*did you mean overlap_wait\?/)

  const sent: string[] = []
  const say = async (t: string) => sent.push(t)
  await pipelineWatch(db, say, env)
  await pipelineWatch(db, say, { ...env, now: env.now + 3 * 24 * 3600_000 }) // days later, same problem
  assert.equal(sent.filter((t) => t.includes("overlapWait")).length, 1)

  writeFileSync(`${dir}/drafts/tally.md`, `---\nrepo: ${dir}/tally\nbase: main\noverlap_wait: off\n---\n## Goal\nA money app.\n`)
  assert.equal(pipelineChecks(db, env).find((x) => x.check === "project files")!.ok, true) // fixed: silent
  assert.equal(await configCmd("check"), "config and project files: ok")
})

test("status: a fixed project file clears the stored warning, and a running tick moves 'Last check for new work'", async () => {
  const { healthLine, statusText } = await import("../src/view.ts")
  const db = open(":memory:")
  const env = { now: Date.parse("2026-11-20T10:00:00Z"), dir, freeGb: () => 100, claudeFound: () => true, projects: {} }
  const file = `${dir}/drafts/tally.md`
  writeFileSync(file, `---\nrepo: ${dir}/tally\nbase: main\noverlapWait: off\n---\n## Goal\nA money app.\n`)
  await pipelineWatch(db, async () => true, env) // the hourly run stores the warning
  assert.match(healthLine(db), /overlapWait/)
  writeFileSync(file, `---\nrepo: ${dir}/tally\nbase: main\noverlap_wait: off\n---\n## Goal\nA money app.\n`) // fixed after the run; no new hourly run
  assert.doesNotMatch(healthLine(db), /overlapWait|project file setting/)

  const at = (iso: string) => Date.parse(iso)
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('tick:last', ?)").run(String(at("2026-11-25T10:08:00Z"))) // an old tick ended 15:38 IST
  assert.match(statusText(db, at("2026-11-25T13:15:00Z")), /Last check for new work: 15:38$/)
  const start = at("2026-11-25T12:55:00Z") // a newer tick holds the lock: 18:25 IST
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('tick:start', ?)").run(String(start))
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('lock', ?)").run(`${at("2026-11-25T13:10:00Z")}:${process.pid}`) // heartbeat later than the start
  assert.match(statusText(db, at("2026-11-25T13:15:00Z")), /Last check for new work: checking now \(started 18:25\)$/)
})
