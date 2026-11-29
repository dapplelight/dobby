#!/usr/bin/env node
// Dobby's PreToolUse hook for Read (config dedupeReads, off by default; src/lib.ts adds it to a builder's settings only when on). No dependencies.
// A builder often reads a file and range it already read, and the file has not changed. This answers that Read with "unchanged since your read
// at turn N; use that copy" instead of sending the text again. A changed file (mtime or size), a new range (offset, limit, pages) or a
// file never read goes through. State: one JSON line per allowed Read in DOBBY_READ_STATE_DIR (a directory made for this one spawn and removed
// when it ends), one file per agent (session_id plus agent_id for a subagent). A SessionStart hook (matcher "compact") deletes the file. Each dedupe hit is appended to DOBBY_READ_LOG; the run's trace shows the count.
import { appendFileSync, readFileSync, rmSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"

/** The hook's verdict for one Read: { deny } (a repeat of an unchanged file and range) or { allow }. state = the session's file, log = hit log (both optional). */
export function decideRead(input, state, log) {
  const ti = input?.tool_input ?? {}
  if (typeof ti.file_path !== "string" || !state) return { allow: true }
  let st
  try {
    st = statSync(ti.file_path)
  } catch {
    return { allow: true }
  } // missing file: let Read say so
  let lines = []
  try {
    lines = readFileSync(state, "utf8").split("\n").filter(Boolean)
  } catch {}
  const key = JSON.stringify([ti.file_path, ti.offset ?? null, ti.limit ?? null, ti.pages ?? null])
  let seen
  for (const l of lines) {
    try {
      const r = JSON.parse(l)
      if (r.k === key) seen = r
    } catch {}
  }
  if (seen && seen.m === st.mtimeMs && seen.s === st.size) {
    if (log)
      try {
        appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), file: ti.file_path, turn: seen.n }) + "\n")
      } catch {}
    return { deny: `Dobby: unchanged since your read at turn ${seen.n}; use that copy.` }
  }
  try {
    appendFileSync(state, JSON.stringify({ k: key, m: st.mtimeMs, s: st.size, n: lines.length + 1 }) + "\n")
  } catch {}
  return { allow: true }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let raw = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (d) => (raw += d))
  process.stdin.on("end", () => {
    let input
    try {
      input = JSON.parse(raw)
    } catch {
      return
    } // unreadable input: Read goes on as usual
    if (!process.env.DOBBY_READ_STATE_DIR) return
    const clean = (v) => String(v ?? "").replace(/[^\w-]/g, "")
    const sid = clean(input?.session_id)
    if (!sid) return
    // One file per agent: a subagent shares the parent's session_id but has its own context, so its reads must not count for the parent.
    const state = `${process.env.DOBBY_READ_STATE_DIR}/dobby-reads-${sid}${input.agent_id ? `-${clean(input.agent_id)}` : ""}.jsonl`
    // SessionStart after a compaction: the context lost the read texts, so forget what was read.
    if (input.hook_event_name === "SessionStart") {
      try {
        rmSync(state, { force: true })
      } catch {}
      return
    }
    if (input.tool_name !== "Read") return
    const d = decideRead(input, state, process.env.DOBBY_READ_LOG)
    if (d.deny) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.deny } }))
  })
}
