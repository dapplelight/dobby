// #1785: a build's fixed text goes in the cached system prompt, the message carries the ticket; inline keeps one message; builderSkills; first-turn cache numbers.
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = realpathSync(mkdtempSync(`${tmpdir()}/dobby-layout-`))
process.env.HOME = `${dir}/home`
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_BUILDER_SANDBOX = "off"
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/data`, { recursive: true })
mkdirSync(`${dir}/wt`)
writeFileSync(process.env.DOBBY_SECRETS, "")
const { open } = await import("../src/db.ts")
const { setConfig, defaults } = await import("../src/config.ts")
const { claude, loadRole } = await import("../src/lib.ts")
const { transcriptDir } = await import("../src/savings.ts")
const { buildParts, buildPrompt, fixedPart, noBuilderSkills } = await import("../src/graphs/ticket.ts")
const { appCfgFor, projectApp } = await import("../src/appcheck.ts")

// A fake claude: stdin (the message) and the --append-system-prompt value are saved; the transcript has two calls, the first one cache-writes 900 and reads 100.
// The calls are stamped when the fake claude runs (not when the test builds them), so a slow machine cannot push them before the run's start and hide them.
const tdir = transcriptDir(`${dir}/wt`)
mkdirSync(tdir, { recursive: true })
writeFileSync(
  `${dir}/claude`,
  `#!/bin/sh
cat > ${dir}/msg.txt
while [ $# -gt 0 ]; do [ "$1" = "--append-system-prompt" ] && printf '%s' "$2" > ${dir}/sys.txt; shift; done
sed "s/@TS@/$(date -u +%Y-%m-%dT%H:%M:%SZ)/" ${dir}/lines.json >> ${tdir}/s1.jsonl
printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"s1","num_turns":2,"total_cost_usd":1,"usage":{"output_tokens":10}}'
`,
)
chmodSync(`${dir}/claude`, 0o755)
process.env.PATH = `${dir}:${process.env.PATH}`
const call = (id: string, usage: object) =>
  JSON.stringify({ type: "assistant", sessionId: "s1", timestamp: "@TS@", message: { id, model: "claude-sonnet-5-5", usage: { input_tokens: 5, output_tokens: 10, ...usage }, content: [] } }) + "\n"

const x = { rules: "## Goal\nRun overnight.", verify: "npm test", retry: "", work: "", id: 7, title: "Add alpha", doneWhen: "alpha shows", prd: null, design: "alpha spec" }

test("buildParts: role and project rules are fixed, the ticket parts are separate; inline is the same text as buildPrompt", () => {
  const b = buildParts("ROLE", x)
  assert.equal(b.fixed, "ROLE\n\nPROJECT RULES (dobby.md):\n## Goal\nRun overnight.")
  assert.match(b.ticket, /^TICKET #7: Add alpha\nDONE WHEN: alpha shows\nVERIFY COMMAND: npm test\n\nUI SPEC/)
  assert.doesNotMatch(b.ticket, /ROLE|PROJECT RULES/)
  assert.equal(buildPrompt("ROLE", x), `${b.fixed}\n\n${b.ticket}`, "inline = today's single message")
})

test("a build's system prompt carries the fixed part after Dobby's rules, the message only the ticket; first-turn cache numbers are stored", async () => {
  const db = open(":memory:")
  setConfig(defaults())
  writeFileSync(`${dir}/lines.json`, call("m1", { cache_creation_input_tokens: 900, cache_read_input_tokens: 100 }) + call("m2", { cache_creation_input_tokens: 50, cache_read_input_tokens: 1000 }))
  const b = buildParts("ROLE", x)
  await claude(db, { project: "p", kind: "build", model: "sonnet", prompt: b.ticket, system: b.fixed, cwd: `${dir}/wt` })
  assert.ok(readFileSync(`${dir}/sys.txt`, "utf8").trimEnd().endsWith(b.fixed), "role and project rules are in the system prompt, last")
  assert.equal(readFileSync(`${dir}/msg.txt`, "utf8"), b.ticket, "the message has only the ticket's parts")
  assert.deepEqual(db.prepare("SELECT first_turn_cache_write w, first_turn_cache_read r FROM runs").get(), { w: 900, r: 100 }, "the first call alone, not the run's total")
  // no layout: the system prompt is Dobby's rules alone and the whole text stays in the message
  await claude(db, { project: "p", kind: "build", model: "sonnet", prompt: buildPrompt("ROLE", x), cwd: `${dir}/wt` })
  assert.ok(!readFileSync(`${dir}/sys.txt`, "utf8").includes("ROLE"))
  assert.match(readFileSync(`${dir}/msg.txt`, "utf8"), /^ROLE\n\nPROJECT RULES/)
  setConfig()
})

test("a run with no usage data leaves both first-turn numbers empty, not 0", async () => {
  const db = open(":memory:")
  setConfig(defaults())
  writeFileSync(`${dir}/lines.json`, "")
  await new Promise((r) => setTimeout(r, 2100)) // a run reads its transcript from 2 seconds before its start
  await claude(db, { project: "p", kind: "check", model: "sonnet", prompt: "hi", cwd: `${dir}/wt` })
  assert.deepEqual(db.prepare("SELECT first_turn_cache_write w, first_turn_cache_read r FROM runs").get(), { w: null, r: null })
  setConfig()
})

test("promptLayout defaults to cached and builderSkills to off; a project's lines win; skills stay when the run needs the Skill tool", () => {
  assert.equal(appCfgFor(undefined, {}).promptLayout, "cached")
  assert.equal(appCfgFor(undefined, {}).builderSkills, "off")
  assert.equal(appCfgFor(undefined, { promptLayout: "inline" }).promptLayout, "inline")
  const mine = projectApp({ promptLayout: "inline", builderSkills: "on" })
  assert.equal(appCfgFor(mine, {}).promptLayout, "inline")
  assert.equal(appCfgFor(mine, { builderSkills: "off" }).builderSkills, "on")
  assert.equal(projectApp({ promptLayout: "sideways" }), undefined, "an unknown value is dropped")
  const off = { builderSkills: "off" as const }
  assert.equal(noBuilderSkills(off, false, {}), true)
  assert.equal(noBuilderSkills({ builderSkills: "on" }, false, {}), false)
  assert.equal(noBuilderSkills(off, true, {}), false, "builderVerify needs the Skill tool")
  assert.equal(noBuilderSkills(off, false, { skills: { builder: ["ui"] } }), false, "the project's own builder skills need it too")
})

test("the builder's role text has one 'Before you say done' list and none of the old duplicate checklists", () => {
  const body = loadRole("builder").body
  assert.equal(body.match(/Before you say done/g)?.length, 1)
  assert.doesNotMatch(body, /Required before declaring done|BEFORE claiming any status|Preference order/)
})

test("fixedPart (the ship-time resume's system text) is the same text the build passes as system", () => {
  assert.equal(fixedPart("ROLE", x.rules), buildParts("ROLE", x).fixed)
})
