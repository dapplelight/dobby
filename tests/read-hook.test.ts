import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { decideRead } from "../bin/read-hook.mjs"
import { withReadHook } from "../src/lib.ts"
import { config } from "../src/config.ts"

const ROOT = new URL("..", import.meta.url).pathname
const setup = () => {
  const dir = mkdtempSync(`${tmpdir()}/read-hook-`)
  writeFileSync(`${dir}/a.txt`, "one\ntwo\nthree\n")
  return { dir, file: `${dir}/a.txt`, state: `${dir}/state.jsonl`, log: `${dir}/hits.jsonl` }
}
const read = (file: string, o: object = {}) => ({ tool_name: "Read", tool_input: { file_path: file, ...o } })

test("read dedupe: a repeat of an unchanged file and range is answered, with the turn of the first read", () => {
  const t = setup()
  assert.equal(decideRead(read(t.file), t.state, t.log).allow, true)
  const d = decideRead(read(t.file), t.state, t.log)
  assert.match(d.deny!, /unchanged since your read at turn 1; use that copy/)
  assert.equal(readFileSync(t.log, "utf8").trim().split("\n").length, 1, "the hit is logged")
})

test("read dedupe: a changed file reads normally, and is then the copy a repeat is checked against", () => {
  const t = setup()
  decideRead(read(t.file), t.state)
  writeFileSync(t.file, "one\ntwo changed\nthree\n")
  assert.equal(decideRead(read(t.file), t.state).allow, true)
  assert.match(decideRead(read(t.file), t.state).deny!, /turn 2/)
  utimesSync(t.file, new Date(), new Date(Date.now() + 5000)) // same text, newer mtime: read again to be safe
  assert.equal(decideRead(read(t.file), t.state).allow, true)
})

test("read dedupe: a new range, or a different file, reads normally", () => {
  const t = setup()
  decideRead(read(t.file, { offset: 1, limit: 2 }), t.state)
  assert.equal(decideRead(read(t.file, { offset: 2, limit: 2 }), t.state).allow, true)
  assert.equal(decideRead(read(t.file), t.state).allow, true)
  assert.equal(decideRead(read(`${t.dir}/missing.txt`), t.state).allow, true)
  assert.ok(decideRead(read(t.file, { offset: 1, limit: 2 }), t.state).deny)
})

test("read dedupe: the script keeps state per session in DOBBY_READ_STATE_DIR and does nothing when it is unset (setting off)", () => {
  const t = setup()
  const run = (input: object, env: Record<string, string>) =>
    spawnSync("node", [`${ROOT}bin/read-hook.mjs`], { input: JSON.stringify(input), encoding: "utf8", env: { PATH: process.env.PATH!, ...env } }).stdout
  const on = { DOBBY_READ_STATE_DIR: t.dir, DOBBY_READ_LOG: t.log }
  const input = { ...read(t.file), session_id: "s1" }
  assert.equal(run(input, on), "", "first read goes through")
  assert.match(JSON.parse(run(input, on)).hookSpecificOutput.permissionDecisionReason, /unchanged since your read at turn 1/)
  assert.equal(run({ ...input, session_id: "s2" }, on), "", "another session has its own state")
  assert.equal(run(input, {}), "", "no state dir = off")
  assert.equal(run(input, {}), "")
  assert.equal(run({ ...input, tool_name: "Bash" }, on), "", "only Read")
})

test("read dedupe: a subagent's reads do not count for the main agent, and a compaction forgets the reads", () => {
  const t = setup()
  const run = (input: object) =>
    spawnSync("node", [`${ROOT}bin/read-hook.mjs`], { input: JSON.stringify(input), encoding: "utf8", env: { PATH: process.env.PATH!, DOBBY_READ_STATE_DIR: t.dir } }).stdout
  const main = { ...read(t.file), session_id: "s1" }
  const sub = { ...main, agent_id: "a1" }
  assert.equal(run(sub), "")
  assert.equal(run(main), "", "main never saw the subagent's copy")
  assert.ok(run(sub), "the subagent's own repeat is answered")
  assert.ok(run(main), "the main agent's own repeat is answered")
  assert.equal(run({ hook_event_name: "SessionStart", source: "compact", session_id: "s1" }), "")
  assert.equal(run(main), "", "after a compaction the main agent reads again")
  assert.ok(run(sub), "the subagent's context is untouched")
})

test("read dedupe: dedupeReads is off unless set, and the hook is added to the settings only for it", () => {
  assert.equal(config().dedupeReads, undefined)
  const s = JSON.parse(withReadHook(`${ROOT}agent-settings.json`))
  assert.deepEqual(
    s.hooks.PreToolUse.map((h: { matcher: string }) => h.matcher),
    ["Bash", "Read"],
  )
  assert.deepEqual(
    s.hooks.SessionStart.map((h: { matcher: string }) => h.matcher),
    ["compact"],
  )
  const again = JSON.parse(withReadHook(JSON.stringify({ sandbox: { x: 1 } })))
  assert.deepEqual(
    again.hooks.PreToolUse.map((h: { matcher: string }) => h.matcher),
    ["Read"],
  )
  assert.deepEqual(again.sandbox, { x: 1 })
})
